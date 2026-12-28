"""Compare a pipeline run on the synthetic scene with the ground truth.

usage: python tests/evaluate.py SYNTH_DIR WORK_DIR COLOURED_CLOUD
"""

import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from pc360.pointcloud import read_point_cloud  # noqa: E402


def rot_angle_deg(Ra, Rb):
    c = (np.trace(Ra @ Rb.T) - 1) / 2
    return float(np.degrees(np.arccos(np.clip(c, -1, 1))))


def main():
    synth, work, cloud = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
    gt = json.loads((synth / "gt_poses.json").read_text())
    copies = gt["copies_per_pose"]
    gtp = gt["poses"]
    frames = json.loads((work / "frames.json").read_text())["frames"]
    poses = json.loads((work / "align" / "poses.json").read_text())["frames"]
    by_name = {f["name"]: f for f in frames}

    sharp_ok, pos_err, rot_err = 0, [], []
    for p in poses:
        vf = by_name[p["name"]]["video_frame"]
        k = vf // copies
        sharp_ok += (vf % copies) == 1
        g = gtp[k]
        pos_err.append(np.linalg.norm(np.asarray(p["C"]) - np.asarray(g["C"])))
        rot_err.append(rot_angle_deg(np.asarray(p["R"]), np.asarray(g["R"])))
    pos_err, rot_err = np.array(pos_err), np.array(rot_err)
    print(f"frames with poses       : {len(poses)} / {len(gtp)}")
    print(f"sharp frame picked      : {sharp_ok} / {len(frames)}")
    print(f"camera position error   : median {100*np.median(pos_err):.1f} cm, max {100*pos_err.max():.1f} cm")
    print(f"camera rotation error   : median {np.median(rot_err):.2f} deg, max {rot_err.max():.2f} deg")

    gt_rgb = np.load(synth / "gt_rgb.npy").astype(np.float32)
    pc = read_point_cloud(cloud)
    rgb = pc.rgb.astype(np.float32)
    stats = json.loads((work / "colorize_stats.json").read_text())
    err = np.abs(rgb - gt_rgb).mean(1)
    gray = (rgb == 128).all(1)
    e = err[~gray]
    print(f"coloured points         : {stats['coloured_fraction']*100:.1f}%")
    print(f"colour error (0-255)    : mean {e.mean():.1f}, median {np.median(e):.1f}")
    print(f"within 20 levels        : {100*(e < 20).mean():.1f}%   within 40: {100*(e < 40).mean():.1f}%")
    # Baseline: what a random wrong colour would score, for scale.
    rng = np.random.default_rng(0)
    perm = gt_rgb[rng.permutation(len(gt_rgb))]
    print(f"(baseline random colours: mean error {np.abs(perm - gt_rgb).mean(1).mean():.1f})")


if __name__ == "__main__":
    main()
