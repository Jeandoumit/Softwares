# Softwares

Free desktop tools for photogrammetry, drone mapping and 3D survey work.

## [Photogrammetry](photogrammetry)

| Software | What it does | Download |
| --- | --- | --- |
| [SplatSweep](photogrammetry/SplatSweep) | Windows editor for cleaning Gaussian splats, georeferencing them with ground control points, and exporting LAS point clouds, GeoTIFF orthoimages and meshes. | [SplatSweep 1.1.0](https://github.com/Jeandoumit/softwares/releases/tag/splatsweep-v1.1.0) |
| [SkyGrid Planner](photogrammetry/SkyGrid-Planner) | Windows planner for drone mapping flights (area grids, corridors, orbits) with terrain checks, exporting DJI KMZ, Litchi CSV and KML missions. | [SkyGrid Planner 1.0.0](https://github.com/Jeandoumit/softwares/releases/tag/skygrid-v1.0.0) |
| [PanoMask](photogrammetry/PanoMask) | Masks sky, people and vehicles in 360° photos for cleaner point clouds in Agisoft Metashape; includes the 360 Point Cloud Colorizer, which colours an existing scan from a 360° video. | Python, start with `PanoMask.bat` (see its guide) |

Each folder has its own guide and source code. The SplatSweep and SkyGrid Planner Windows programs are on the [Releases page](https://github.com/Jeandoumit/softwares/releases): download the zip, unzip it and run the `.exe`. They are not code-signed, so Windows may show "Windows protected your PC"; click **More info**, then **Run anyway**.

These are new tools and have not yet been tested widely on Windows. Problems and suggestions are welcome in [Issues](https://github.com/Jeandoumit/softwares/issues).

## License

SplatSweep and SkyGrid Planner are released under the [MIT License](LICENSE). PanoMask and the 360 Point Cloud Colorizer have no license chosen yet; the AI models PanoMask downloads have their own terms.
