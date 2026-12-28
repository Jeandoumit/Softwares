# SplatSweep

**A Windows desktop editor for cleaning Gaussian splats, georeferencing them with ground control points, and exporting point clouds, orthoimages and 3D meshes.**

SplatSweep opens the `.ply` and `.splat` files produced by Gaussian splatting tools (3DGS training, Postshot, Nerfstudio, Polycam and others), helps you remove floaters, haze and stray pieces, places the model in real-world coordinates from surveyed control points, and exports survey-friendly products: LAS point clouds, GeoTIFF orthoimages and coloured meshes. It runs offline, needs no account and installs nothing.

![Floaters and detached clusters selected by the clean-up filters](docs/images/floaters-selected.png)

## Contents

- [Download and install](#download-and-install)
- [Quick start](#quick-start)
- [Cleaning a splat](#cleaning-a-splat)
- [Georeferencing with ground control points](#georeferencing-with-ground-control-points)
- [Exports](#exports)
- [Navigation and keys](#navigation-and-keys)
- [Measure and scale](#measure-and-scale)
- [Sample data](#sample-data)
- [Limits and current status](#limits-and-current-status)
- [Build from source](#build-from-source)
- [License](#license)

## Download and install

1. Open the [SplatSweep 1.1.0 release](https://github.com/Jeandoumit/softwares/releases/tag/splatsweep-v1.1.0) and download `SplatSweep-1.1.0-win64.zip` (about 115 MB).
2. Unzip it anywhere, for example `C:\Programs\SplatSweep`.
3. Double-click `SplatSweep.exe`.

There is no installer, and nothing is written outside the folder except your settings.

**"Windows protected your PC"**: SplatSweep is not code-signed, so Windows SmartScreen shows this warning the first time. Click **More info**, then **Run anyway**. If your organisation blocks unsigned programs, build it from source instead (see below) or ask your IT team.

Requirements: Windows 10 or 11 (64-bit) and a graphics card with WebGL2 support (any card from the last ten years). 16 GB of memory is comfortable for several million splats.

## Quick start

1. **Open** a file (or drag it onto the window or onto `SplatSweep.exe`).
2. Set **Up direction** so the ground looks level. Most training tools need "−Y up".
3. Run a **clean-up filter**, check what turns yellow, press **Delete**.
4. **Save** (Ctrl+S). The cleaned copy is suggested as `<file>_clean.ply`; your original is never overwritten unless you choose to.

![The same scene after cleaning](docs/images/cleaned.png)

## Cleaning a splat

### Files it opens

- Gaussian splat `.ply` in the standard 3DGS layout, binary or ASCII
- Compressed `.ply` (the chunked, quantised layout used by several web viewers)
- `.splat` (32 bytes per splat)
- Plain point-cloud `.ply` with x, y, z and colours (points are shown as small round splats)

### Step by step

1. **Up direction.** Choose the axis that points up so the ground is level. The choice is remembered.
2. **Clean-up filters.** Each filter *selects*; nothing is removed until you press **Delete**. Moving a filter's slider after pressing its button updates the selection live.
   - **Floaters**: splats with few neighbours. Adjust the neighbourhood size and the minimum number of neighbours.
   - **Detached clusters**: pieces separated from the main model by a gap, such as sky blobs or distant junk.
   - **Faint splats**: low opacity.
   - **Oversized splats**: large blurry blobs and haze.
   - **Far away**: everything outside the main area.
3. **Select by hand.** Tools on the left: **Pick**, **Box** (rectangle), **Lasso** and **Brush** (`[` and `]` change its size). Hold Shift to add to the selection and Ctrl to remove, or use the New / Add / Remove buttons. Tick *only the front surface* so you don't select what is hidden behind.
4. **Volume.** Fit a box or a sphere, move it with the Volume tool or type its centre and size, then *Select inside*, *Select outside* or *Crop* (delete everything outside).
5. **Hide** sets splats aside without deleting them; **Show all** brings them back.
6. **Undo / Redo** (Ctrl+Z / Ctrl+Y) cover every change, including slider moves.
7. **Save** (Ctrl+S) or **Save as…** writes `.ply` or `.splat`. Every original property of the kept splats, including all spherical-harmonic colour terms, is copied byte for byte. Compressed input is saved as a standard uncompressed `.ply`.

## Georeferencing with ground control points

Splats from training tools have no real-world position, scale or north. SplatSweep fits them to your surveyed points.

![Five control points and one check point placed, with residuals](docs/images/georeferencing.png)

1. **Import…** a CSV or TXT list of your points: one per line, `name, X, Y, Z` (X east, Y north, Z height), separated by commas, semicolons, tabs or spaces. A header line is skipped. You can also type points with **Add point**.
2. Choose the **GCP** tool (G). The first point without a model position is highlighted in yellow. Zoom in on its target and click its centre; the next unplaced point is then highlighted. Click a row in the list to choose which point the next click places. Picking snaps to the nearest splat centre in front.
3. Type the **EPSG code** of your coordinate system, for example `32636` for WGS 84 / UTM zone 36N.
4. Press **Solve**. SplatSweep fits a similarity transform (position, rotation and one scale factor) by least squares from all ticked points. You need at least 3 points that are not in a straight line; 5 or more spread around the site is better.
5. Read the results. Each point shows its residual in the list and beside its marker, and the panel shows horizontal, height and 3D RMSE. **Untick** a point to leave it out of the solution: it is then reported as a **check point**, which is the honest test of accuracy. A point with a much larger residual than the others is usually a wrong click or a wrong coordinate. Solve again after any change.
6. **Save GCPs…** stores the points together with their model positions as CSV. Importing that file later restores everything. Points are also remembered for the same splat file on the same computer.

Once solved, the view uses real-world axes (north up in Top view, 1 unit = 1 m), and every export uses real coordinates:

| Output | Coordinates |
| --- | --- |
| Point cloud | Real X, Y, Z. LAS files also carry the EPSG code. |
| Orthoimage | North-up GeoTIFF with the EPSG code and a `.tfw` world file, or PNG/JPEG with a world file. |
| Mesh | Real coordinates. GLB uses glTF's Y-up axes (X east, Y height, Z south). |
| Saved splats | Real-world axes (X east, Y north, Z up) relative to a rounded origin near the site, so ordinary splat viewers keep full precision. The origin is written in the file header and in `<name>_origin.txt`. Untick *Save cleaned splats in real-world coordinates* to keep the model's own coordinates. |

**Turn off** returns to the model's own coordinates; choosing "Georeferenced (GCPs)" under Up direction turns it back on.

Accuracy depends on how well each target can be clicked in the splats. Zoom in close and watch the residuals.

## Exports

Exports use the visible splats, or only the selected ones, or only those inside the volume. When the model is georeferenced they use real coordinates; otherwise they use the scale from Measure and an optional X, Y, Z offset added after scaling.

- **Point cloud**: one point per splat centre with its colour, as LAS 1.2 (point format 2, RGB), PLY, or text XYZ RGB. Opens in CloudCompare, QGIS, Metashape and similar tools.
- **Orthoimage**: a straight-down orthographic render at the pixel size you choose (up to 150 megapixels), as GeoTIFF (optional EPSG code plus `.tfw`) or PNG/JPEG with a world file. Transparent where there are no splats unless you pick a background colour.
- **3D mesh**: the splats' opacity is accumulated on a 3D grid (detail = cells along the longest side, up to 640), the surface is traced where it becomes solid and smoothed, small loose pieces are dropped, and each vertex takes the colour of nearby splats. Formats: GLB, OBJ with vertex colours, PLY.

| Orthoimage export (georeferenced) | Mesh export |
| --- | --- |
| ![Orthoimage](docs/images/orthoimage-georeferenced.jpg) | ![Mesh](docs/images/exported-mesh.png) |

![Mesh export dialog](docs/images/mesh-export.png)

## Navigation and keys

- Left drag orbits (Move tool), right drag always orbits, middle drag or Ctrl+drag pans, the wheel zooms.
- Double-click a point to orbit around it.
- **Fly** mode: W A S D move, Q / E down and up, drag to look, Shift goes faster.
- F frames the selection, T looks straight down, Home resets the view, C shows splat centres.
- F1 lists every shortcut.

## Measure and scale

The **Measure** tool gives the distance, horizontal distance and height difference between two clicked points. Type the real length of a measured distance and press **Set scale**; that scale then applies to measurements and every export. Georeferencing replaces it with the scale from your control points.

## Sample data

The [`samples`](samples) folder has a small synthetic scene to try everything without your own data:

- `test-scene-with-floaters.ply`: a little building on a paved ground with floaters and stray clusters added.
- `test-scene-gcps.csv`: surveyed-style coordinates (UTM zone 36N, EPSG 32636) for the roof corners and a ground mark. Import it, place each point on the corner its name describes, and Solve.

## Limits and current status

SplatSweep 1.1 is new. Please read these before relying on it for production work.

- **Not yet tested widely on Windows.** It was built and tested with automated tests and a software-rendered display; it has not yet been run on many real Windows machines and graphics cards, or on a wide range of real-world splat files. Reports of problems are very welcome in [Issues](https://github.com/Jeandoumit/softwares/issues).
- **Display uses the base colour** of each splat. View-dependent colour (higher spherical harmonics) is kept in saved files but not shown.
- **The mesh export is an approximation** built from the splat cloud, not photogrammetric meshing. Thin surfaces such as walls come out as thin closed shells, and colour is per vertex (no texture image), so fine detail depends on the grid size.
- **Georeferenced saves do not rotate the view-dependent colour terms**, so in viewers that show them, reflections can look slightly off after a large rotation.
- **Memory**: about 300 bytes per splat plus the file itself. The graphics card limits the count to about 33 million splats.
- The program is **not code-signed** (see the SmartScreen note above).

## Build from source

Requires [Node.js](https://nodejs.org) 20 or later.

```
npm install
npm test               # file formats, cleaning filters, mesh builder, georeferencing
npm start              # run in development
npm run build:win      # writes dist/SplatSweep-win32-x64
```

Source layout:

| File | Role |
| --- | --- |
| `app/main.js` | Window, menus, file access |
| `app/preload.js` | Safe bridge between window and file system |
| `app/renderer/js/formats.js` | Readers and writers (PLY, compressed PLY, SPLAT, LAS, XYZ, GeoTIFF, GLB, OBJ) |
| `app/renderer/js/scene.js` | Selection, filters, undo |
| `app/renderer/js/renderer.js` | WebGL2 splat renderer with a sorting worker |
| `app/renderer/js/mesher.js` | Splats to mesh |
| `app/renderer/js/georef.js` | Control-point transform and residuals |
| `app/renderer/js/app.js` | Interface |
| `tools/make-sample.js` | Writes the synthetic test scene |

Built with [Electron](https://www.electronjs.org) 33; no other runtime libraries.

## License

Released under the [MIT License](../../LICENSE). The Windows download also bundles Electron and Chromium, whose licenses are included in the zip (`LICENSE` and `LICENSES.chromium.html`).
