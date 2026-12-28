# Softwares

Free desktop tools for photogrammetry, drone mapping and 3D survey work.

## [Photogrammetry](photogrammetry)

| Software | What it does | Download |
| --- | --- | --- |
| [SplatSweep](photogrammetry/SplatSweep) | Windows editor for cleaning Gaussian splats, georeferencing them with ground control points, and exporting LAS point clouds, GeoTIFF orthoimages and meshes. | [SplatSweep 1.1.0](https://github.com/Jeandoumit/softwares/releases/tag/splatsweep-v1.1.0) |
| [SkyGrid Planner](photogrammetry/SkyGrid-Planner) | Windows planner for drone mapping flights (area grids, corridors, orbits) with terrain checks, exporting DJI KMZ, Litchi CSV and KML missions. | [SkyGrid Planner 1.0.0](https://github.com/Jeandoumit/softwares/releases/tag/skygrid-v1.0.0) |
| [PanoMask](photogrammetry/PanoMask) | Masks sky, people and vehicles in 360° photos for cleaner point clouds in Agisoft Metashape; includes the 360 Point Cloud Colorizer, which colours an existing scan from a 360° video. | [PanoMask 1.0.0](https://github.com/Jeandoumit/softwares/releases/tag/panomask-v1.0.0) (needs Python 3.12) |

Each folder has its own guide and source code. The Windows downloads are on the [Releases page](https://github.com/Jeandoumit/softwares/releases). For SplatSweep and SkyGrid Planner, unzip and run the `.exe`. They are not code-signed, so Windows may show "Windows protected your PC"; click **More info**, then **Run anyway**. PanoMask runs on Python: install 64-bit Python 3.12 first, then unzip and double-click `PanoMask.bat`, which installs the rest on first start.

These are new tools and have not yet been tested widely on Windows. Problems and suggestions are welcome in [Issues](https://github.com/Jeandoumit/softwares/issues).

## License

All software here (SplatSweep, SkyGrid Planner, PanoMask and the 360 Point Cloud Colorizer) is released under the [MIT License](LICENSE). The AI models that PanoMask downloads have their own terms.
