"""Command line interface: pc360 <command> [options]."""

from __future__ import annotations

import argparse
import logging
import sys

from . import __version__
from .pipeline import Settings, run_all

log = logging.getLogger("pc360")


def setup_logging(verbose: bool = False):
    logging.basicConfig(level=logging.INFO, format="%(asctime)s  %(message)s", datefmt="%H:%M:%S")
    try:
        import pycolmap
        pycolmap.logging.minloglevel = 0 if verbose else 1
    except Exception:
        pass


def add_io(p, video=False, scan=False, out=False):
    if video:
        p.add_argument("--video", "-v", required=True, help="Equirectangular 360 video (MP4 exported from Insta360 Studio)")
    if scan:
        p.add_argument("--scan", "-s", required=True, help="Point cloud: LAS/LAZ/PLY/E57/PCD/XYZ/TXT/CSV/PTS")
    if out:
        p.add_argument("--out", "-o", required=True, help="Output coloured point cloud (.las/.laz/.ply/.pcd/.xyz/.txt)")
    p.add_argument("--work", "-w", help="Working folder (default: <out>_work next to the output)")


def add_extract(p):
    g = p.add_argument_group("frames")
    g.add_argument("--fps", type=float, default=1.0,
                   help="Frames per second taken from the video (default 1; use 2 for fast motion or tight spaces)")
    g.add_argument("--start", type=float, default=0.0, help="Start time in seconds")
    g.add_argument("--end", type=float, help="End time in seconds")
    g.add_argument("--max-width", type=int, help="Downscale frames wider than this (default: keep full resolution)")


def add_mask(p):
    g = p.add_argument_group("masking")
    g.add_argument("--mask-below-deg", type=float, default=50.0,
                   help="Ignore image content more than this many degrees below the horizon "
                        "(person holding the camera). 0 disables. Default 50")
    g.add_argument("--mask-image", help="Optional 2:1 mask image, white = ignore (applies to every frame)")


def add_sfm(p):
    g = p.add_argument_group("structure from motion")
    g.add_argument("--sfm-width", type=int, default=3200, help="Panorama width used for SfM (default 3200)")
    g.add_argument("--max-features", type=int, default=1024, help="SIFT features per virtual view (default 1024)")
    g.add_argument("--overlap", type=int, default=6, help="Sequential matching overlap (default 6, quadratic)")
    g.add_argument("--mapper", choices=["incremental", "global"], default="incremental")
    g.add_argument("--sfm-mode", choices=["rig", "spherical"], default="rig",
                   help="rig: virtual perspective cameras (robust, default); spherical: native equirectangular")
    g.add_argument("--views", choices=["overlapping", "fast"], default="overlapping",
                   help="Virtual views per frame: 12 (overlapping) or 4 (fast)")
    g.add_argument("--gpu", action="store_true", help="Use the GPU (needs a CUDA build of pycolmap)")
    g.add_argument("--threads", type=int, default=-1)


def add_align(p):
    g = p.add_argument_group("alignment to the scan")
    g.add_argument("--up", choices=["z", "-z", "y", "-y", "x", "-x"], default="z",
                   help="Vertical axis of the scan (default z)")
    g.add_argument("--camera-height", type=float,
                   help="Approximate camera height above the floor in metres (e.g. 1.7 on a stick "
                        "over the head). Strongly recommended: makes scale estimation reliable")
    g.add_argument("--pairs", help="Manual start: text file with >=3 lines 'sfm_x sfm_y sfm_z scan_x scan_y scan_z'")
    g.add_argument("--matrix", help="Manual start: 4x4 matrix (SfM -> scan), e.g. from CloudCompare")
    g.add_argument("--matrix-shift", type=float, nargs=3, metavar=("X", "Y", "Z"),
                   help="Global shift CloudCompare applied to the scan (if the matrix came from CC)")
    g.add_argument("--pick", action="store_true", help="Manual start: pick matching points interactively (needs open3d)")
    g.add_argument("--no-icp", dest="icp", action="store_false", help="Do not refine a manual alignment")
    g.add_argument("--no-local-refine", dest="local_refine", action="store_false",
                   help="Disable per-frame refinement (use one global transform)")
    g.add_argument("--align-voxel", type=float, default=0.05, help="Scan subsampling for alignment (m)")


def add_color(p):
    g = p.add_argument_group("colouring")
    g.add_argument("--max-range", type=float, default=25.0, help="Max camera-to-point distance used (m)")
    g.add_argument("--min-range", type=float, default=0.3)
    g.add_argument("--blend", choices=["auto", "median", "mean", "best"], default="auto",
                   help="median: median of the 5 closest views - sharp and robust to people walking by "
                        "(default via auto, ~25 bytes/point extra memory); mean: distance-weighted "
                        "average (least memory; auto uses it above 120M points); best: closest view only")
    g.add_argument("--weight-power", type=float, default=2.0, help="Weight = 1/distance^p (default 2)")
    g.add_argument("--color-width", type=int, help="Downscale frames for colouring (faster, less detail)")
    g.add_argument("--depth-width", type=int, default=2048, help="Occlusion buffer width (default 2048)")
    g.add_argument("--spacing", type=float, default=0.0, help="Scan point spacing in m (0 = estimate)")
    g.add_argument("--rel-tol", type=float, default=0.02, help="Occlusion tolerance, relative (default 0.02)")
    g.add_argument("--abs-tol", type=float, default=0.03, help="Occlusion tolerance in m (default 0.03)")
    g.add_argument("--unseen", choices=["keep", "gray", "drop"], default="keep",
                   help="Points no frame saw: keep their original colour (gray if none), gray, or drop them")
    g.add_argument("--fill-radius", type=float, default=0.0,
                   help="Colour unseen points from coloured neighbours within this radius (m)")
    g.add_argument("--check-frames", type=int, default=6, help="Number of overlay check images")


def settings_from(args) -> Settings:
    s = Settings()
    for k, v in vars(args).items():
        if hasattr(s, k) and v is not None:
            setattr(s, k, v)
    return s


def main(argv=None):
    ap = argparse.ArgumentParser(prog="pc360", description="Colourise point clouds from Insta360 (360) video.")
    ap.add_argument("--version", action="version", version=__version__)
    ap.add_argument("--verbose", action="store_true", help="Show detailed COLMAP logs")
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("run", help="Do everything: extract, SfM, align, check, colorize")
    add_io(p, video=True, scan=True, out=True)
    add_extract(p); add_mask(p); add_sfm(p); add_align(p); add_color(p)

    p = sub.add_parser("extract", help="1. Extract frames from the video")
    add_io(p, video=True)
    add_extract(p)

    p = sub.add_parser("sfm", help="2. Recover camera poses (structure from motion)")
    add_io(p)
    add_mask(p); add_sfm(p)

    p = sub.add_parser("align", help="3. Register the camera path to the scan")
    add_io(p, scan=True)
    add_align(p)

    p = sub.add_parser("check", help="4. Write overlay images to verify the alignment")
    add_io(p, scan=True)
    add_color(p)

    p = sub.add_parser("colorize", help="5. Colour the scan")
    add_io(p, scan=True, out=True)
    add_mask(p); add_color(p)

    sub.add_parser("gui", help="Open the graphical interface")

    args = ap.parse_args(argv)
    setup_logging(args.verbose)
    if args.cmd == "gui":
        from .gui import main as gui_main
        return gui_main()
    s = settings_from(args)
    if args.cmd != "run" and not s.work:
        ap.error("--work is required for individual steps")
    steps = {"run": ("extract", "sfm", "align", "check", "colorize")}.get(args.cmd, (args.cmd,))
    try:
        run_all(s, steps)
    except KeyboardInterrupt:
        log.error("Interrupted.")
        return 130
    except Exception as e:  # show a clean message, details with --verbose
        if args.verbose:
            raise
        log.error("ERROR: %s", e)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
