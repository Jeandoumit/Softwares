"""Colour the scan from the posed 360 frames, with occlusion handling."""

from __future__ import annotations

import json
import logging
import time
from dataclasses import dataclass
from pathlib import Path

import cv2
import numpy as np
from scipy.spatial import cKDTree

from .equirect import TWO_PI, EquirectSampler
from .pointcloud import PointCloud, write_point_cloud

log = logging.getLogger("pc360")


# ------------------------------------------------------------- spatial index

class GridIndex:
    """Uniform 3D grid over the points for fast range queries."""

    def __init__(self, pts: np.ndarray, cell: float = 4.0):
        self.cell = float(cell)
        self.mn = pts.min(0).astype(np.float64)
        ijk = ((pts - self.mn) / cell).astype(np.int64)
        dims = ijk.max(0) + 1
        lin = (ijk[:, 0] * dims[1] + ijk[:, 1]) * dims[2] + ijk[:, 2]
        del ijk
        itype = np.int32 if len(pts) < 2**31 - 1 else np.int64
        self.order = np.argsort(lin, kind="stable").astype(itype)
        ls = lin[self.order]
        del lin
        starts = np.concatenate([[0], np.flatnonzero(np.diff(ls)) + 1])
        ucells = ls[starts]
        self.starts = starts.astype(np.int64)
        self.counts = np.diff(np.append(starts, len(ls))).astype(np.int64)
        i = ucells // (dims[1] * dims[2])
        j = (ucells // dims[2]) % dims[1]
        k = ucells % dims[2]
        self.centers = self.mn + (np.stack([i, j, k], 1) + 0.5) * cell

    def query(self, c: np.ndarray, radius: float) -> np.ndarray:
        d = np.linalg.norm(self.centers - c, axis=1)
        sel = np.flatnonzero(d <= radius + 0.8661 * self.cell)
        if len(sel) == 0:
            return np.zeros(0, self.order.dtype)
        starts, counts = self.starts[sel], self.counts[sel]
        offs = np.repeat(starts - np.concatenate([[0], np.cumsum(counts)[:-1]]), counts)
        return self.order[offs + np.arange(counts.sum())]

    def estimate_spacing(self, pts: np.ndarray, n_cells: int = 30) -> float:
        rng = np.random.default_rng(0)
        cand = np.flatnonzero(self.counts >= 200)
        if len(cand) == 0:
            cand = np.arange(len(self.counts))
        meds = []
        for c in rng.choice(cand, min(n_cells, len(cand)), replace=False):
            idx = self.order[self.starts[c]:self.starts[c] + self.counts[c]]
            if len(idx) > 30_000:
                idx = rng.choice(idx, 30_000, replace=False)
                # sub-sampling inflates spacing; correct for surface density
                factor = np.sqrt(30_000 / self.counts[c])
            else:
                factor = 1.0
            p = pts[idx]
            if len(p) < 3:
                continue
            d, _ = cKDTree(p).query(p, k=2)
            # upper quartile: irregular scans have gaps larger than the median
            meds.append(np.percentile(d[:, 1], 75) * factor)
        return float(np.median(meds)) if meds else 0.02


# ------------------------------------------------------------ projection

@dataclass
class ProjectionParams:
    max_range: float = 25.0
    min_range: float = 0.3
    depth_width: int = 2048
    spacing: float = 0.02          # typical point spacing of the scan (m)
    splat: float = 2.0             # splat diameter in units of spacing
    max_splat_px: int = 12
    rel_tol: float = 0.02
    abs_tol: float = 0.03
    mask_below_deg: float = 50.0
    user_mask: np.ndarray | None = None   # bool (H, W), True = ignore


_KERNELS = {}
_KX_LEVELS = np.array([0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 24, 32])
CHUNK = 4_000_000


def _ellipse(kx: int, ky: int):
    key = (kx, ky)
    if key not in _KERNELS:
        _KERNELS[key] = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * kx + 1, 2 * ky + 1))
    return _KERNELS[key]


def _pix(fu: np.ndarray, fv: np.ndarray, width: int) -> np.ndarray:
    """Flat pixel index in an equirectangular buffer of the given width."""
    h = width // 2
    ud = (fu * width).astype(np.int32) % width
    vd = np.minimum((fv * h).astype(np.int32), h - 1)
    return vd * width + ud


def splat_depth(fu, fv, r, width, spacing, splat=2.0, max_px=12) -> np.ndarray:
    """Equirectangular depth buffer (flat, H*W) in which each point covers an
    ellipse matching the scan's point spacing at its distance (wider towards
    the poles, where the projection stretches), so near surfaces have no holes
    for hidden points to show through. Far points are single pixels; only the
    near ones are grouped by splat size, in one sorted pass."""
    W = int(width)
    D = np.full(W * (W // 2), np.inf, np.float32)
    k = np.float32(0.5 * splat * spacing / (TWO_PI / W))
    near_pix, near_r, near_key = [], [], []
    for a in range(0, len(r), CHUNK):
        fu_c, fv_c, r_c = fu[a:a + CHUNK], fv[a:a + CHUNK], r[a:a + CHUNK]
        pix = _pix(fu_c, fv_c, W)
        rad = k / r_c
        coslat = np.maximum(np.sin(np.float32(np.pi) * fv_c), np.float32(0.05))
        kxr = rad / coslat
        nf = kxr >= 0.5                       # needs more than one pixel
        far = ~nf
        np.minimum.at(D, pix[far], r_c[far])
        if nf.any():
            ky = np.minimum(np.rint(rad[nf]), max_px).astype(np.int16)
            kx = _KX_LEVELS[np.searchsorted(_KX_LEVELS, np.minimum(np.rint(kxr[nf]),
                                                                   _KX_LEVELS[-1]))].astype(np.int16)
            near_pix.append(pix[nf])
            near_r.append(r_c[nf])
            near_key.append(ky * 64 + kx)
    if near_pix:
        pix = np.concatenate(near_pix)
        rr = np.concatenate(near_r)
        key = np.concatenate(near_key)
        o = np.argsort(key, kind="stable")
        pix, rr, key = pix[o], rr[o], key[o]
        cuts = np.flatnonzero(np.diff(key)) + 1
        for g0, g1 in zip(np.r_[0, cuts], np.r_[cuts, len(key)]):
            Dk = np.full_like(D, np.inf)
            np.minimum.at(Dk, pix[g0:g1], rr[g0:g1])
            kk = int(key[g0])
            Dk = cv2.erode(Dk.reshape(W // 2, W), _ellipse(kk % 64, kk // 64),
                           borderType=cv2.BORDER_CONSTANT, borderValue=float("inf")).ravel()
            np.minimum(D, Dk, out=D)
    return D


def _project(pts, cand, R, C, p):
    """Range-filtered candidates with their distance and normalised
    equirectangular coordinates (fu, fv in 0..1), computed in chunks."""
    R32 = R.astype(np.float32).T.copy()
    C32 = C.astype(np.float32)
    parts = []
    for a in range(0, len(cand), CHUNK):
        c = cand[a:a + CHUNK]
        d = pts[c]
        d -= C32
        d = d @ R32
        r = np.sqrt(np.einsum("ij,ij->i", d, d))
        ok = (r > p.min_range) & (r < p.max_range)
        c, d, r = c[ok], d[ok], r[ok]
        fu = 0.5 + np.arctan2(d[:, 0], d[:, 2]) * np.float32(1 / TWO_PI)
        fv = 0.5 - np.arctan2(-d[:, 1], np.hypot(d[:, 0], d[:, 2])) * np.float32(1 / np.pi)
        parts.append((c, r, fu.astype(np.float32), fv.astype(np.float32)))
    if not parts:
        e = np.zeros(0, np.float32)
        return cand[:0], e, e, e
    return tuple(np.concatenate(x) for x in zip(*parts))


def project_visible(pts: np.ndarray, cand: np.ndarray, R: np.ndarray, C: np.ndarray,
                    p: ProjectionParams, img_w: int, img_h: int):
    """Visible candidate points of one frame and their image coordinates.

    pts: (N,3) float32 local coords; R: pano_from_scan; C: camera centre (local).
    Returns (point indices, u, v, range) with u, v in image array coordinates.
    """
    c, r, fu, fv = _project(pts, cand, R, C, p)
    if len(c) == 0:
        return c, r, r, r
    W = int(p.depth_width)
    D = splat_depth(fu, fv, r, W, p.spacing, p.splat, p.max_splat_px)
    vis = np.empty(len(c), bool)
    fv_max = 0.5 + np.radians(p.mask_below_deg) / np.pi if p.mask_below_deg else 2.0
    for a in range(0, len(c), CHUNK):
        sl = slice(a, a + CHUNK)
        v = r[sl] <= D[_pix(fu[sl], fv[sl], W)] * (1 + p.rel_tol) + p.abs_tol
        v &= fv[sl] < fv_max
        if p.user_mask is not None:
            mh, mw = p.user_mask.shape
            mu = (fu[sl] * mw).astype(np.int32) % mw
            mv = np.minimum((fv[sl] * mh).astype(np.int32), mh - 1)
            v &= ~p.user_mask[mv, mu]
        vis[sl] = v
    c, r, fu, fv = c[vis], r[vis], fu[vis], fv[vis]
    return c, fu * np.float32(img_w) - 0.5, fv * np.float32(img_h) - 0.5, r


# ------------------------------------------------------------------ driver

MEDIAN_K = 5


def _accumulate(blend, idx, col, wgt, acc):
    """Add one frame's samples (idx unique within the frame)."""
    if blend == "mean":
        acc["sum_w"][idx] += wgt
        acc["sum_c"][idx] += col * wgt[:, None]
    elif blend == "best":
        upd = wgt > acc["best_w"][idx]
        acc["best_w"][idx[upd]] = wgt[upd]
        acc["best_c"][idx[upd]] = np.clip(np.rint(col[upd]), 0, 255).astype(np.uint8)
    else:
        sw = acc["slot_w"][idx]
        j = sw.argmin(1)
        w16 = np.minimum(wgt, 60000).astype(np.float16)
        upd = w16 > sw[np.arange(len(j)), j]
        ii, jj = idx[upd], j[upd]
        acc["slot_w"][ii, jj] = w16[upd]
        acc["slot_c"][ii, jj] = np.clip(np.rint(col[upd]), 0, 255).astype(np.uint8)


def load_poses(work) -> dict:
    return json.loads((Path(work) / "align" / "poses.json").read_text())


def colorize(work, scan_pc: PointCloud, out_path, poses: dict | None = None,
             blend: str = "auto", weight_power: float = 2.0, color_width: int | None = None,
             unseen: str = "keep", fill_radius: float = 0.0, params: ProjectionParams | None = None,
             mask_image=None, frame_step: int = 1, progress=None) -> dict:
    work = Path(work)
    poses = poses or load_poses(work)
    frames_dir = Path(poses.get("frames_dir") or (work / "frames"))
    if not frames_dir.exists():
        frames_dir = work / "frames"
    frames = poses["frames"][::max(1, frame_step)]
    p = params or ProjectionParams()

    origin = np.floor(scan_pc.xyz.min(0))
    pts = (scan_pc.xyz - origin).astype(np.float32)
    N = len(pts)
    t0 = time.time()
    grid = GridIndex(pts, cell=max(2.0, p.max_range / 6))
    if not p.spacing or p.spacing <= 0:
        p.spacing = grid.estimate_spacing(pts)
    log.info("Scan: %s points, estimated point spacing %.3f m (index built in %.1f s)",
             f"{N:,}", p.spacing, time.time() - t0)

    if mask_image is not None and p.user_mask is None:
        m = cv2.imread(str(mask_image), cv2.IMREAD_GRAYSCALE)
        if m is None:
            raise FileNotFoundError(mask_image)
        p.user_mask = m > 127

    if blend == "auto":
        blend = "median" if N <= 120_000_000 else "mean"
        if blend == "mean":
            weight_power = max(weight_power, 4.0)
            log.info("Very large cloud: using blend=mean to save memory")
    count = np.zeros(N, np.uint16)
    acc = {}
    if blend == "mean":
        acc["sum_w"] = np.zeros(N, np.float32)
        acc["sum_c"] = np.zeros((N, 3), np.float32)
    elif blend == "best":
        acc["best_w"] = np.zeros(N, np.float32)
        acc["best_c"] = np.zeros((N, 3), np.uint8)
    elif blend == "median":
        acc["slot_w"] = np.zeros((N, MEDIAN_K), np.float16)
        acc["slot_c"] = np.zeros((N, MEDIAN_K, 3), np.uint8)
    else:
        raise ValueError("blend must be auto, median, mean or best")

    log.info("Colouring from %d frames (max range %.0f m, blend=%s)...", len(frames),
             p.max_range, blend)
    t0 = time.time()
    for i, fr in enumerate(frames):
        img = cv2.imread(str(frames_dir / fr["name"]))
        if img is None:
            log.warning("Missing frame %s, skipped", fr["name"])
            continue
        if color_width and img.shape[1] > color_width:
            img = cv2.resize(img, (color_width, color_width // 2), interpolation=cv2.INTER_AREA)
        h, w = img.shape[:2]
        sampler = EquirectSampler(img)
        R = np.asarray(fr["R"], np.float64)
        C = np.asarray(fr["C"], np.float64) - origin
        cand = grid.query(C, p.max_range)
        idx, u, v, r = project_visible(pts, cand, R, C, p, w, h)
        if len(idx) == 0:
            continue
        for a in range(0, len(idx), 2_000_000):
            ii_all = idx[a:a + 2_000_000]
            col = sampler(u[a:a + 2_000_000], v[a:a + 2_000_000])[:, ::-1]  # BGR->RGB
            wgt = 1.0 / np.power(np.maximum(r[a:a + 2_000_000], 0.25), weight_power)
            _accumulate(blend, ii_all, col, wgt.astype(np.float32), acc)
        count[idx] = np.minimum(count[idx].astype(np.int32) + 1, 65535).astype(np.uint16)
        if progress:
            progress(i + 1, len(frames))
        if (i + 1) % 10 == 0 or i + 1 == len(frames):
            el = time.time() - t0
            log.info("  %d/%d frames (%.1f s/frame, %d points visible in this frame)",
                     i + 1, len(frames), el / (i + 1), len(idx))

    seen = count > 0
    rgb = np.zeros((N, 3), np.uint8)
    if blend == "mean":
        rgb[seen] = np.clip(np.rint(acc["sum_c"][seen] / acc["sum_w"][seen, None]), 0, 255).astype(np.uint8)
    elif blend == "best":
        rgb[seen] = acc["best_c"][seen]
    else:
        idx_seen = np.flatnonzero(seen)
        for a in range(0, len(idx_seen), 2_000_000):
            ii = idx_seen[a:a + 2_000_000]
            c = acc["slot_c"][ii].astype(np.float32)          # (n, K, 3)
            ok = acc["slot_w"][ii] > 0                          # (n, K)
            c[~ok] = np.inf                                     # empty slots sort last
            c.sort(axis=1)
            m = ok.sum(1)
            lo = np.repeat(((m - 1) // 2)[:, None, None], 3, 2)
            hi = np.repeat((m // 2)[:, None, None], 3, 2)
            med = 0.5 * (np.take_along_axis(c, lo, 1)[:, 0] + np.take_along_axis(c, hi, 1)[:, 0])
            rgb[ii] = np.clip(np.rint(med), 0, 255).astype(np.uint8)
    acc.clear()

    n_seen = int(seen.sum())
    log.info("Coloured %s of %s points (%.1f%%)", f"{n_seen:,}", f"{N:,}", 100 * n_seen / max(N, 1))

    filled = 0
    if fill_radius and fill_radius > 0 and n_seen and n_seen < N:
        tree = cKDTree(pts[seen])
        un = np.flatnonzero(~seen)
        d, j = tree.query(pts[un], distance_upper_bound=fill_radius, workers=-1)
        ok = np.isfinite(d)
        src = np.flatnonzero(seen)[j[ok]]
        rgb[un[ok]] = rgb[src]
        seen_or_filled = seen.copy()
        seen_or_filled[un[ok]] = True
        filled = int(ok.sum())
        log.info("Filled %s uncoloured points from neighbours within %.2f m", f"{filled:,}", fill_radius)
    else:
        seen_or_filled = seen

    keep = None
    rest = ~seen_or_filled
    if unseen == "keep" and scan_pc.rgb is not None:
        rgb[rest] = scan_pc.rgb[rest]
    elif unseen == "drop":
        keep = seen_or_filled
    else:
        rgb[rest] = 128
    out = write_point_cloud(scan_pc, rgb, out_path, keep=keep)
    stats = {"points": N, "coloured": n_seen, "filled": filled,
             "coloured_fraction": round(n_seen / max(N, 1), 4),
             "median_views_per_coloured_point": float(np.median(count[seen])) if n_seen else 0,
             "frames_used": len(frames), "blend": blend, "output": str(out),
             "spacing_m": p.spacing, "seconds": round(time.time() - t0, 1)}
    (work / "colorize_stats.json").write_text(json.dumps(stats, indent=1))
    return stats


# ------------------------------------------------------------------- check

def check_overlays(work, scan_pc: PointCloud, n_frames: int = 6, width: int = 2048,
                   params: ProjectionParams | None = None, poses: dict | None = None) -> list[Path]:
    """Draw the scan (coloured by distance) over a few frames to verify alignment."""
    work = Path(work)
    poses = poses or load_poses(work)
    frames_dir = Path(poses.get("frames_dir") or (work / "frames"))
    if not frames_dir.exists():
        frames_dir = work / "frames"
    out_dir = work / "check"
    out_dir.mkdir(exist_ok=True)
    frames = poses["frames"]
    sel = np.unique(np.linspace(0, len(frames) - 1, min(n_frames, len(frames))).round().astype(int))
    p = params or ProjectionParams()
    origin = np.floor(scan_pc.xyz.min(0))
    pts = (scan_pc.xyz - origin).astype(np.float32)
    grid = GridIndex(pts, cell=max(2.0, p.max_range / 6))
    if not p.spacing or p.spacing <= 0:
        p.spacing = grid.estimate_spacing(pts)
    p.mask_below_deg = 0
    outs = []
    for i in sel:
        fr = frames[i]
        img = cv2.imread(str(frames_dir / fr["name"]))
        img = cv2.resize(img, (width, width // 2), interpolation=cv2.INTER_AREA)
        h, w = img.shape[:2]
        gray = cv2.cvtColor(cv2.cvtColor(img, cv2.COLOR_BGR2GRAY), cv2.COLOR_GRAY2BGR)
        C = np.asarray(fr["C"], float) - origin
        idx, u, v, r = project_visible(pts, grid.query(C, p.max_range), np.asarray(fr["R"]), C, p, w, h)
        # depth image of the scan as seen from this frame
        D = splat_depth((u + 0.5) / w, (v + 0.5) / h, r, w, p.spacing, p.splat, p.max_splat_px)
        D = D.reshape(h, w)
        valid = np.isfinite(D)
        L = np.log(np.where(valid, np.maximum(D, 0.1), 1.0)).astype(np.float32)
        gx = cv2.Sobel(L, cv2.CV_32F, 1, 0, ksize=3)
        gy = cv2.Sobel(L, cv2.CV_32F, 0, 1, ksize=3)
        inner = cv2.erode(valid.astype(np.uint8), np.ones((3, 3), np.uint8)).astype(bool)
        edges = (np.hypot(gx, gy) > 0.35) & inner
        edges = cv2.dilate(edges.astype(np.uint8), np.ones((2, 2), np.uint8)).astype(bool)
        top = gray.copy()
        top[edges] = (255, 0, 255)
        val = np.clip(np.log(np.maximum(D, 0.3) / 0.3) / np.log(p.max_range / 0.3), 0, 1)
        tint = cv2.applyColorMap((np.nan_to_num(val, nan=1.0) * 255).astype(np.uint8),
                                 cv2.COLORMAP_TURBO)
        bottom = gray.copy()
        bottom[valid] = (0.45 * gray[valid] + 0.55 * tint[valid]).astype(np.uint8)
        for im, txt in ((top, "magenta = scan depth edges: they should sit on the edges in the image"),
                        (bottom, "scan depth (blue near, red far) over the frame")):
            cv2.putText(im, txt, (12, 34), cv2.FONT_HERSHEY_SIMPLEX, 0.9, (0, 0, 0), 4, cv2.LINE_AA)
            cv2.putText(im, txt, (12, 34), cv2.FONT_HERSHEY_SIMPLEX, 0.9, (255, 255, 255), 2, cv2.LINE_AA)
        path = out_dir / f"check_{Path(fr['name']).stem}.jpg"
        cv2.imwrite(str(path), np.vstack([top, bottom]), [cv2.IMWRITE_JPEG_QUALITY, 90])
        outs.append(path)
    log.info("Wrote %d alignment check images to %s",
             len(outs), out_dir)
    return outs
