# 360 Point Cloud Colorizer (pc360)

Colours a point cloud (LiDAR, laser scanner, SLAM scanner, photogrammetry…) using
**nothing but a 360° video from an Insta360 camera**. No GPS, no trajectory file, no
timestamps and no calibration are needed.

```
video.mp4 ──► frames ──► camera poses (SfM) ──► aligned to the scan ──► colour each point
scan.laz  ──────────────────────────────────┘                           (occlusion aware)
```

How it works:

1. **Frames**: takes N frames per second from the video, keeping the sharpest frame
   in each time slot (less motion blur).
2. **Camera poses**: runs structure-from-motion (COLMAP/pycolmap) on the 360 frames. Each
   panorama is split into a rig of 12 virtual cameras. This gives the camera path, but
   in an arbitrary frame and scale.
3. **Alignment**: finds the scale, rotation and position that put the camera path into
   the scan:
   * the "up" direction comes from the horizon-levelled video;
   * the scale comes from the camera height above the floor;
   * a search over every heading matches the walls/columns of both;
   * ICP refines the result;
   * a per-frame refinement absorbs SfM drift on long walks.
4. **Check images**: show the scan's edges over the video frames, so you can confirm
   the alignment by eye.
5. **Colouring**: projects every scan point into the frames that really see it.
   Occlusion uses a depth buffer whose splats match your scan's point spacing. It then
   takes the median of the 5 closest views, which removes people walking by and
   reflections.

Tested end-to-end on a synthetic scene with ground truth: camera positions to within 2–3 mm
and 0.02°, 98% of points coloured, median colour error 4/255.

---

## Download

Open the [360 Point Cloud Colorizer 1.0.0 release](https://github.com/Jeandoumit/softwares/releases/tag/cloud-colorizer-v1.0.0)
and download `360-Point-Cloud-Colorizer-1.0.0.zip`. Unzip it to a short location such as `C:\`,
install Python as in step 1 below, then double-click `run_gui.bat`.

**In short:** give it a 360° video exported from Insta360 Studio and a point cloud, choose
the output file, enter the camera height above the floor and press **Run all**. Then look at
the images in `<output>_work\check`: the scan's edges should sit on the real edges.

> Masks for this program are one 2:1 image for the whole video, with white = ignore.
> [PanoMask](../PanoMask) masks (one per photo, black = ignore) cannot be used directly here.

---

## 1. Install

You need **Python 3.10 – 3.13 (64-bit)** on **Windows x64, macOS Apple Silicon or Linux x86-64**.
(pycolmap has no ready-made package for Intel Macs.)

**Easiest:** double-click **`run_gui.bat`** (Windows) or run **`./run_gui.sh`** (macOS/Linux).
The first start installs everything into a private `.venv` folder (needs internet, a few minutes).

**Manual:**

```bash
pip install -r requirements.txt
python -m pc360 gui            # graphical interface
python -m pc360 run --help     # command line
```

Optional extras: `pip install pye57` (read **E57**) and `pip install open3d` (pick matching
points by clicking, `--pick`). On macOS with Homebrew Python, the GUI needs `brew install python-tk`.
On Linux: `sudo apt install python3-tk`.

## 2. Prepare the video in Insta360 Studio

* Export as **360 video** (equirectangular MP4, 2:1, e.g. 5760×2880). Do **not** export a
  reframed/flat video. Raw `.insv` files can't be used directly.
* Turn **FlowState stabilisation ON**: it levels the horizon, which the automatic alignment relies on.
* Direction lock on or off: both work.
* If your PC can't decode H.265, export H.264.

**Recording tips:** walk slowly and steadily through the scanned area, with the camera on a
stick above your head (you then appear small at the bottom of the image). Avoid long stops
and shoot in decent light. The scene should look the same as when it was scanned.

## 3. Run it

### GUI

Pick the video, the point cloud and the output file, enter the **camera height** (approximate
height of the camera above the floor while walking, e.g. 1.7 m on a stick above your head),
and press **Run all**. The log shows progress. When it finishes, look at the check images in
`<output>_work/check/`.

### Command line

```bash
python -m pc360 run --video walk.mp4 --scan building.laz --out building_colored.laz --camera-height 1.7
```

All intermediate results go to a working folder (default: `<output name>_work`). Each step can
be re-run on its own, e.g. to try other colouring settings without redoing SfM:

```bash
python -m pc360 extract  --video walk.mp4 -w work --fps 1
python -m pc360 sfm      -w work
python -m pc360 align    -w work --scan building.laz --camera-height 1.7
python -m pc360 check    -w work --scan building.laz
python -m pc360 colorize -w work --scan building.laz --out building_colored.laz --blend best
```

## 4. Check the result

* **Log line after alignment**, e.g. `Model 0 aligned: scale 1.09, 97% of SfM points within 0.10 m of the scan`.
  Above ~60% is good. Below 25% gives a warning, and the alignment is probably wrong.
* **`work/check/check_frame_*.jpg`**: top half shows the frame in grey with the scan's depth edges
  in magenta. They should sit exactly on the edges of walls, doors, columns and furniture.
  The bottom half shows the scan's depth over the frame.
* **`work/align/aligned_sparse_model0.ply`** and **`trajectory.ply`**: open them together with your
  scan in CloudCompare. The SfM points should lie on the scan's surfaces and the trajectory
  (red) where you walked.

## 5. Settings that matter

| Setting | Default | When to change |
|---|---|---|
| `--fps` | 1 | 2 for fast walking, tight rooms, stairs; 0.5 for very slow walks |
| `--camera-height` | auto | Set it! Makes scale detection fast and reliable |
| `--up` | z | `y` for Y-up clouds (some phone/photogrammetry exports) |
| `--mask-below-deg` | 50 | Ignores everything more than 50° below the horizon (you, holding the camera). Lower it to 30 to ignore more, if you hold the camera low |
| `--mask-image` | – | A 2:1 PNG, white = ignore in every frame (e.g. the operator). Paint it over any frame from `work/frames` |
| `--max-range` | 25 m | Smaller (10–15) indoors for sharper colours; larger outdoors |
| `--blend` | auto (= median) | `best` = sharpest single view; `mean` = least memory |
| `--unseen` | keep | What to do with points no frame saw: keep their colour (grey if none), `gray`, or `drop` |
| `--fill-radius` | 0 | e.g. 0.05 colours small unseen gaps from neighbours |
| `--max-features` / `--overlap` | 1024 / 6 | Raise if SfM registers too few frames |
| `--gpu` | off | Only with a CUDA build of pycolmap |

## 6. If automatic alignment fails

Give it a rough starting alignment; ICP refines it afterwards.

* **Point pairs** (`--pairs pairs.txt`): open `work/sfm/model_0_sparse.ply` (coloured SfM points)
  and your scan in CloudCompare. Note ≥3 well-spread matching points (corners, poles) and
  write one line per point: `sfm_x sfm_y sfm_z scan_x scan_y scan_z`.
* **Matrix** (`--matrix m.txt`): use CloudCompare's *Align (point pairs picking)* tool with
  *adjust scale* ticked, then save the 4×4 matrix. If CloudCompare applied a *global shift* to
  your scan, also pass it: `--matrix-shift -500000 -4000000 0`.
* **Click** (`--pick`, needs open3d): two windows open. Shift+click the same points in the
  same order in each.

If SfM splits the video into several pieces (`SfM model 0`, `model 1`, … in the log), each
piece is aligned to the scan separately. Frames that SfM couldn't place are not used.

## 7. Speed and memory

On a normal PC, the SfM step takes about 5–20 min for 300 frames (much faster with `--gpu`).
Colouring takes about 1–4 s per frame, depending on how many points lie within `--max-range`.
Memory is about 50 bytes per point (a 50 M point cloud ≈ 3–4 GB). Above 120 M points `auto`
switches to `mean` blending to save memory.

## 8. Formats

Input: LAS, LAZ, PLY, E57, PCD, XYZ/TXT/CSV/PTS. Output: LAS, LAZ, PLY, PCD, XYZ/TXT/CSV/PTS.
LAS/LAZ and PLY keep all their original attributes (intensity, classification, normals, …).
Only RGB is added or replaced, and LAS point formats without RGB are upgraded (e.g. 1 → 3).

## 9. Poses from other software

`work/align/poses.json` holds, for each frame, `R` (3×3 rotation from scan axes into the
panorama frame: x right, y down, z forward = image centre) and `C` (camera centre in scan
coordinates). If you already have poses (e.g. from Metashape), write this file yourself and
run only `colorize`.

## 10. Limitations

* Colours come from the video as is. There's no exposure balancing between frames (the median
  blend hides most of it).
* Surfaces the camera never saw stay uncoloured (see `--unseen` / `--fill-radius`).
* Objects that moved between scanning and filming get wrong colours there.
* The automatic alignment needs some vertical structure (walls, columns, facades, trees).
  For open, flat terrain use a manual start.

## Tests

```bash
python tests/make_synthetic.py /tmp/synth               # textured room + 360 video + scan + ground truth
python -m pc360 run -v /tmp/synth/video.mp4 -s /tmp/synth/scan.las -o /tmp/synth/out.las --fps 2 --camera-height 1.6
python tests/evaluate.py /tmp/synth /tmp/synth/out_work /tmp/synth/out.las
python -m pytest tests/test_io.py
```

## License

Released under the [MIT License](../../LICENSE).
