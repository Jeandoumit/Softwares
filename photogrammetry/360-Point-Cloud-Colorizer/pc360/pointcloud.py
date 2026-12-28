"""Point cloud reading and writing.

Supported: LAS/LAZ (laspy), PLY (plyfile), E57 (pye57, read only),
PCD (ascii/binary), XYZ/TXT/CSV/PTS (text).

Attributes of LAS and PLY inputs are preserved when the output uses the same
format; only the colour channels are replaced.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

log = logging.getLogger("pc360")

LAS_EXT = {".las", ".laz"}
PLY_EXT = {".ply"}
E57_EXT = {".e57"}
PCD_EXT = {".pcd"}
TXT_EXT = {".xyz", ".txt", ".csv", ".pts", ".asc"}
SUPPORTED_READ = LAS_EXT | PLY_EXT | E57_EXT | PCD_EXT | TXT_EXT
SUPPORTED_WRITE = LAS_EXT | PLY_EXT | PCD_EXT | TXT_EXT


@dataclass
class PointCloud:
    xyz: np.ndarray                 # (N, 3) float64 in the file's coordinates
    rgb: np.ndarray | None          # (N, 3) uint8, existing colours if any
    fmt: str                        # 'las' | 'ply' | 'e57' | 'pcd' | 'txt'
    source: Path
    native: object = None           # LasData / PlyData kept for lossless writing
    extra: dict = field(default_factory=dict)  # e.g. {'intensity': array}

    def __len__(self) -> int:
        return len(self.xyz)


# --------------------------------------------------------------------------- read

def read_point_cloud(path: str | Path) -> PointCloud:
    path = Path(path)
    ext = path.suffix.lower()
    if not path.exists():
        raise FileNotFoundError(path)
    if ext in LAS_EXT:
        pc = _read_las(path)
    elif ext in PLY_EXT:
        pc = _read_ply(path)
    elif ext in E57_EXT:
        pc = _read_e57(path)
    elif ext in PCD_EXT:
        pc = _read_pcd(path)
    elif ext in TXT_EXT:
        pc = _read_txt(path)
    else:
        raise ValueError(f"Unsupported point cloud format '{ext}'. "
                         f"Supported: {', '.join(sorted(SUPPORTED_READ))}")
    log.info("Loaded %s: %s points%s", path.name, f"{len(pc):,}",
             " (has colours)" if pc.rgb is not None else "")
    return pc


def _to_uint8(c: np.ndarray) -> np.ndarray:
    c = np.asarray(c)
    if c.dtype.kind == "f":
        mx = float(np.nanmax(c)) if c.size else 1.0
        scale = 255.0 if mx <= 1.0 + 1e-6 else (1.0 if mx <= 255.0 else 255.0 / 65535.0)
        return np.clip(np.rint(c * scale), 0, 255).astype(np.uint8)
    mx = int(c.max()) if c.size else 0
    if mx > 255:
        return (c.astype(np.uint32) >> 8).astype(np.uint8)
    return c.astype(np.uint8)


def _read_las(path: Path) -> PointCloud:
    import laspy
    las = laspy.read(str(path))
    xyz = np.column_stack([np.asarray(las.x), np.asarray(las.y), np.asarray(las.z)]).astype(np.float64)
    names = set(las.point_format.dimension_names)
    rgb = None
    if {"red", "green", "blue"} <= names:
        r, g, b = np.asarray(las.red), np.asarray(las.green), np.asarray(las.blue)
        if max(int(r.max(initial=0)), int(g.max(initial=0)), int(b.max(initial=0))) > 0:
            rgb = _to_uint8(np.column_stack([r, g, b]))
    return PointCloud(xyz, rgb, "las", path, native=las)


_PLY_COLOR_SETS = [("red", "green", "blue"), ("r", "g", "b"),
                   ("diffuse_red", "diffuse_green", "diffuse_blue")]


def _read_ply(path: Path) -> PointCloud:
    from plyfile import PlyData
    ply = PlyData.read(str(path))
    v = ply["vertex"].data
    names = v.dtype.names
    xyz = np.column_stack([v["x"], v["y"], v["z"]]).astype(np.float64)
    rgb = None
    for cs in _PLY_COLOR_SETS:
        if all(c in names for c in cs):
            rgb = _to_uint8(np.column_stack([v[c] for c in cs]))
            break
    return PointCloud(xyz, rgb, "ply", path, native=ply)


def _read_e57(path: Path) -> PointCloud:
    try:
        import pye57
    except ImportError as e:  # pragma: no cover
        raise ImportError("Reading E57 needs the optional package pye57: pip install pye57") from e
    e57 = pye57.E57(str(path))
    xyzs, rgbs, ints = [], [], []
    any_rgb = True
    for i in range(e57.scan_count):
        d = e57.read_scan(i, intensity=True, colors=True, transform=True,
                          ignore_missing_fields=True)
        if "cartesianX" not in d or d["cartesianX"] is None or len(d["cartesianX"]) == 0:
            log.warning("E57 scan %d has no cartesian coordinates; skipped", i)
            continue
        xyz = np.column_stack([d["cartesianX"], d["cartesianY"], d["cartesianZ"]]).astype(np.float64)
        ok = np.isfinite(xyz).all(1)
        if "cartesianInvalidState" in d and d["cartesianInvalidState"] is not None:
            ok &= np.asarray(d["cartesianInvalidState"]) == 0
        xyzs.append(xyz[ok])
        if all(k in d and d[k] is not None for k in ("colorRed", "colorGreen", "colorBlue")):
            rgbs.append(_to_uint8(np.column_stack([d["colorRed"], d["colorGreen"], d["colorBlue"]])[ok]))
        else:
            any_rgb = False
        if "intensity" in d and d["intensity"] is not None:
            ints.append(np.asarray(d["intensity"], np.float32)[ok])
    if not xyzs:
        raise ValueError(f"No points could be read from {path}")
    xyz = np.concatenate(xyzs)
    rgb = np.concatenate(rgbs) if any_rgb and len(rgbs) == len(xyzs) else None
    extra = {}
    if len(ints) == len(xyzs):
        extra["intensity"] = np.concatenate(ints)
    return PointCloud(xyz, rgb, "e57", path, extra=extra)


_PCD_TYPES = {("F", 4): "f4", ("F", 8): "f8", ("U", 1): "u1", ("U", 2): "u2",
              ("U", 4): "u4", ("U", 8): "u8", ("I", 1): "i1", ("I", 2): "i2",
              ("I", 4): "i4", ("I", 8): "i8"}


def _read_pcd(path: Path) -> PointCloud:
    with open(path, "rb") as f:
        header = {}
        while True:
            line = f.readline()
            if not line:
                raise ValueError("Invalid PCD header")
            s = line.decode("ascii", "ignore").strip()
            if not s or s.startswith("#"):
                continue
            key, *vals = s.split()
            header[key.upper()] = vals
            if key.upper() == "DATA":
                break
        body = f.read()
    fields = header["FIELDS"]
    sizes = [int(x) for x in header["SIZE"]]
    types = header["TYPE"]
    counts = [int(x) for x in header.get("COUNT", ["1"] * len(fields))]
    npts = int(header["POINTS"][0])
    mode = header["DATA"][0].lower()
    dtype = []
    for name, sz, tp, cnt in zip(fields, sizes, types, counts):
        base = _PCD_TYPES[(tp.upper(), sz)]
        if name == "_":
            name = f"_pad{len(dtype)}"
        dtype.append((name, base) if cnt == 1 else (name, base, (cnt,)))
    dt = np.dtype(dtype)
    if mode == "ascii":
        txt = np.loadtxt(body.decode().splitlines(), ndmin=2)
        arr = np.zeros(npts, dtype=dt)
        col = 0
        for name, cnt in zip(dt.names, counts):
            if cnt == 1:
                arr[name] = txt[:, col]
            else:
                arr[name] = txt[:, col:col + cnt]
            col += cnt
    elif mode == "binary":
        arr = np.frombuffer(body[: npts * dt.itemsize], dtype=dt)
    else:
        try:
            import open3d as o3d  # optional
        except ImportError as e:
            raise ValueError("binary_compressed PCD needs open3d (pip install open3d), "
                             "or convert the file to PLY/LAS first.") from e
        p = o3d.io.read_point_cloud(str(path))
        xyz = np.asarray(p.points, np.float64)
        rgb = (np.asarray(p.colors) * 255).round().astype(np.uint8) if p.has_colors() else None
        return PointCloud(xyz, rgb, "pcd", path)
    xyz = np.column_stack([arr["x"], arr["y"], arr["z"]]).astype(np.float64)
    ok = np.isfinite(xyz).all(1)
    rgb = None
    for key in ("rgb", "rgba"):
        if key in dt.names:
            packed = np.ascontiguousarray(arr[key])
            u = packed.view(np.uint32) if packed.dtype.itemsize == 4 else packed.astype(np.uint32)
            rgb = np.column_stack([(u >> 16) & 255, (u >> 8) & 255, u & 255]).astype(np.uint8)
            break
    extra = {}
    if "intensity" in dt.names:
        extra["intensity"] = np.asarray(arr["intensity"], np.float32)[ok]
    return PointCloud(xyz[ok], None if rgb is None else rgb[ok], "pcd", path, extra=extra)


def _read_txt(path: Path) -> PointCloud:
    # Find the first numeric line and the delimiter.
    skip = 0
    delim = None
    with open(path, "r", errors="ignore") as f:
        for line in f:
            s = line.strip()
            parts = s.replace(",", " ").replace(";", " ").split()
            if len(parts) >= 3:
                try:
                    [float(p) for p in parts]
                    if "," in s:
                        delim = ","
                    elif ";" in s:
                        delim = ";"
                    break
                except ValueError:
                    pass
            skip += 1
    try:
        import pandas as pd  # much faster for big files, optional
        df = pd.read_csv(path, sep=delim if delim else r"\s+", header=None, skiprows=skip,
                         engine="c" if delim else "python", dtype=np.float64)
        data = df.to_numpy()
    except ImportError:
        data = np.loadtxt(path, delimiter=delim, skiprows=skip, ndmin=2)
    ncol = data.shape[1]
    xyz = data[:, :3].astype(np.float64)
    rgb = None
    extra = {}
    if ncol >= 7:      # x y z intensity r g b  (PTS convention)
        extra["intensity"] = data[:, 3].astype(np.float32)
        rgb = _to_uint8(data[:, 4:7])
    elif ncol == 6:    # x y z r g b
        rgb = _to_uint8(data[:, 3:6])
    elif ncol == 4:
        extra["intensity"] = data[:, 3].astype(np.float32)
    return PointCloud(xyz, rgb, "txt", path, extra=extra)


# -------------------------------------------------------------------------- write

def write_point_cloud(pc: PointCloud, rgb: np.ndarray, out_path: str | Path,
                      keep: np.ndarray | None = None) -> Path:
    """Write ``pc`` with new colours ``rgb`` (N, 3 uint8) to ``out_path``.

    ``keep`` is an optional boolean mask of points to write (used to drop
    points that no video frame saw). The format follows the output extension.
    """
    out_path = Path(out_path)
    ext = out_path.suffix.lower()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    if ext not in SUPPORTED_WRITE:
        raise ValueError(f"Cannot write '{ext}'. Choose one of: {', '.join(sorted(SUPPORTED_WRITE))}")
    rgb = np.asarray(rgb, np.uint8)
    if ext in LAS_EXT:
        _write_las(pc, rgb, out_path, keep)
    elif ext in PLY_EXT:
        _write_ply(pc, rgb, out_path, keep)
    elif ext in PCD_EXT:
        _write_pcd(pc, rgb, out_path, keep)
    else:
        _write_txt(pc, rgb, out_path, keep)
    log.info("Wrote %s", out_path)
    return out_path


_LAS_RGB_FORMAT = {0: 2, 1: 3, 2: 2, 3: 3, 4: 5, 5: 5, 6: 7, 7: 7, 8: 8, 9: 10, 10: 10}


def _write_las(pc: PointCloud, rgb: np.ndarray, out: Path, keep):
    import laspy
    rgb16 = rgb.astype(np.uint16) * 257
    if pc.fmt == "las" and pc.native is not None:
        las = pc.native
        pf = las.point_format.id
        target = _LAS_RGB_FORMAT.get(pf, 3)
        if target != pf:
            las = laspy.convert(las, point_format_id=target)
        if keep is not None:
            las.points = las.points[keep]
            rgb16 = rgb16[keep]
        las.red, las.green, las.blue = rgb16[:, 0], rgb16[:, 1], rgb16[:, 2]
        las.update_header()
        las.write(str(out))
        return
    xyz = pc.xyz if keep is None else pc.xyz[keep]
    if keep is not None:
        rgb16 = rgb16[keep]
    header = laspy.LasHeader(point_format=2, version="1.2")
    mn = np.floor(xyz.min(0)) if len(xyz) else np.zeros(3)
    ext = (xyz.max(0) - mn).max() if len(xyz) else 1.0
    s = 0.0001 if ext < 200_000 else 0.001
    header.offsets = mn
    header.scales = np.array([s, s, s])
    las = laspy.LasData(header)
    las.x, las.y, las.z = xyz[:, 0], xyz[:, 1], xyz[:, 2]
    las.red, las.green, las.blue = rgb16[:, 0], rgb16[:, 1], rgb16[:, 2]
    if "intensity" in pc.extra:
        it = pc.extra["intensity"] if keep is None else pc.extra["intensity"][keep]
        it = np.asarray(it, np.float64)
        if it.size and it.max() <= 1.0:
            it = it * 65535.0
        las.intensity = np.clip(it, 0, 65535).astype(np.uint16)
    las.write(str(out))


def _write_ply(pc: PointCloud, rgb: np.ndarray, out: Path, keep):
    from plyfile import PlyData, PlyElement
    color_names = {n for cs in _PLY_COLOR_SETS for n in cs}
    if pc.fmt == "ply" and pc.native is not None:
        ply = pc.native
        v = ply["vertex"].data
        other = [e for e in ply.elements if e.name != "vertex"]
        if keep is not None and other:
            log.warning("PLY has faces/other elements; keeping all points so indices stay valid.")
            keep = None
        fields = [(n, v.dtype[n]) for n in v.dtype.names if n not in color_names]
        new = np.empty(len(v) if keep is None else int(keep.sum()),
                       dtype=fields + [("red", "u1"), ("green", "u1"), ("blue", "u1")])
        src = v if keep is None else v[keep]
        for n, _ in fields:
            new[n] = src[n]
        c = rgb if keep is None else rgb[keep]
        new["red"], new["green"], new["blue"] = c[:, 0], c[:, 1], c[:, 2]
        PlyData([PlyElement.describe(new, "vertex")] + other, text=False,
                byte_order="<").write(str(out))
        return
    xyz = pc.xyz if keep is None else pc.xyz[keep]
    c = rgb if keep is None else rgb[keep]
    fields = [("x", "f8"), ("y", "f8"), ("z", "f8"), ("red", "u1"), ("green", "u1"), ("blue", "u1")]
    has_int = "intensity" in pc.extra
    if has_int:
        fields.append(("intensity", "f4"))
    arr = np.empty(len(xyz), dtype=fields)
    arr["x"], arr["y"], arr["z"] = xyz[:, 0], xyz[:, 1], xyz[:, 2]
    arr["red"], arr["green"], arr["blue"] = c[:, 0], c[:, 1], c[:, 2]
    if has_int:
        arr["intensity"] = pc.extra["intensity"] if keep is None else pc.extra["intensity"][keep]
    PlyData([PlyElement.describe(arr, "vertex")], text=False, byte_order="<").write(str(out))


def _write_pcd(pc: PointCloud, rgb: np.ndarray, out: Path, keep):
    xyz = pc.xyz if keep is None else pc.xyz[keep]
    c = (rgb if keep is None else rgb[keep]).astype(np.uint32)
    packed = ((c[:, 0] << 16) | (c[:, 1] << 8) | c[:, 2]).astype(np.uint32)
    arr = np.empty(len(xyz), dtype=[("x", "<f8"), ("y", "<f8"), ("z", "<f8"), ("rgb", "<u4")])
    arr["x"], arr["y"], arr["z"] = xyz[:, 0], xyz[:, 1], xyz[:, 2]
    arr["rgb"] = packed
    header = (
        "# .PCD v0.7 - Point Cloud Data file format\nVERSION 0.7\n"
        "FIELDS x y z rgb\nSIZE 8 8 8 4\nTYPE F F F F\nCOUNT 1 1 1 1\n"
        f"WIDTH {len(arr)}\nHEIGHT 1\nVIEWPOINT 0 0 0 1 0 0 0\nPOINTS {len(arr)}\nDATA binary\n"
    )
    with open(out, "wb") as f:
        f.write(header.encode("ascii"))
        f.write(arr.tobytes())


def _write_txt(pc: PointCloud, rgb: np.ndarray, out: Path, keep):
    xyz = pc.xyz if keep is None else pc.xyz[keep]
    c = rgb if keep is None else rgb[keep]
    delim = "," if out.suffix.lower() == ".csv" else " "
    with open(out, "w") as f:
        if out.suffix.lower() == ".pts":
            f.write(f"{len(xyz)}\n")
        chunk = 1_000_000
        for i in range(0, len(xyz), chunk):
            block = np.column_stack([xyz[i:i + chunk], c[i:i + chunk]])
            np.savetxt(f, block, fmt=["%.4f", "%.4f", "%.4f", "%d", "%d", "%d"], delimiter=delim)


def write_simple_ply(path: str | Path, xyz: np.ndarray, rgb: np.ndarray | None = None):
    """Small helper for diagnostic clouds (double precision coordinates)."""
    from plyfile import PlyData, PlyElement
    fields = [("x", "f8"), ("y", "f8"), ("z", "f8")]
    if rgb is not None:
        fields += [("red", "u1"), ("green", "u1"), ("blue", "u1")]
    arr = np.empty(len(xyz), dtype=fields)
    arr["x"], arr["y"], arr["z"] = xyz[:, 0], xyz[:, 1], xyz[:, 2]
    if rgb is not None:
        arr["red"], arr["green"], arr["blue"] = rgb[:, 0], rgb[:, 1], rgb[:, 2]
    PlyData([PlyElement.describe(arr, "vertex")], text=False, byte_order="<").write(str(path))


# ------------------------------------------------------------------ utilities

def voxel_downsample(xyz: np.ndarray, voxel: float, max_points: int | None = None,
                     seed: int = 0) -> np.ndarray:
    """Return indices of one point per voxel (optionally capped)."""
    if len(xyz) == 0:
        return np.zeros(0, np.int64)
    rng = np.random.default_rng(seed)
    idx = np.arange(len(xyz))
    if len(xyz) > 30_000_000:  # pre-thin very large clouds for speed
        idx = rng.choice(len(xyz), 30_000_000, replace=False)
    q = np.floor((xyz[idx] - xyz[idx].min(0)) / voxel).astype(np.int64)
    q -= q.min(0)
    dims = q.max(0) + 1
    key = (q[:, 0] * dims[1] + q[:, 1]) * dims[2] + q[:, 2]
    _, first = np.unique(key, return_index=True)
    sel = idx[first]
    if max_points is not None and len(sel) > max_points:
        sel = rng.choice(sel, max_points, replace=False)
    return np.sort(sel)
