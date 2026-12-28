# 360° tools for point clouds

Two separate programs. Each has its own installer and guide.

| Program | What it does | Start (Windows) |
|---|---|---|
| **PanoMask** (this page) | Masks sky, people and vehicles in 360° photos, for a cleaner point cloud in Agisoft Metashape | `PanoMask.bat` |
| **[360 Point Cloud Colorizer](pc360-colorizer/README.md)** | Adds colour to an existing point cloud, such as a LiDAR scan, using a 360° video | `pc360-colorizer\run_gui.bat` |

**Which one do I need?** To *create* a point cloud from 360° photos in Metashape,
use PanoMask. If you *already have* a scan without colour and a 360° video of the
same place, use the Colorizer.

---

# 360 Point Cloud Colorizer in short

You give it a 360° video exported from Insta360 Studio and a point cloud (LAS, LAZ,
PLY, E57, PCD or text). No GPS or calibration is needed. It:

1. takes sharp frames from the video;
2. works out where the camera was in each frame;
3. fits that camera path onto the scan;
4. saves check images, so you can see whether the fit is right;
5. colours each point from the closest frames that really see it.

**To use it:** install 64-bit Python 3.10 – 3.13, double-click
`pc360-colorizer\run_gui.bat`, choose the video, the point cloud and the output file,
enter the camera height above the floor, and press **Run all**. Then look at the
images in `<output>_work\check`: the scan's edges should sit on the real edges.

**Tested** on Linux with the included artificial room: all 48 frames were placed, with
a median camera error of 0.2 cm, and 97.7% of points were coloured. Real recordings
will be less exact.

**Masks differ between the two programs.** The Colorizer takes one mask for the whole
video, with white = ignore. PanoMask makes one mask per photo, with black = ignore,
so its masks cannot be used directly in the Colorizer.

Full guide: [pc360-colorizer/README.md](pc360-colorizer/README.md)

---

# PanoMask

Makes sky, people and vehicle masks for 360° panoramas, ready to import into
Agisoft Metashape. The aim is a point cloud without the blue points that come
from the sky.

> **Status: early version.** The mask-making steps were tested on an artificial
> panorama, and the installer on Linux with a stand-in for the AI model. The
> Windows installer and the mask quality on real photos are not confirmed yet.
> Try about 5 images before a full project.

## How it works

1. The panorama is cut into overlapping flat views, because AI models misread
   stretched 360° images.
2. An AI model (Mask2Former) finds sky, people and vehicles in each view.
3. The results are blended back into one panorama mask, including across the
   left/right edge.
4. The sky mask is enlarged slightly, and sky-coloured pixels near the sky are
   added: gaps between leaves, wires and roof edges. These are a common source
   of blue points.

In the masks, white is used and black is ignored.

## Install (Windows)

1. Install 64-bit Python 3.12 from [python.org](https://www.python.org).
2. Open the [PanoMask 1.0.0 release](https://github.com/Jeandoumit/softwares/releases/tag/panomask-v1.0.0)
   and download `PanoMask-1.0.0-windows.zip`. Right-click it, choose
   **Extract All**, and pick a short location such as `C:\` (giving `C:\PanoMask`).
   The 360 Point Cloud Colorizer is included, in `PanoMask\pc360-colorizer`.
3. Double-click `PanoMask.bat` and choose a version.

| Version | Download | Best for |
|---|---|---|
| 1 = LIGHT | About 450 MB | Weak internet or no NVIDIA card. Slower, less accurate |
| 2 = FULL | Several GB | NVIDIA graphics card. Best masks |

If the internet cuts, leave the window open, or start `PanoMask.bat` again
later: it continues. After installation it works without internet.

If it stops, read the line starting with **REASON**. It is also saved in
`install_log.txt`.

**Very weak internet:** install on another Windows computer with the same Python
version, copy the whole folder by USB, delete `.venv` in the copy, and start
`PanoMask.bat`. It installs from the copied files.

## Make the masks

1. Choose the panorama folder (full 2:1 images: JPG, PNG or TIFF) and a
   different masks folder.
2. Press **Start**.
3. Check the `previews` folder: pink = sky, red = people, yellow = vehicles,
   green = bottom circle.

## Use them in Metashape

1. **Tools > Camera Calibration**: set the type to **Spherical**.
2. **File > Import > Import Masks**: method **From File**, operation
   **Replacement**, filename template `{filename}_mask.png`, all cameras.
3. Open one photo and check that the sky is the masked part.
4. **Align Photos > Advanced**: apply masks to **Key points**.
5. Build the point cloud from **new** depth maps. Old ones were made without the
   masks and can bring the blue points back.

## If the result is not right

| Problem | Change |
|---|---|
| Blue points on edges | Enlarge sky from 6 to 10–15 |
| Blue points inside trees | Blue-edge search distance from 40 to 100 |
| White walls masked under a cloudy sky | Lower the blue-edge strength, or 0 |
| Small people or cars missed | Quality: high |
| Tripod or car roof visible | Bottom circle: 10–30 degrees |
| Indoor images | Untick Sky |

Tick **Replace existing masks** when running again with new settings.

## Command line

```
PanoMask.bat "D:\panos" "D:\panos_masks" --quality high --nadir 15
```

## Files

| File | Purpose |
|---|---|
| `PanoMask.bat` | Installs on first use, then starts the program |
| `install.py` | Downloads the parts and continues after interruptions |
| `pano_mask.py` | The program |
| `requirements.txt` | Python packages it needs |
| `pc360-colorizer/` | The Colorizer, with its own files and guide |

## Licence note

PanoMask and the 360 Point Cloud Colorizer are released under the [MIT License](../../LICENSE).

The AI models are Mask2Former by Meta, trained on the Cityscapes dataset, and
are downloaded separately. Check their licence terms before commercial use.
