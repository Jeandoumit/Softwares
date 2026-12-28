"""Structure-from-motion on extracted 360 frames (pycolmap).

Each equirectangular frame is rendered into a rig of virtual pinhole cameras
(the approach of ``pycolmap.panorama``), features are extracted with masks that
hide the nadir (operator / selfie stick) and any user mask, frames are matched
sequentially and mapped with rig constraints. The result is one pose per
frame: ``pano_from_world`` (R, t) in COLMAP's arbitrary SfM frame.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import cv2
import numpy as np

from .equirect import perspective_maps, perspective_rays

log = logging.getLogger("pc360")


def load_user_mask(mask_path: str | Path | None, width: int, height: int) -> np.ndarray | None:
    """User mask image (any size, 2:1). White = ignore, black = use."""
    if not mask_path:
        return None
    m = cv2.imread(str(mask_path), cv2.IMREAD_GRAYSCALE)
    if m is None:
        raise FileNotFoundError(f"Cannot read mask image {mask_path}")
    m = cv2.resize(m, (width, height), interpolation=cv2.INTER_NEAREST)
    return m > 127


def _import_pycolmap():
    try:
        import pycolmap
        from pycolmap import panorama as pp
    except ImportError as e:  # pragma: no cover
        raise ImportError(
            "pycolmap >= 4.2 is required for the SfM step: pip install 'pycolmap>=4.2'") from e
    return pycolmap, pp


def run_sfm(work: str | Path, sfm_width: int = 3200, max_features: int = 1024,
            overlap: int = 6, mapper: str = "incremental", mode: str = "rig",
            views: str = "overlapping", mask_below_deg: float = 50.0,
            mask_image: str | Path | None = None, use_gpu: bool = False,
            num_threads: int = -1, min_model_frames: int = 5) -> dict:
    pycolmap, pp = _import_pycolmap()
    work = Path(work)
    meta = json.loads((work / "frames.json").read_text())
    frame_names = [f["name"] for f in meta["frames"]]
    frames_dir = work / "frames"
    sfm_dir = work / "sfm"
    if sfm_dir.exists():
        shutil.rmtree(sfm_dir)
    sfm_dir.mkdir(parents=True)
    db_path = sfm_dir / "database.db"
    rec_path = sfm_dir / "sparse"
    rec_path.mkdir()

    src_w = int(meta.get("width") or sfm_width)
    pano_w = int(min(sfm_width, src_w)) // 4 * 4
    pano_h = pano_w // 2
    user_mask = load_user_mask(mask_image, pano_w, pano_h)
    nthreads = num_threads if num_threads > 0 else (os.cpu_count() or 2)

    if mode == "spherical":
        recs, rots = _sfm_spherical(pycolmap, frames_dir, frame_names, sfm_dir, db_path, rec_path,
                                    pano_w, pano_h, max_features, overlap, mapper, use_gpu,
                                    num_threads, mask_below_deg, user_mask, nthreads)
    else:
        recs, rots = _sfm_rig(pycolmap, pp, frames_dir, frame_names, sfm_dir, db_path, rec_path,
                              pano_w, pano_h, max_features, overlap, mapper, views, use_gpu,
                              num_threads, mask_below_deg, user_mask, nthreads)

    # ---------------------------------------------------------------- export
    name_to_idx = {n: i for i, n in enumerate(frame_names)}
    models = []
    for k, rec in sorted(recs.items(), key=lambda kv: -kv[1].num_reg_images()):
        model = _export_model(rec, rots, name_to_idx, mode)
        if model is None or len(model["frame_idx"]) < min_model_frames:
            continue
        mid = len(models)
        np.savez_compressed(sfm_dir / f"model_{mid}.npz", **model)
        from .pointcloud import write_simple_ply
        write_simple_ply(sfm_dir / f"model_{mid}_sparse.ply", model["xyz"], model["rgb"])
        models.append({"id": mid, "frames": int(len(model["frame_idx"])),
                       "points": int(len(model["xyz"]))})
        log.info("SfM model %d: %d / %d frames registered, %d points", mid,
                 len(model["frame_idx"]), len(frame_names), len(model["xyz"]))
    if not models:
        raise RuntimeError(
            "SfM failed: no model with enough registered frames. Try more frames (higher fps), "
            "more features (--max-features), or check that the video is equirectangular.")
    registered = sum(m["frames"] for m in models)
    summary = {"models": models, "frames_total": len(frame_names),
               "frames_registered": registered, "mode": mode, "sfm_width": pano_w}
    (sfm_dir / "summary.json").write_text(json.dumps(summary, indent=1))
    if registered < 0.8 * len(frame_names):
        log.warning("Only %d of %d frames were registered. Unregistered frames are not used "
                    "for colouring.", registered, len(frame_names))
    return summary


# ------------------------------------------------------------------ rig mode

def _sfm_rig(pycolmap, pp, frames_dir, frame_names, sfm_dir, db_path, rec_path, pano_w, pano_h,
             max_features, overlap, mapper, views, use_gpu, num_threads, mask_below_deg,
             user_mask, nthreads):
    key = (pp.PanoRenderType.PERSPECTIVE_NON_OVERLAPPING if views == "fast"
           else pp.PanoRenderType.PERSPECTIVE_OVERLAPPING)
    ro = pp.PANO_RENDER_OPTIONS[key]
    rots = [np.asarray(r, np.float64) for r in
            pp.get_virtual_rotations(num_steps_yaw=ro.num_steps_yaw, pitches_deg=ro.pitches_deg)]
    rig_config = pp.create_pano_rig_config(rots)
    cam = pp.create_virtual_camera(pano_width=pano_w, pano_height=pano_h,
                                   hfov_deg=ro.hfov_deg, vfov_deg=ro.vfov_deg)
    for rc in rig_config.cameras:
        rc.camera = cam
    focal = float(cam.params[0])
    rays = perspective_rays(cam.width, cam.height, focal)
    centers = np.stack([r[2] for r in rots])  # optical axes in pano frame

    image_dir = sfm_dir / "images"
    mask_dir = sfm_dir / "masks"
    maps, masks = [], []
    for k, r in enumerate(rots):
        mx, my, lat, rays_pano = perspective_maps(r, rays, pano_w, pano_h)
        owner = np.argmax(rays_pano @ centers.T, -1) == k
        keep = owner.copy()
        if mask_below_deg and mask_below_deg > 0:
            keep &= lat > -np.deg2rad(mask_below_deg)
        if user_mask is not None:
            ui = np.clip(np.rint(mx).astype(int) % pano_w, 0, pano_w - 1)
            vi = np.clip(np.rint(my).astype(int), 0, pano_h - 1)
            keep &= ~user_mask[vi, ui]
        maps.append((mx, my))
        masks.append((keep * 255).astype(np.uint8))
        (image_dir / f"pano_camera{k}").mkdir(parents=True, exist_ok=True)
        (mask_dir / f"pano_camera{k}").mkdir(parents=True, exist_ok=True)
    log.info("Rendering %d virtual views (%dx%d) for each of %d frames", len(rots),
             cam.width, cam.height, len(frame_names))

    def render(name):
        img = cv2.imread(str(frames_dir / name))
        if img is None:
            raise RuntimeError(f"Cannot read {name}")
        img = cv2.resize(img, (pano_w, pano_h), interpolation=cv2.INTER_AREA)
        for k, (mx, my) in enumerate(maps):
            view = cv2.remap(img, mx, my, cv2.INTER_LINEAR, borderMode=cv2.BORDER_WRAP)
            cv2.imwrite(str(image_dir / f"pano_camera{k}" / name), view,
                        [cv2.IMWRITE_JPEG_QUALITY, 95])
            cv2.imwrite(str(mask_dir / f"pano_camera{k}" / f"{name}.png"), masks[k])

    with ThreadPoolExecutor(max_workers=nthreads) as ex:
        list(ex.map(render, frame_names))

    log.info("Extracting features (up to %d per view)...", max_features)
    reader = pycolmap.ImageReaderOptions(mask_path=str(mask_dir), camera_model=cam.model_name,
                                         camera_params=cam.params_to_string())
    ext = pycolmap.FeatureExtractionOptions()
    ext.use_gpu = bool(use_gpu)
    ext.num_threads = num_threads
    ext.max_image_size = max(cam.width, cam.height)
    ext.sift.max_num_features = int(max_features)
    pycolmap.extract_features(db_path, image_dir, reader_options=reader,
                              camera_mode=pycolmap.CameraMode.PER_FOLDER, extraction_options=ext)
    with pycolmap.Database.open(db_path) as db:
        pycolmap.apply_rig_config([rig_config], db)

    log.info("Matching frames (sequential, overlap %d)...", overlap)
    mo = pycolmap.FeatureMatchingOptions()
    mo.rig_verification = True
    mo.skip_image_pairs_in_same_frame = True
    mo.use_gpu = bool(use_gpu)
    mo.num_threads = num_threads
    po = pycolmap.SequentialPairingOptions()
    po.overlap = int(overlap)
    po.quadratic_overlap = True
    pycolmap.match_sequential(db_path, matching_options=mo, pairing_options=po)

    log.info("Reconstructing (%s mapper)...", mapper)
    if mapper == "global":
        opts = pycolmap.GlobalPipelineOptions(
            num_threads=num_threads,
            mapper=pycolmap.GlobalMapperOptions(num_threads=num_threads,
                                                refine_sensor_from_rig=False))
        opts.mapper.bundle_adjustment.refine_focal_length = False
        opts.mapper.bundle_adjustment.refine_principal_point = False
        opts.mapper.bundle_adjustment.refine_extra_params = False
        recs = pycolmap.global_mapping(db_path, image_dir, rec_path, opts)
    else:
        opts = pycolmap.IncrementalPipelineOptions(
            num_threads=num_threads, ba_refine_sensor_from_rig=False,
            ba_refine_focal_length=False, ba_refine_principal_point=False,
            ba_refine_extra_params=False)
        recs = pycolmap.incremental_mapping(db_path, image_dir, rec_path, opts)
    return recs, rots


# ------------------------------------------------------------ spherical mode

def _sfm_spherical(pycolmap, frames_dir, frame_names, sfm_dir, db_path, rec_path, pano_w, pano_h,
                   max_features, overlap, mapper, use_gpu, num_threads, mask_below_deg,
                   user_mask, nthreads):
    image_dir = sfm_dir / "images"
    mask_dir = sfm_dir / "masks"
    image_dir.mkdir()
    mask_dir.mkdir()
    v = (np.arange(pano_h) + 0.5) / pano_h
    lat = (0.5 - v) * np.pi
    mask = np.repeat((lat > -np.deg2rad(mask_below_deg or 90.0))[:, None], pano_w, 1)
    if user_mask is not None:
        mask &= ~user_mask
    mask_u8 = (mask * 255).astype(np.uint8)

    def resize(name):
        img = cv2.imread(str(frames_dir / name))
        img = cv2.resize(img, (pano_w, pano_h), interpolation=cv2.INTER_AREA)
        cv2.imwrite(str(image_dir / name), img, [cv2.IMWRITE_JPEG_QUALITY, 95])
        cv2.imwrite(str(mask_dir / f"{name}.png"), mask_u8)

    with ThreadPoolExecutor(max_workers=nthreads) as ex:
        list(ex.map(resize, frame_names))
    reader = pycolmap.ImageReaderOptions(camera_model="EQUIRECTANGULAR", mask_path=str(mask_dir))
    ext = pycolmap.FeatureExtractionOptions()
    ext.use_gpu = bool(use_gpu)
    ext.num_threads = num_threads
    ext.max_image_size = pano_w
    ext.sift.max_num_features = int(max_features) * 10
    pycolmap.extract_features(db_path, image_dir, reader_options=reader,
                              camera_mode=pycolmap.CameraMode.SINGLE, extraction_options=ext)
    mo = pycolmap.FeatureMatchingOptions()
    mo.use_gpu = bool(use_gpu)
    mo.num_threads = num_threads
    po = pycolmap.SequentialPairingOptions()
    po.overlap = int(overlap)
    pycolmap.match_sequential(db_path, matching_options=mo, pairing_options=po)
    if mapper == "global":
        recs = pycolmap.global_mapping(db_path, image_dir, rec_path,
                                       pycolmap.GlobalPipelineOptions(num_threads=num_threads))
    else:
        recs = pycolmap.incremental_mapping(db_path, image_dir, rec_path,
                                            pycolmap.IncrementalPipelineOptions(num_threads=num_threads))
    return recs, None


# -------------------------------------------------------------------- export

def _pose(rigid) -> tuple[np.ndarray, np.ndarray]:
    m = np.asarray(rigid.matrix(), np.float64)
    return m[:, :3].copy(), m[:, 3].copy()


def _export_model(rec, rots, name_to_idx, mode):
    """Convert a pycolmap reconstruction to per-frame pano poses + points."""
    pano_R, pano_t, fidx = [], [], []
    image_to_frame = {}
    seen = {}
    for image_id, image in rec.images.items():
        if not image.has_pose:
            continue
        if mode == "spherical":
            pano_name = image.name
            cfw = image.cam_from_world
            cfw = cfw() if callable(cfw) else cfw
            R, t = _pose(cfw)
        else:
            prefix, pano_name = image.name.split("/", 1)
            if pano_name not in seen:
                frame = rec.frames[image.frame_id]
                R_rw, t_rw = _pose(frame.rig_from_world)
                # rig == virtual camera 0; pano_from_world = pano_from_cam0 * cam0_from_world
                R0 = rots[0]
                R, t = R0.T @ R_rw, R0.T @ t_rw
            else:
                R = t = None
        if pano_name not in name_to_idx:
            continue
        if pano_name not in seen:
            seen[pano_name] = len(fidx)
            pano_R.append(R)
            pano_t.append(t)
            fidx.append(name_to_idx[pano_name])
        image_to_frame[image_id] = seen[pano_name]
    if not fidx:
        return None
    xyz, rgb, obs_p, obs_f, err = [], [], [], [], []
    for p_i, (pid, p) in enumerate(rec.points3D.items()):
        xyz.append(p.xyz)
        rgb.append(p.color)
        err.append(p.error)
        frames_of_point = {image_to_frame[el.image_id] for el in p.track.elements
                           if el.image_id in image_to_frame}
        for f in frames_of_point:
            obs_p.append(p_i)
            obs_f.append(f)
    order = np.argsort(fidx)
    remap = np.empty(len(order), np.int64)
    remap[order] = np.arange(len(order))
    return {
        "frame_idx": np.asarray(fidx, np.int64)[order],
        "R": np.asarray(pano_R)[order],
        "t": np.asarray(pano_t)[order],
        "xyz": np.asarray(xyz, np.float64).reshape(-1, 3),
        "rgb": np.asarray(rgb, np.uint8).reshape(-1, 3),
        "error": np.asarray(err, np.float32),
        "obs_point": np.asarray(obs_p, np.int64),
        "obs_frame": remap[np.asarray(obs_f, np.int64)] if obs_f else np.zeros(0, np.int64),
    }
