"""High-level pipeline used by both the command line and the GUI."""

from __future__ import annotations

import json
import logging
import time
from dataclasses import dataclass, field
from pathlib import Path

from .pointcloud import read_point_cloud

log = logging.getLogger("pc360")


@dataclass
class Settings:
    # inputs / outputs
    video: str | None = None
    scan: str | None = None
    out: str | None = None
    work: str | None = None
    # frames
    fps: float = 1.0
    start: float = 0.0
    end: float | None = None
    max_width: int | None = None
    # masking (operator under the camera, tripod...)
    mask_below_deg: float = 50.0
    mask_image: str | None = None
    # sfm
    sfm_width: int = 3200
    max_features: int = 1024
    overlap: int = 6
    mapper: str = "incremental"
    sfm_mode: str = "rig"
    views: str = "overlapping"
    gpu: bool = False
    threads: int = -1
    # alignment
    up: str = "z"
    camera_height: float | None = None
    pairs: str | None = None
    matrix: str | None = None
    matrix_shift: list | None = None
    pick: bool = False
    icp: bool = True
    local_refine: bool = True
    align_voxel: float = 0.05
    # colouring
    max_range: float = 25.0
    min_range: float = 0.3
    blend: str = "auto"
    weight_power: float = 2.0
    color_width: int | None = None
    depth_width: int = 2048
    spacing: float = 0.0
    rel_tol: float = 0.02
    abs_tol: float = 0.03
    unseen: str = "keep"
    fill_radius: float = 0.0
    check_frames: int = 6
    extra: dict = field(default_factory=dict)

    def work_dir(self) -> Path:
        if self.work:
            return Path(self.work)
        if self.out:
            o = Path(self.out)
            return o.with_name(o.stem + "_work")
        return Path("pc360_work")


def projection_params(s: Settings):
    from .colorize import ProjectionParams
    return ProjectionParams(max_range=s.max_range, min_range=s.min_range,
                            depth_width=s.depth_width, spacing=s.spacing,
                            rel_tol=s.rel_tol, abs_tol=s.abs_tol,
                            mask_below_deg=s.mask_below_deg)


def step_extract(s: Settings):
    from .video import extract_frames
    if not s.video:
        raise ValueError("No video given.")
    return extract_frames(s.video, s.work_dir(), fps=s.fps, start=s.start, end=s.end,
                          max_width=s.max_width)


def step_sfm(s: Settings):
    from .sfm import run_sfm
    return run_sfm(s.work_dir(), sfm_width=s.sfm_width, max_features=s.max_features,
                   overlap=s.overlap, mapper=s.mapper, mode=s.sfm_mode, views=s.views,
                   mask_below_deg=s.mask_below_deg, mask_image=s.mask_image,
                   use_gpu=s.gpu, num_threads=s.threads)


def step_align(s: Settings, scan_pc=None):
    from .align import align
    scan_pc = scan_pc or read_point_cloud(s.scan)
    return align(s.work_dir(), scan_pc, up=s.up, camera_height=s.camera_height, pairs=s.pairs,
                 matrix=s.matrix, matrix_shift=s.matrix_shift, pick=s.pick, icp=s.icp,
                 local=s.local_refine, voxel=s.align_voxel)


def step_check(s: Settings, scan_pc=None):
    from .colorize import check_overlays
    scan_pc = scan_pc or read_point_cloud(s.scan)
    p = projection_params(s)
    return check_overlays(s.work_dir(), scan_pc, n_frames=s.check_frames, params=p)


def step_colorize(s: Settings, scan_pc=None, progress=None):
    from .colorize import colorize
    if not s.out:
        raise ValueError("No output file given.")
    scan_pc = scan_pc or read_point_cloud(s.scan)
    return colorize(s.work_dir(), scan_pc, s.out, blend=s.blend, weight_power=s.weight_power,
                    color_width=s.color_width, unseen=s.unseen, fill_radius=s.fill_radius,
                    params=projection_params(s), mask_image=s.mask_image, progress=progress)


def run_all(s: Settings, steps=("extract", "sfm", "align", "check", "colorize"), progress=None):
    work = s.work_dir()
    work.mkdir(parents=True, exist_ok=True)
    (work / "settings.json").write_text(json.dumps(s.__dict__, indent=1, default=str))
    t_all = time.time()
    scan_pc = None
    for step in steps:
        t0 = time.time()
        log.info("=== %s ===", step.upper())
        if step == "extract":
            step_extract(s)
        elif step == "sfm":
            step_sfm(s)
        else:
            if scan_pc is None:
                scan_pc = read_point_cloud(s.scan)
            if step == "align":
                step_align(s, scan_pc)
            elif step == "check":
                step_check(s, scan_pc)
            elif step == "colorize":
                step_colorize(s, scan_pc, progress=progress)
        log.info("%s done in %.1f s", step, time.time() - t0)
    if "colorize" in steps:
        log.info("All done in %.1f min. Output: %s", (time.time() - t_all) / 60, s.out)
    else:
        log.info("Finished %s in %.1f min.", ", ".join(steps), (time.time() - t_all) / 60)
