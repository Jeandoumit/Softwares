"""Register the SfM reconstruction(s) to the scan.

The SfM result lives in an arbitrary frame with arbitrary scale. We find the
similarity transform (scale, rotation, translation) to the scan:

1. gravity   - 360 exports are horizon-levelled, so the average "up" of all
               frames gives the vertical of the SfM frame;
2. scale     - from the camera height above the floor (SfM units) vs. the
               real camera height (metres), or from the extents;
3. yaw + xy  - exhaustive search: 2D cross-correlation (FFT) of a map of
               vertical structures (walls, columns, facades) of the scan with
               the SfM points, for every yaw and candidate scale;
4. z         - 1D correlation of height histograms;
5. refine    - trimmed, scaled ICP for the best candidates; best one wins;
6. optional  - per-frame local refinement against the scan to absorb SfM drift.

Manual starts are supported (point pairs, a 4x4 matrix, or picking points).
"""

from __future__ import annotations

import json
import logging
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from scipy import fft as sfft
from scipy.spatial import cKDTree
from scipy.spatial.transform import Rotation

from .equirect import rot_z, rotation_between
from .pointcloud import PointCloud, voxel_downsample, write_simple_ply

log = logging.getLogger("pc360")

UP_AXES = {"z": [0, 0, 1], "-z": [0, 0, -1], "y": [0, 1, 0], "-y": [0, -1, 0],
           "x": [1, 0, 0], "-x": [-1, 0, 0]}


# ------------------------------------------------------------------ basics

@dataclass
class Sim3:
    s: float
    R: np.ndarray
    t: np.ndarray

    def apply(self, X: np.ndarray) -> np.ndarray:
        return self.s * (X @ self.R.T) + self.t

    def to_dict(self) -> dict:
        return {"scale": float(self.s), "R": self.R.tolist(), "t": self.t.tolist()}

    @staticmethod
    def from_dict(d) -> "Sim3":
        return Sim3(float(d["scale"]), np.asarray(d["R"], float), np.asarray(d["t"], float))

    def matrix(self) -> np.ndarray:
        M = np.eye(4)
        M[:3, :3] = self.s * self.R
        M[:3, 3] = self.t
        return M


def umeyama(src: np.ndarray, dst: np.ndarray, with_scale: bool = True) -> Sim3:
    mu_s, mu_d = src.mean(0), dst.mean(0)
    xs, xd = src - mu_s, dst - mu_d
    cov = xd.T @ xs / len(src)
    U, S, Vt = np.linalg.svd(cov)
    D = np.eye(3)
    if np.linalg.det(U) * np.linalg.det(Vt) < 0:
        D[2, 2] = -1
    R = U @ D @ Vt
    var_s = (xs ** 2).sum() / len(src)
    s = float(np.trace(np.diag(S) @ D) / var_s) if with_scale else 1.0
    t = mu_d - s * R @ mu_s
    return Sim3(s, R, t)


class ScanIndex:
    """Down-sampled scan in an internal, z-up, local frame with a KD-tree."""

    def __init__(self, pc: PointCloud, up: str = "z", voxel: float = 0.05,
                 max_points: int = 4_000_000):
        self.origin = np.floor(pc.xyz.min(0))
        self.U = rotation_between(np.asarray(UP_AXES[up], float), np.array([0.0, 0, 1]))
        sel = voxel_downsample(pc.xyz, voxel, max_points=max_points)
        self.pts = (pc.xyz[sel] - self.origin) @ self.U.T
        self.voxel = voxel
        self.tree = cKDTree(self.pts)
        log.info("Scan for alignment: %s points (voxel %.2f m)", f"{len(self.pts):,}", voxel)

    def to_global(self, T: Sim3) -> Sim3:
        """Internal-local Sim3 (SfM->internal) to SfM->scan file coordinates."""
        return Sim3(T.s, self.U.T @ T.R, self.U.T @ T.t + self.origin)

    def from_global(self, T: Sim3) -> Sim3:
        return Sim3(T.s, self.U @ T.R, self.U @ (T.t - self.origin))


def umeyama_yaw(src_g: np.ndarray, dst: np.ndarray, with_scale: bool = True):
    """Similarity with rotation about z only (src already gravity aligned)."""
    mu_s, mu_d = src_g.mean(0), dst.mean(0)
    a, b = src_g - mu_s, dst - mu_d
    th = np.arctan2((a[:, 0] * b[:, 1] - a[:, 1] * b[:, 0]).sum(),
                    (a[:, 0] * b[:, 0] + a[:, 1] * b[:, 1]).sum())
    Rz = rot_z(th)
    s = float((b * (a @ Rz.T)).sum() / (a ** 2).sum()) if with_scale else 1.0
    return s, Rz, mu_d - s * Rz @ mu_s


def icp_sim3(src: np.ndarray, scan: ScanIndex, T: Sim3, thresholds, iters: int = 20,
             with_scale: bool = True, min_pairs: int = 30, max_scale_change: float = 1.5,
             gravity: np.ndarray | None = None):
    """Trimmed point-to-point ICP with optional scale. Returns (Sim3, ok).

    If ``gravity`` (the SfM->z-up rotation G) is given, the rotation is kept
    of the form Rz(yaw) @ G, i.e. the vertical is not allowed to tilt.
    """
    s0 = T.s
    src_g = src @ gravity.T if gravity is not None else None
    for th in thresholds:
        for _ in range(iters):
            p = T.apply(src)
            d, idx = scan.tree.query(p, distance_upper_bound=th, workers=-1)
            ok = np.isfinite(d)
            if ok.sum() < min_pairs:
                return T, False
            if gravity is not None:
                s, Rz, t = umeyama_yaw(src_g[ok], scan.pts[idx[ok]], with_scale)
                T_new = Sim3(s, Rz @ gravity, t)
            else:
                T_new = umeyama(src[ok], scan.pts[idx[ok]], with_scale)
            if not (1 / max_scale_change < T_new.s / s0 < max_scale_change):
                return T, False
            dt = np.linalg.norm(T_new.apply(src[ok]) - p[ok], axis=1).mean()
            T = T_new
            if dt < th * 0.01:
                break
    return T, True


def camera_plausibility(C_int: np.ndarray, scan: ScanIndex) -> float:
    """Fraction of cameras that are in free space with a floor 0.3-3 m below."""
    clear, _ = scan.tree.query(C_int, workers=-1)
    hs = np.arange(0.3, 3.01, 0.1)
    probes = C_int[:, None, :] - np.array([0, 0, 1.0]) * hs[:, None]
    d, _ = scan.tree.query(probes.reshape(-1, 3), workers=-1)
    floor = (d.reshape(len(C_int), len(hs)) < 0.15).any(1)
    return float(((clear > 0.1) & floor).mean())


def tilt_deg(R_a: np.ndarray, R_b: np.ndarray) -> float:
    """Angle between where the two rotations send the vertical."""
    za, zb = R_a.T @ np.array([0, 0, 1.0]), R_b.T @ np.array([0, 0, 1.0])
    return float(np.degrees(np.arccos(np.clip(za @ zb, -1, 1))))


def evaluate(src: np.ndarray, scan: ScanIndex, T: Sim3, thr: float):
    d, _ = scan.tree.query(T.apply(src), workers=-1)
    return float((d < thr).mean()), float(np.median(d))


# ---------------------------------------------------------------- gravity

def sfm_gravity(R_pano: np.ndarray) -> tuple[np.ndarray, float]:
    """World 'up' of the SfM frame from horizon-levelled panoramas."""
    ups = np.einsum("nji,j->ni", R_pano, np.array([0.0, -1.0, 0.0]))  # R^T @ (0,-1,0)
    up = ups.mean(0)
    up /= np.linalg.norm(up)
    spread = float(np.degrees(np.arccos(np.clip(ups @ up, -1, 1))).std())
    return up, spread


def camera_height_sfm(C: np.ndarray, P: np.ndarray, max_cams: int = 300) -> float | None:
    """Height of the cameras above the floor, in SfM units (z-up frame).

    Scale-free: uses the points seen steeply below each camera (> 30 deg).
    """
    rng = np.random.default_rng(0)
    if len(C) > max_cams:
        C = C[rng.choice(len(C), max_cams, replace=False)]
    if len(P) > 200_000:
        P = P[rng.choice(len(P), 200_000, replace=False)]
    hs = []
    for c in C:
        dz = c[2] - P[:, 2]
        dxy = np.hypot(P[:, 0] - c[0], P[:, 1] - c[1])
        sel = (dz > 0) & (dz > np.tan(np.radians(30)) * dxy)
        if sel.sum() >= 8:
            hs.append(np.median(dz[sel]))
    if len(hs) < max(3, 0.2 * len(C)):
        return None
    return float(np.median(hs))


# --------------------------------------------------------------- global search

def _vertical_grid(pts: np.ndarray, cell: float):
    mn = pts[:, :2].min(0)
    ij = np.floor((pts[:, :2] - mn) / cell).astype(np.int64)
    k = np.floor((pts[:, 2] - pts[:, 2].min()) / cell).astype(np.int64)
    nx, ny = ij.max(0) + 1
    nk = k.max() + 1
    col = ij[:, 0] * ny + ij[:, 1]
    vox = np.unique(col * nk + k)
    nz = np.bincount(vox // nk, minlength=nx * ny).reshape(nx, ny).astype(np.float32)
    cap = max(2.0, round(1.0 / cell))
    return np.clip(nz - 2.0, 0, cap) / cap, mn


def _hist2d(xy: np.ndarray, cell: float):
    mn = xy.min(0)
    ij = np.floor((xy - mn) / cell).astype(np.int64)
    nx, ny = ij.max(0) + 1
    g = np.bincount(ij[:, 0] * ny + ij[:, 1], minlength=nx * ny).reshape(nx, ny)
    return np.log1p(g).astype(np.float32), mn


def _z_offset(src_z: np.ndarray, scan_z: np.ndarray, binw: float) -> float:
    lo = min(src_z.min(), scan_z.min())
    hi = max(src_z.max(), scan_z.max())
    bins = np.arange(lo, hi + binw, binw)
    a = np.sqrt(np.histogram(src_z, bins)[0].astype(float))
    b = np.sqrt(np.histogram(scan_z, bins)[0].astype(float))
    c = np.correlate(b, a, mode="full")
    shift = np.argmax(c) - (len(a) - 1)
    return float(shift * binw)


def global_search(P_g: np.ndarray, C_g: np.ndarray, scan: ScanIndex, scales,
                  yaw_step_deg: float = 4.0, cell: float | None = None, keep_per_scale: int = 2):
    """Coarse yaw / translation search for each candidate scale.

    P_g / C_g are gravity-aligned SfM points / camera centres (z up).
    Returns a list of candidate Sim3 (SfM gravity frame -> scan internal).
    """
    S = scan.pts
    ext = np.ptp(S[:, :2], axis=0).max()
    if cell is None:
        cell = float(np.clip(ext / 800.0, 0.1, 2.0))
    L, lmin = _vertical_grid(S, cell)
    log.info("Searching rotation/position (grid %dx%d, cell %.2f m, %d scales, yaw step %.0f deg)",
             L.shape[0], L.shape[1], cell, len(scales), yaw_step_deg)
    rng = np.random.default_rng(0)
    P = P_g if len(P_g) <= 60_000 else P_g[rng.choice(len(P_g), 60_000, replace=False)]
    Pc = P - P.mean(0)
    diag = np.linalg.norm(np.ptp(Pc[:, :2], axis=0))
    yaws = np.radians(np.arange(0, 360, yaw_step_deg))
    cands = []
    for s in scales:
        smax = int(np.ceil(s * diag / cell)) + 2
        shape = (sfft.next_fast_len(L.shape[0] + smax), sfft.next_fast_len(L.shape[1] + smax))
        FL = sfft.rfft2(L, shape, workers=-1)
        per_scale = []
        for th in yaws:
            q = s * (Pc @ rot_z(th).T)
            G, qmin = _hist2d(q[:, :2], cell)
            FG = sfft.rfft2(G, shape, workers=-1)
            corr = sfft.irfft2(FL * np.conj(FG), shape, workers=-1)
            k = np.unravel_index(np.argmax(corr), corr.shape)
            score = float(corr[k] / max(G.sum(), 1e-9))
            kx = k[0] if k[0] < shape[0] - G.shape[0] + 1 else k[0] - shape[0]
            ky = k[1] if k[1] < shape[1] - G.shape[1] + 1 else k[1] - shape[1]
            txy = lmin + np.array([kx, ky]) * cell - qmin
            per_scale.append((score, s, th, txy))
        # best local maxima over yaw (circular) for this scale; keeping some
        # per scale avoids favouring small scales, whose compact footprint
        # scores well everywhere.
        sc = np.array([p[0] for p in per_scale])
        n = len(sc)
        peaks = [per_scale[i] for i in range(n)
                 if sc[i] >= sc[(i - 1) % n] and sc[i] >= sc[(i + 1) % n]]
        peaks.sort(key=lambda c: -c[0])
        cands.extend(peaks[:keep_per_scale])
    cands.sort(key=lambda c: -c[0])
    out = []
    centre = P.mean(0)
    for score, s, th, txy in cands:
        R = rot_z(th)
        q = s * ((P_g - centre) @ R.T)
        q[:, :2] += txy
        # z: correlate height histograms inside the SfM footprint
        ij = np.floor((q[:, :2] - lmin) / cell).astype(np.int64)
        ok = (ij >= 0).all(1) & (ij[:, 0] < L.shape[0]) & (ij[:, 1] < L.shape[1])
        if ok.sum() < 50:
            continue
        foot = np.zeros(L.shape, bool)
        foot[ij[ok, 0], ij[ok, 1]] = True
        foot |= np.roll(foot, 1, 0) | np.roll(foot, -1, 0)
        foot |= np.roll(foot, 1, 1) | np.roll(foot, -1, 1)
        sij = np.floor((S[:, :2] - lmin) / cell).astype(np.int64)
        sij = np.clip(sij, 0, np.array(L.shape) - 1)
        in_foot = foot[sij[:, 0], sij[:, 1]]
        if in_foot.sum() < 50:
            continue
        tz = _z_offset(q[:, 2], S[in_foot, 2], binw=max(0.05, cell / 3))
        t = np.array([txy[0], txy[1], tz]) - s * (R @ centre)
        out.append((score, Sim3(s, R, t)))
    return out, cell


# ------------------------------------------------------------- local refine

def _normals_at(scan: ScanIndex, idx: np.ndarray, k: int = 12) -> np.ndarray:
    _, nb = scan.tree.query(scan.pts[idx], k=k, workers=-1)
    nbp = scan.pts[nb]
    nbp = nbp - nbp.mean(1, keepdims=True)
    cov = np.einsum("nki,nkj->nij", nbp, nbp)
    _, v = np.linalg.eigh(cov)
    return v[:, :, 0]


def frame_ups(R_pano: np.ndarray) -> np.ndarray:
    """Per-frame world 'up' (SfM frame) of horizon-levelled panoramas."""
    return np.einsum("nji,j->ni", R_pano, np.array([0.0, -1.0, 0.0]))


def local_refine(X: np.ndarray, C: np.ndarray, R_pano: np.ndarray, obs_point, obs_frame,
                 base: Sim3, scan: ScanIndex, levelled: bool = True, window: int = 8,
                 max_shift: float = 1.0, max_rot_deg: float = 5.0, min_points: int = 300):
    """Per-frame correction of the global transform (absorbs SfM drift).

    For each frame, the SfM points seen by the neighbouring frames are
    re-registered to the scan (ICP with scale; with levelled video the
    rotation is restricted to yaw around that window's own vertical).
    Returns per-frame camera-centre offsets (n, 3), rotation vectors (n, 3)
    to apply on top of ``base`` (internal frame), and a validity mask.
    """
    n = len(C)
    # Each point belongs to the median frame that observes it: points mainly
    # reconstructed by nearby frames carry that part of the trajectory's drift.
    o = np.lexsort((obs_frame, obs_point))
    op, of = obs_point[o], obs_frame[o]
    starts = np.flatnonzero(np.r_[True, op[1:] != op[:-1]])
    counts = np.diff(np.r_[starts, len(op)])
    point_ids = op[starts]
    home = of[starts + counts // 2]
    order = np.argsort(home, kind="stable")
    bounds = np.searchsorted(home[order], np.arange(n + 1))
    pts_of = [point_ids[order[bounds[i]:bounds[i + 1]]] for i in range(n)]
    ups = frame_ups(R_pano)
    dC = np.zeros((n, 3))
    rv = np.zeros((n, 3))
    valid = np.zeros(n, bool)
    rng = np.random.default_rng(0)
    th_min = max(0.08, 2 * scan.voxel)
    for i in range(n):
        for wdw in (window, 2 * window, 3 * window):
            lo, hi = max(0, i - wdw), min(n, i + wdw + 1)
            pidx = np.concatenate(pts_of[lo:hi])
            if len(pidx) >= min_points:
                break
        if len(pidx) < min_points:
            continue
        if len(pidx) > 20_000:
            pidx = rng.choice(pidx, 20_000, replace=False)
        src = X[pidx]
        # search radius from the current misfit of this window
        d0, _ = scan.tree.query(base.apply(src), workers=-1)
        th0 = float(np.clip(3 * np.median(d0), 0.25, 2.0))
        ths = []
        while th0 > th_min:
            ths.append(th0)
            th0 /= 2
        ths.append(th_min)
        init = base
        G = None
        if levelled:
            G = rotation_between(ups[lo:hi].mean(0), np.array([0.0, 0, 1]))
            M = base.R @ G.T
            yaw = np.arctan2(M[1, 0], M[0, 0])
            R0 = rot_z(yaw) @ G
            mu = src.mean(0)
            init = Sim3(base.s, R0, base.apply(mu[None])[0] - base.s * R0 @ mu)
        T, ok = icp_sim3(src, scan, init, ths, iters=10, max_scale_change=1.3, gravity=G)
        if not ok:
            continue
        r_base, _ = evaluate(src, scan, base, th_min)
        r_new, _ = evaluate(src, scan, T, th_min)
        if r_new < r_base:
            continue
        cb = base.apply(C[i:i + 1])[0]
        ci = T.apply(C[i:i + 1])[0]
        d = ci - cb
        # Remove poorly constrained directions (e.g. along a corridor).
        dist, nn = scan.tree.query(T.apply(src), distance_upper_bound=th_min, workers=-1)
        inl = np.isfinite(dist)
        if inl.sum() < min_points // 2:
            continue
        nrm = _normals_at(scan, nn[inl][:3000])
        A = nrm.T @ nrm / len(nrm)
        w, V = np.linalg.eigh(A)
        good = w / w.max() > 0.08
        d = V[:, good] @ (V[:, good].T @ d)
        r = Rotation.from_matrix(T.R @ base.R.T).as_rotvec()
        if np.linalg.norm(d) > max_shift or np.degrees(np.linalg.norm(r)) > max_rot_deg:
            continue
        dC[i], rv[i], valid[i] = d, r, True
    # smooth / fill along the trajectory
    out_dC = np.zeros_like(dC)
    out_rv = np.zeros_like(rv)
    vi = np.flatnonzero(valid)
    if len(vi) >= 3:
        for i in range(n):
            near = vi[np.abs(vi - i) <= 2]
            if len(near) == 0:
                near = vi[np.abs(vi - i) <= 2 * window]
                near = near[np.argsort(np.abs(near - i))[:3]]
            if len(near) == 0:
                continue  # no reliable estimate nearby: keep the global transform
            out_dC[i] = np.median(dC[near], 0)
            out_rv[i] = Rotation.from_rotvec(rv[near]).mean().as_rotvec()
    return out_dC, out_rv, valid


# --------------------------------------------------------------- manual input

def read_pairs(path) -> tuple[np.ndarray, np.ndarray]:
    rows = []
    for line in Path(path).read_text().splitlines():
        parts = line.replace(",", " ").replace(";", " ").split()
        try:
            vals = [float(p) for p in parts]
        except ValueError:
            continue
        if len(vals) >= 6:
            rows.append(vals[-6:])
    if len(rows) < 3:
        raise ValueError("Need at least 3 point pairs (sfm_x sfm_y sfm_z scan_x scan_y scan_z).")
    a = np.asarray(rows)
    return a[:, :3], a[:, 3:6]


def read_matrix(path) -> Sim3:
    vals = [float(v) for v in Path(path).read_text().replace(",", " ").split()]
    if len(vals) < 12:
        raise ValueError("Matrix file needs 12 or 16 numbers (row-major 3x4 or 4x4).")
    M = np.asarray(vals[:16] if len(vals) >= 16 else vals[:12] + [0, 0, 0, 1]).reshape(4, 4)
    A = M[:3, :3]
    s = float(np.cbrt(np.linalg.det(A)))
    U, _, Vt = np.linalg.svd(A / s)
    return Sim3(s, U @ Vt, M[:3, 3].copy())


def pick_pairs(sfm_xyz, sfm_rgb, scan_pts, n_min=3):
    try:
        import open3d as o3d
    except ImportError as e:
        raise ImportError("Interactive picking needs open3d (pip install open3d). "
                          "Alternatively give point pairs with --pairs.") from e

    def pick(xyz, rgb, title):
        pcd = o3d.geometry.PointCloud()
        pcd.points = o3d.utility.Vector3dVector(xyz)
        if rgb is not None:
            pcd.colors = o3d.utility.Vector3dVector(rgb / 255.0)
        vis = o3d.visualization.VisualizerWithEditing()
        vis.create_window(window_name=title, width=1400, height=900)
        vis.add_geometry(pcd)
        vis.run()
        vis.destroy_window()
        return vis.get_picked_points()

    print("\nWindow 1: SfM points. Shift+left-click at least 3 recognisable points "
          "(corners, poles...), then press Q.")
    a = pick(sfm_xyz, sfm_rgb, "1/2 SfM points: shift+click >=3 points, then Q")
    print("Window 2: the scan. Shift+click the SAME points in the SAME order, then press Q.")
    b = pick(scan_pts, None, "2/2 Scan: shift+click the same points in the same order, then Q")
    if len(a) < n_min or len(a) != len(b):
        raise ValueError(f"Picked {len(a)} and {len(b)} points; need the same number, >= {n_min}.")
    return sfm_xyz[a], scan_pts[b]


# ------------------------------------------------------------------- driver

def align(work, scan_pc: PointCloud, up: str = "z", camera_height: float | None = None,
          pairs: str | None = None, matrix: str | None = None,
          matrix_shift=None, pick: bool = False, icp: bool = True,
          local: bool = True, voxel: float = 0.05, yaw_step: float = 4.0,
          min_inlier_ratio: float = 0.25) -> dict:
    work = Path(work)
    sfm_dir = work / "sfm"
    summary = json.loads((sfm_dir / "summary.json").read_text())
    frames_meta = json.loads((work / "frames.json").read_text())["frames"]
    out_dir = work / "align"
    out_dir.mkdir(exist_ok=True)
    scan = ScanIndex(scan_pc, up=up, voxel=voxel)

    all_frames, model_reports = [], []
    for m in summary["models"]:
        mid = m["id"]
        d = np.load(sfm_dir / f"model_{mid}.npz")
        R_p, t_p, X = d["R"], d["t"], d["xyz"]
        C = -np.einsum("nji,nj->ni", R_p, t_p)  # camera centres in SfM frame
        rng = np.random.default_rng(0)
        Xs = X if len(X) <= 150_000 else X[rng.choice(len(X), 150_000, replace=False)]
        eval_thr = max(0.1, 2 * voxel)
        report = {"model": mid, "frames": int(len(C)), "sfm_points": int(len(X))}

        if pairs or matrix or pick:
            if matrix:
                Tg = read_matrix(matrix)
                if matrix_shift is not None:
                    Tg.t = Tg.t - np.asarray(matrix_shift, float)
                T0 = scan.from_global(Tg)
                report["init"] = "matrix"
            else:
                if pairs:
                    a, b = read_pairs(pairs)
                    b_int = (b - scan.origin) @ scan.U.T
                else:
                    a, b_int = pick_pairs(X, d["rgb"], scan.pts)
                T0 = umeyama(a, b_int)
                res = np.linalg.norm(T0.apply(a) - b_int, axis=1)
                log.info("Point pairs: scale %.4f, residuals %s m", T0.s, np.round(res, 3))
                report["init"] = "pairs"
                report["pair_residuals_m"] = res.round(4).tolist()
            T = T0
            if icp:
                T, ok = icp_sim3(Xs, scan, T0, [0.5, 0.25, 0.12, eval_thr], iters=25)
                if not ok:
                    log.warning("ICP refinement failed; using the manual alignment as is.")
                    T = T0
            best = T
        else:
            up_s, spread = sfm_gravity(R_p)
            if spread > 5:
                log.warning("Frames are not horizon-levelled (spread %.1f deg). Export the "
                            "video with FlowState stabilisation for best results.", spread)
            G = rotation_between(up_s, np.array([0.0, 0, 1]))
            Pg, Cg = X @ G.T, C @ G.T
            h_sfm = camera_height_sfm(Cg, Pg)
            scales = []
            if h_sfm:
                hs = ([camera_height * f for f in (0.85, 0.93, 1.0, 1.07, 1.15)] if camera_height
                      else [1.1, 1.3, 1.5, 1.7, 1.9, 2.2])
                scales += [h / h_sfm for h in hs]
                log.info("Camera height in SfM units: %.4f", h_sfm)
            if not scales or not camera_height:
                e_scan = np.ptp(np.percentile(scan.pts[:, :2], [2, 98], axis=0), axis=0).max()
                e_sfm = np.ptp(np.percentile(Pg[:, :2], [2, 98], axis=0), axis=0).max()
                s_ext = e_scan / max(e_sfm, 1e-9)
                scales += [s_ext * f for f in (0.35, 0.5, 0.7, 1.0)]
            cands, cell = global_search(Pg, Cg, scan, scales, yaw_step_deg=yaw_step)
            if not cands:
                raise RuntimeError("Automatic alignment found no candidate. Use --pairs, "
                                   "--matrix or --pick for a manual start.")
            best, best_score = None, (-1, 0)
            th0 = max(1.0, 4 * cell)
            ths = []
            while th0 > eval_thr:
                ths.append(th0)
                th0 /= 2
            ths.append(eval_thr)
            Xq = Xs if len(Xs) <= 30_000 else Xs[rng.choice(len(Xs), 30_000, replace=False)]
            Cq = C if len(C) <= 400 else C[np.linspace(0, len(C) - 1, 400).astype(int)]
            log.info("Refining %d candidates with ICP...", len(cands))
            for i, (score, Tc) in enumerate(cands):
                T_int = Sim3(Tc.s, Tc.R @ G, Tc.t)  # SfM -> internal
                T, ok = icp_sim3(Xq, scan, T_int, ths, iters=25, gravity=G)
                if not ok:
                    continue
                ratio, med = evaluate(Xq, scan, T, eval_thr)
                plaus = camera_plausibility(T.apply(Cq), scan)
                log.debug("  candidate %d: corr %.3f, scale %.3f -> inliers %.1f%%, "
                          "cameras plausible %.0f%%", i, score, T.s, 100 * ratio, 100 * plaus)
                key = (ratio * (0.25 + 0.75 * plaus), -med)
                if key > best_score:
                    best, best_score = T, key
                    log.info("  best so far: candidate %d, scale %.3f, inliers %.1f%%, "
                             "cameras plausible %.0f%%", i, T.s, 100 * ratio, 100 * plaus)
            if best is None:
                raise RuntimeError("Automatic alignment failed. Use --pairs, --matrix or --pick.")
            best, _ = icp_sim3(Xs, scan, best, ths[-2:], iters=25, gravity=G)
            # Final polish with full rotation, accepting only a small tilt fix.
            T_full, ok = icp_sim3(Xs, scan, best, ths[-2:], iters=25)
            if ok and tilt_deg(T_full.R, best.R) < 2.0 and \
                    evaluate(Xs, scan, T_full, eval_thr)[0] >= evaluate(Xs, scan, best, eval_thr)[0]:
                best = T_full
            report["init"] = "auto"
            report["cameras_plausible"] = round(camera_plausibility(best.apply(Cq), scan), 3)

        ratio, med = evaluate(Xs, scan, best, eval_thr)
        report.update({"inlier_ratio": round(ratio, 4), "median_dist_m": round(med, 4),
                       "eval_threshold_m": eval_thr, "scale": best.s})
        log.info("Model %d aligned: scale %.4f, %.1f%% of SfM points within %.2f m of the scan "
                 "(median %.3f m)", mid, best.s, 100 * ratio, eval_thr, med)
        if ratio < min_inlier_ratio:
            log.warning("Alignment of model %d looks poor (%.0f%% inliers). Check the overlay "
                        "images (check step) and consider a manual start (--pairs/--pick).",
                        mid, 100 * ratio)

        # camera height sanity check
        Cb = best.apply(C)
        dd, _ = scan.tree.query(Cb, workers=-1)
        report["median_camera_clearance_m"] = round(float(np.median(dd)), 3)

        # Horizon-levelled video: every frame knows its own vertical.
        _, spread = sfm_gravity(R_p)
        levelled = spread < 3.0
        report["levelled_video"] = bool(levelled)

        # per-frame refinement
        dC = np.zeros_like(C)
        rv = np.zeros_like(C)
        if local and len(C) >= 5:
            dC, rv, valid = local_refine(X, C, R_p, d["obs_point"], d["obs_frame"], best, scan,
                                         levelled=levelled)
            report["local_refine_frames"] = int(valid.sum())
            mags = np.linalg.norm(dC, axis=1)
            log.info("Local refinement: %d/%d frames, median correction %.3f m, max %.3f m",
                     valid.sum(), len(C), np.median(mags), mags.max())

        Tg = scan.to_global(best)
        report["transform"] = Tg.to_dict()
        model_reports.append(report)
        write_simple_ply(out_dir / f"aligned_sparse_model{mid}.ply", Tg.apply(X), d["rgb"])

        ups = frame_ups(R_p)
        for j in range(len(C)):
            Rc = Rotation.from_rotvec(rv[j]).as_matrix() @ best.R      # SfM -> internal
            if levelled:  # snap this frame's vertical onto the scan's vertical
                Rc = rotation_between(Rc @ ups[j], np.array([0.0, 0, 1])) @ Rc
            c_int = best.apply(C[j:j + 1])[0] + dC[j]
            R_scan = scan.U.T @ Rc                                       # SfM -> scan axes
            fi = int(d["frame_idx"][j])
            all_frames.append({
                "name": frames_meta[fi]["name"], "time": frames_meta[fi].get("time"),
                "model": mid,
                "R": (R_p[j] @ R_scan.T).tolist(),                       # pano_from_scan
                "C": (scan.U.T @ c_int + scan.origin).tolist(),
            })

    all_frames.sort(key=lambda f: f["name"])
    poses = {"scan": str(scan_pc.source), "up": up, "frames_dir": str((work / "frames").resolve()),
             "frames": all_frames, "models": model_reports}
    (out_dir / "poses.json").write_text(json.dumps(poses, indent=1))
    traj = np.array([f["C"] for f in all_frames])
    with open(out_dir / "trajectory.csv", "w") as f:
        f.write("frame,time,x,y,z\n")
        for fr in all_frames:
            f.write(f"{fr['name']},{fr['time']},{fr['C'][0]:.4f},{fr['C'][1]:.4f},{fr['C'][2]:.4f}\n")
    write_simple_ply(out_dir / "trajectory.ply", traj,
                     np.tile(np.array([[255, 0, 0]], np.uint8), (len(traj), 1)))
    log.info("Poses for %d frames written to %s", len(all_frames), out_dir / "poses.json")
    return poses
