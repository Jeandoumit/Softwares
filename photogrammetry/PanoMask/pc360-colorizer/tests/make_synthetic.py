"""Build a synthetic test case with ground truth.

Creates, in OUT_DIR:
  video.mp4        equirectangular 360 video walking through a textured room
  scan.las         the room as an uncoloured point cloud (georeferenced coords)
  gt_rgb.npy       true colour of every scan point (same order as scan.las)
  gt_poses.json    true camera centre / rotation (scan coords) per rendered frame

usage: python tests/make_synthetic.py OUT_DIR [--width 2048] [--frames 48]
"""

import argparse
import json
import subprocess
import sys
from pathlib import Path

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pc360.equirect import pixels_to_dirs  # noqa: E402

TEXEL = 0.015
ROOM = (np.array([0.0, 0.0, 0.0]), np.array([14.0, 9.0, 3.0]))
OBSTACLES = [
    (np.array([4.0, 3.0, 0.0]), np.array([4.6, 3.6, 3.0])),     # pillar
    (np.array([9.0, 5.5, 0.0]), np.array([9.6, 6.1, 3.0])),     # pillar
    (np.array([6.0, 0.3, 0.0]), np.array([8.0, 1.0, 1.1])),     # cabinet along a wall
    (np.array([11.0, 0.0, 0.0]), np.array([11.2, 4.0, 2.4])),   # partition wall
    (np.array([2.0, 6.5, 0.0]), np.array([3.2, 7.5, 0.8])),     # table block
]
GEO_OFFSET = np.array([512345.0, 4012345.0, 120.0])
GEO_YAW = np.radians(30.0)


def rz(a):
    c, s = np.cos(a), np.sin(a)
    return np.array([[c, -s, 0], [s, c, 0], [0, 0, 1.0]])


def make_texture(w, h, rng):
    base = rng.uniform(60, 200, 3)
    tex = np.zeros((h, w, 3), np.float32) + base
    for s, amp in [(3, 25), (10, 35), (40, 45), (120, 40)]:
        n = rng.standard_normal((h // s + 2, w // s + 2, 3)).astype(np.float32)
        n = cv2.resize(n, (w, h), interpolation=cv2.INTER_CUBIC)
        tex += amp * n
    tex = np.clip(tex, 0, 255).astype(np.uint8)
    for _ in range(int(w * h / 900)):
        col = tuple(int(c) for c in rng.integers(0, 256, 3))
        kind = rng.integers(0, 3)
        x, y = int(rng.integers(0, w)), int(rng.integers(0, h))
        sz = int(rng.integers(4, 30))
        if kind == 0:
            cv2.rectangle(tex, (x, y), (x + sz, y + int(rng.integers(4, 30))), col, -1)
        elif kind == 1:
            cv2.circle(tex, (x, y), sz // 2, col, -1)
        else:
            cv2.line(tex, (x, y), (x + int(rng.integers(-40, 40)), y + int(rng.integers(-40, 40))), col, 2)
    return tex


class Scene:
    def __init__(self, seed=1):
        rng = np.random.default_rng(seed)
        self.faces = []   # (box_index, axis, side, lo, hi, texture)
        boxes = [ROOM] + OBSTACLES
        self.boxes = boxes
        for bi, (lo, hi) in enumerate(boxes):
            for axis in range(3):
                for side in (0, 1):
                    if bi > 0:
                        val = (lo if side == 0 else hi)[axis]
                        if val <= ROOM[0][axis] + 1e-9 or val >= ROOM[1][axis] - 1e-9:
                            self.faces.append(None)
                            continue
                    a, b = [i for i in range(3) if i != axis]
                    w = int(np.ceil((hi[a] - lo[a]) / TEXEL)) + 2
                    h = int(np.ceil((hi[b] - lo[b]) / TEXEL)) + 2
                    self.faces.append((bi, axis, side, lo, hi, make_texture(w, h, rng)))

    def face_index(self, bi, axis, side):
        return bi * 6 + axis * 2 + side

    def color(self, fid, P):
        bi, axis, side, lo, hi, tex = self.faces[fid]
        a, b = [i for i in range(3) if i != axis]
        u = (P[:, a] - lo[a]) / TEXEL
        v = (P[:, b] - lo[b]) / TEXEL
        h, w = tex.shape[:2]
        u = np.clip(u, 0, w - 1.001)
        v = np.clip(v, 0, h - 1.001)
        x0, y0 = np.floor(u).astype(int), np.floor(v).astype(int)
        fx, fy = (u - x0)[:, None], (v - y0)[:, None]
        t = tex.astype(np.float32)
        c = (t[y0, x0] * (1 - fx) * (1 - fy) + t[y0, x0 + 1] * fx * (1 - fy)
             + t[y0 + 1, x0] * (1 - fx) * fy + t[y0 + 1, x0 + 1] * fx * fy)
        return c

    def raycast(self, o, D):
        n = len(D)
        best_t = np.full(n, np.inf)
        best_f = np.full(n, -1)
        with np.errstate(divide="ignore", invalid="ignore"):
            lo, hi = ROOM
            tt = np.where(D > 0, (hi - o) / D, np.where(D < 0, (lo - o) / D, np.inf))
            ax = np.argmin(tt, 1)
            t = tt[np.arange(n), ax]
            side = (D[np.arange(n), ax] > 0).astype(int)
            best_t, best_f = t, ax * 2 + side
            for bi, (lo, hi) in enumerate(OBSTACLES, start=1):
                t1 = (lo - o) / D
                t2 = (hi - o) / D
                tmin_ax = np.minimum(t1, t2)
                tmax_ax = np.maximum(t1, t2)
                tmin = np.nanmax(tmin_ax, 1)
                tmax = np.nanmin(tmax_ax, 1)
                hit = (tmax >= tmin) & (tmin > 1e-6) & (tmin < best_t)
                if hit.any():
                    ax = np.nanargmax(tmin_ax[hit], 1)
                    side = (D[hit, ax] < 0).astype(int)  # entering through lo when D>0
                    best_t[hit] = tmin[hit]
                    best_f[hit] = bi * 6 + ax * 2 + side
        return best_t, best_f

    def render(self, C, R_pw, width):
        h = width // 2
        vv, uu = np.mgrid[0:h, 0:width]
        d_pano = pixels_to_dirs(uu.ravel(), vv.ravel(), width, h)
        D = d_pano @ R_pw  # world dirs (R^T d)
        t, f = self.raycast(C, D)
        P = C + t[:, None] * D
        img = np.zeros((len(D), 3), np.float32)
        for fid in np.unique(f):
            if fid < 0 or self.faces[fid] is None:
                continue
            m = f == fid
            img[m] = self.color(fid, P[m])
        return np.clip(img, 0, 255).astype(np.uint8).reshape(h, width, 3)

    def sample_points(self, spacing=0.02, seed=2):
        rng = np.random.default_rng(seed)
        pts, cols = [], []
        for fid, face in enumerate(self.faces):
            if face is None:
                continue
            bi, axis, side, lo, hi, tex = face
            a, b = [i for i in range(3) if i != axis]
            ua = np.arange(lo[a] + spacing / 2, hi[a], spacing)
            ub = np.arange(lo[b] + spacing / 2, hi[b], spacing)
            A, B = np.meshgrid(ua, ub)
            P = np.zeros((A.size, 3))
            P[:, a] = A.ravel() + rng.uniform(-0.3, 0.3, A.size) * spacing
            P[:, b] = B.ravel() + rng.uniform(-0.3, 0.3, A.size) * spacing
            P[:, axis] = (lo if side == 0 else hi)[axis]
            keep = np.ones(len(P), bool)
            for obi, (olo, ohi) in enumerate(OBSTACLES, start=1):
                if obi == bi:
                    continue
                inside = ((P >= olo - 1e-6) & (P <= ohi + 1e-6)).all(1)
                keep &= ~inside
            P = P[keep]
            pts.append(P)
            cols.append(self.color(fid, P))
        P = np.concatenate(pts)
        P += rng.normal(0, 0.003, P.shape)
        return P, np.clip(np.rint(np.concatenate(cols)), 0, 255).astype(np.uint8)


def trajectory(n):
    way = np.array([[2.0, 1.8], [10.0, 1.8], [10.2, 4.6], [10.0, 7.6], [6.0, 8.0],
                    [2.0, 6.0], [1.6, 3.0], [2.4, 2.0]])
    seg = np.linalg.norm(np.diff(way, axis=0), axis=1)
    s = np.concatenate([[0], np.cumsum(seg)])
    q = np.linspace(0, s[-1], n)
    xy = np.column_stack([np.interp(q, s, way[:, 0]), np.interp(q, s, way[:, 1])])
    rng = np.random.default_rng(5)
    heading = np.unwrap(np.arctan2(*np.gradient(xy, axis=0)[:, ::-1].T))
    heading = np.convolve(np.pad(heading, 3, mode="edge"), np.ones(7) / 7, mode="valid")
    heading += rng.normal(0, np.radians(3), n)
    z = 1.6 + rng.normal(0, 0.02, n)
    return np.column_stack([xy, z]), heading


def pano_from_world(heading):
    f = np.array([np.cos(heading), np.sin(heading), 0.0])
    down = np.array([0.0, 0.0, -1.0])
    right = np.cross(down, f)
    return np.stack([right, down, f])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("out")
    ap.add_argument("--width", type=int, default=2048)
    ap.add_argument("--frames", type=int, default=48)
    args = ap.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    scene = Scene()
    C, heading = trajectory(args.frames)
    G = rz(GEO_YAW)

    frames_dir = out / "_render"
    frames_dir.mkdir(exist_ok=True)
    gt = []
    k = 0
    for i in range(args.frames):
        R = pano_from_world(heading[i])
        img = scene.render(C[i], R, args.width)
        bgr = img[:, :, ::-1]
        # 3 video frames per pose: two motion-blurred copies and one sharp one,
        # so frame extraction has to pick the sharp one.
        blur = cv2.blur(bgr, (15, 1))
        for copy in (blur, bgr, blur):
            cv2.imwrite(str(frames_dir / f"f_{k:05d}.png"), copy)
            k += 1
        gt.append({"index": i, "C": (G @ C[i] + GEO_OFFSET).tolist(), "R": (R @ G.T).tolist()})
        print(f"rendered {i + 1}/{args.frames}", end="\r")
    print()
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-framerate", "6", "-i",
                    str(frames_dir / "f_%05d.png"), "-c:v", "libx264", "-crf", "16",
                    "-pix_fmt", "yuv420p", str(out / "video.mp4")], check=True)
    for f in frames_dir.glob("*.png"):
        f.unlink()
    frames_dir.rmdir()
    (out / "gt_poses.json").write_text(json.dumps({"copies_per_pose": 3, "poses": gt}))

    P, rgb = scene.sample_points()
    P = P @ G.T + GEO_OFFSET
    import laspy
    hdr = laspy.LasHeader(point_format=1, version="1.2")
    hdr.offsets = np.floor(P.min(0))
    hdr.scales = [0.0001] * 3
    las = laspy.LasData(hdr)
    las.x, las.y, las.z = P[:, 0], P[:, 1], P[:, 2]
    las.intensity = np.full(len(P), 1000, np.uint16)
    las.write(str(out / "scan.las"))
    np.save(out / "gt_rgb.npy", rgb)
    print(f"scan: {len(P):,} points -> {out}")


if __name__ == "__main__":
    main()
