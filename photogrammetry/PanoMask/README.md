# PanoMask

> Already have a scan without colour and a 360° video of the same place? Use the
> [360 Point Cloud Colorizer](../360-Point-Cloud-Colorizer) instead. Its masks
> differ: PanoMask makes one mask per photo (black = ignore), so they cannot be
> used directly in the Colorizer.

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

## Licence note

PanoMask is released under the [MIT License](../../LICENSE).

The AI models are Mask2Former by Meta, trained on the Cityscapes dataset, and
are downloaded separately. Check their licence terms before commercial use.
