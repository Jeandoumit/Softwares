"""Extract equirectangular frames from a 360 video.

For every time window (1 / fps seconds) the sharpest frame is kept, which
avoids motion-blurred frames from walking.
"""

from __future__ import annotations

import json
import logging
import shutil
import subprocess
from pathlib import Path

import cv2
import numpy as np

log = logging.getLogger("pc360")

EXPORT_HELP = (
    "Open the recording in Insta360 Studio and export it as a 360 video "
    "(equirectangular, 2:1 aspect ratio, e.g. 5760x2880) with FlowState stabilisation ON "
    "(keeps the horizon level), then use that MP4 here."
)
INSV_HELP = "This is a raw Insta360 file (dual fisheye). " + EXPORT_HELP
NOT_360_HELP = "This is not a 2:1 equirectangular 360 video. " + EXPORT_HELP


def _sharpness(gray_small: np.ndarray) -> float:
    return float(cv2.Laplacian(gray_small, cv2.CV_32F).var())


def extract_frames(video: str | Path, work: str | Path, fps: float = 1.0,
                   start: float = 0.0, end: float | None = None,
                   max_width: int | None = None, pick_sharpest: bool = True,
                   jpeg_quality: int = 95, progress=None) -> list[dict]:
    video = Path(video)
    work = Path(work)
    if video.suffix.lower() == ".insv":
        raise ValueError(INSV_HELP)
    out_dir = work / "frames"
    if out_dir.exists():
        shutil.rmtree(out_dir)
    out_dir.mkdir(parents=True)

    cap = cv2.VideoCapture(str(video))
    ok = cap.isOpened()
    frame = None
    if ok:
        ok, frame = cap.read()
    if not ok or frame is None:
        cap.release()
        log.warning("OpenCV could not decode %s; trying ffmpeg.", video.name)
        return _extract_ffmpeg(video, work, fps, start, end, max_width, jpeg_quality)

    vfps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    nframes = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0)
    h, w = frame.shape[:2]
    log.info("Video %s: %dx%d, %.2f fps, %s frames (%.1f s)", video.name, w, h, vfps,
             nframes or "?", nframes / vfps if nframes else float("nan"))
    if abs(w - 2 * h) > 2:
        raise ValueError(f"Video is {w}x{h}. " + NOT_360_HELP)

    step = max(1, int(round(vfps / fps)))
    first = int(round(start * vfps))
    last = int(round(end * vfps)) - 1 if end else (nframes - 1 if nframes else 10**12)
    pending = frame
    if first > 0:
        cap.set(cv2.CAP_PROP_POS_FRAMES, first)
        pending = None
    small_w = 960
    records = []
    best = None  # (sharpness, frame_index, image)
    idx = first
    window_start = first
    params = [cv2.IMWRITE_JPEG_QUALITY, int(jpeg_quality)]

    def flush(b):
        if b is None:
            return
        sharp, fi, img = b
        if max_width and img.shape[1] > max_width:
            img = cv2.resize(img, (max_width, max_width // 2), interpolation=cv2.INTER_AREA)
        name = f"frame_{len(records):05d}.jpg"
        cv2.imwrite(str(out_dir / name), img, params)
        records.append({"name": name, "video_frame": int(fi), "time": fi / vfps,
                        "sharpness": round(sharp, 2)})
        if progress:
            progress(len(records))

    while idx <= last:
        if pending is not None:
            img, pending = pending, None
        elif pick_sharpest or (idx - window_start) % step == 0:
            ok, img = cap.read()
            if not ok:
                break
        else:
            if not cap.grab():
                break
            img = None
        if idx - window_start >= step:
            flush(best)
            best = None
            window_start += step * ((idx - window_start) // step)
        if img is not None:
            if pick_sharpest:
                g = cv2.cvtColor(cv2.resize(img, (small_w, small_w // 2),
                                            interpolation=cv2.INTER_AREA), cv2.COLOR_BGR2GRAY)
                # Judge sharpness away from the poles (stitching, operator).
                sh = _sharpness(g[small_w // 8: small_w * 3 // 8])
                if best is None or sh > best[0]:
                    best = (sh, idx, img)
            elif best is None:
                best = (0.0, idx, img)
        idx += 1
    flush(best)
    cap.release()
    if not records:
        raise RuntimeError("No frames could be extracted.")
    meta = {"video": str(video), "fps_requested": fps, "video_fps": vfps,
            "width": int(cv2.imread(str(out_dir / records[0]['name'])).shape[1]),
            "frames": records}
    (work / "frames.json").write_text(json.dumps(meta, indent=1))
    log.info("Extracted %d frames to %s", len(records), out_dir)
    return records


def _extract_ffmpeg(video, work, fps, start, end, max_width, jpeg_quality):
    ff = shutil.which("ffmpeg")
    if not ff:
        raise RuntimeError("OpenCV cannot decode this video and ffmpeg is not installed. "
                           "Install ffmpeg or re-export the video as H.264 MP4.")
    out_dir = Path(work) / "frames"
    vf = f"fps={fps}"
    if max_width:
        vf += f",scale='min({max_width},iw)':-2"
    cmd = [ff, "-hide_banner", "-loglevel", "error", "-ss", str(start)]
    if end:
        cmd += ["-to", str(end)]
    q = max(2, min(31, int(round(31 - jpeg_quality * 0.29))))
    cmd += ["-i", str(video), "-vf", vf, "-q:v", str(q), str(out_dir / "frame_%05d.jpg")]
    subprocess.run(cmd, check=True)
    files = sorted(out_dir.glob("frame_*.jpg"))
    records = []
    for i, f in enumerate(files):
        name = f"frame_{i:05d}.jpg"
        f.rename(out_dir / name)
        records.append({"name": name, "video_frame": None, "time": start + i / fps,
                        "sharpness": None})
    img = cv2.imread(str(out_dir / records[0]["name"]))
    h, w = img.shape[:2]
    if abs(w - 2 * h) > 2:
        raise ValueError(f"Video is {w}x{h}. " + NOT_360_HELP)
    meta = {"video": str(video), "fps_requested": fps, "video_fps": None, "width": w,
            "frames": records}
    (Path(work) / "frames.json").write_text(json.dumps(meta, indent=1))
    log.info("Extracted %d frames with ffmpeg", len(records))
    return records
