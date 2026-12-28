"""Equirectangular (360 degree) camera model.

Conventions are identical to COLMAP's EQUIRECTANGULAR model and
``pycolmap.panorama``:

* pano frame: x = right, y = down, z = forward (the centre of the image)
* longitude = atan2(x, z), increasing to the right, in [-pi, pi]
* latitude  = atan2(-y, hypot(x, z)), +pi/2 at the top row

Pixel coordinates in this module are *array-index* coordinates: the centre of
the top-left pixel is (0, 0). (COLMAP uses 0.5 for that; subtract 0.5.)
"""

from __future__ import annotations

import numpy as np

TWO_PI = 2.0 * np.pi


def dirs_to_lonlat(d: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    x, y, z = d[..., 0], d[..., 1], d[..., 2]
    lon = np.arctan2(x, z)
    lat = np.arctan2(-y, np.hypot(x, z))
    return lon, lat


def lonlat_to_pixels(lon, lat, width: int, height: int):
    u = (0.5 + lon / TWO_PI) * width - 0.5
    v = (0.5 - lat / np.pi) * height - 0.5
    return u, v


def dirs_to_pixels(d: np.ndarray, width: int, height: int):
    lon, lat = dirs_to_lonlat(d)
    u, v = lonlat_to_pixels(lon, lat, width, height)
    return u, v, lat


def pixels_to_dirs(u, v, width: int, height: int) -> np.ndarray:
    lon = ((np.asarray(u) + 0.5) / width - 0.5) * TWO_PI
    lat = (0.5 - (np.asarray(v) + 0.5) / height) * np.pi
    cl = np.cos(lat)
    return np.stack([cl * np.sin(lon), -np.sin(lat), cl * np.cos(lon)], -1)


def sample_bilinear(img: np.ndarray, u: np.ndarray, v: np.ndarray) -> np.ndarray:
    """Bilinear lookup in an equirectangular image.

    x wraps around (360 degrees), y is clamped. Returns float32 (N, C).
    """
    h, w = img.shape[:2]
    if img.ndim == 2:
        img = img[:, :, None]
    u = np.mod(u, w)
    x0 = np.floor(u)
    fx = (u - x0).astype(np.float32)[:, None]
    x0 = x0.astype(np.int64) % w
    x1 = (x0 + 1) % w
    v = np.clip(v, 0, h - 1)
    y0 = np.floor(v)
    fy = (v - y0).astype(np.float32)[:, None]
    y0 = y0.astype(np.int64)
    y1 = np.minimum(y0 + 1, h - 1)
    a = img[y0, x0].astype(np.float32)
    b = img[y0, x1].astype(np.float32)
    c = img[y1, x0].astype(np.float32)
    d = img[y1, x1].astype(np.float32)
    top = a + (b - a) * fx
    bot = c + (d - c) * fx
    return top + (bot - top) * fy


class EquirectSampler:
    """Fast bilinear sampling of an equirectangular image (OpenCV remap),
    wrapping around horizontally and clamping vertically."""

    COLS = 4096

    def __init__(self, img: np.ndarray):
        import cv2
        self.h, self.w = img.shape[:2]
        self.channels = 1 if img.ndim == 2 else img.shape[2]
        self.pad = cv2.copyMakeBorder(img, 0, 0, 1, 1, cv2.BORDER_WRAP)
        self._cv2 = cv2

    def __call__(self, u: np.ndarray, v: np.ndarray) -> np.ndarray:
        n = len(u)
        if n == 0:
            return np.zeros((0, self.channels), np.float32)
        rows = -(-n // self.COLS)
        mx = np.zeros(rows * self.COLS, np.float32)
        my = np.zeros(rows * self.COLS, np.float32)
        mx[:n] = np.mod(u, self.w) + 1.0
        my[:n] = np.clip(v, 0, self.h - 1)
        out = self._cv2.remap(self.pad, mx.reshape(rows, self.COLS), my.reshape(rows, self.COLS),
                              self._cv2.INTER_LINEAR, borderMode=self._cv2.BORDER_REPLICATE)
        return out.reshape(-1, self.channels)[:n].astype(np.float32)


def perspective_rays(size_w: int, size_h: int, focal: float) -> np.ndarray:
    """Unit rays (H, W, 3) of a SIMPLE_PINHOLE camera with centred principal
    point, in COLMAP pixel convention (pixel centre at +0.5)."""
    xs = (np.arange(size_w, dtype=np.float64) + 0.5 - size_w / 2.0) / focal
    ys = (np.arange(size_h, dtype=np.float64) + 0.5 - size_h / 2.0) / focal
    gx, gy = np.meshgrid(xs, ys)
    rays = np.stack([gx, gy, np.ones_like(gx)], -1)
    rays /= np.linalg.norm(rays, axis=-1, keepdims=True)
    return rays


def perspective_maps(cam_from_pano: np.ndarray, rays_cam: np.ndarray,
                     pano_w: int, pano_h: int):
    """cv2.remap maps that render a perspective view out of a panorama.

    ``cam_from_pano`` rotates pano-frame vectors into the virtual camera.
    Returns (map_x, map_y, latitude) for every view pixel.
    """
    rays_pano = rays_cam @ cam_from_pano  # == (R^T d) for row vectors
    u, v, lat = dirs_to_pixels(rays_pano, pano_w, pano_h)
    return u.astype(np.float32), v.astype(np.float32), lat, rays_pano


def rot_z(theta: float) -> np.ndarray:
    c, s = np.cos(theta), np.sin(theta)
    return np.array([[c, -s, 0.0], [s, c, 0.0], [0.0, 0.0, 1.0]])


def rotation_between(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    """Smallest rotation taking unit vector a onto unit vector b."""
    a = a / np.linalg.norm(a)
    b = b / np.linalg.norm(b)
    v = np.cross(a, b)
    c = float(np.dot(a, b))
    if c < -1.0 + 1e-9:
        # 180 degrees: rotate about any axis orthogonal to a
        axis = np.cross(a, [1.0, 0.0, 0.0])
        if np.linalg.norm(axis) < 1e-6:
            axis = np.cross(a, [0.0, 1.0, 0.0])
        axis /= np.linalg.norm(axis)
        return 2.0 * np.outer(axis, axis) - np.eye(3)
    vx = np.array([[0, -v[2], v[1]], [v[2], 0, -v[0]], [-v[1], v[0], 0]])
    return np.eye(3) + vx + vx @ vx * (1.0 / (1.0 + c))
