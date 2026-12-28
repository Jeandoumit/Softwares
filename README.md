# Softwares

Free desktop tools for photogrammetry, drone mapping and 3D survey work.

## [Photogrammetry](photogrammetry)

| Software | What it does | Download |
| --- | --- | --- |
| [SplatSweep](photogrammetry/SplatSweep) | Windows editor for cleaning Gaussian splats, georeferencing them with ground control points, and exporting LAS point clouds, GeoTIFF orthoimages and meshes. | [SplatSweep 1.1.0](https://github.com/Jeandoumit/softwares/releases/tag/splatsweep-v1.1.0) |
| [SkyGrid Planner](photogrammetry/SkyGrid-Planner) | Windows planner for drone mapping flights (area grids, corridors, orbits) with terrain checks, exporting DJI KMZ, Litchi CSV and KML missions. | [SkyGrid Planner 1.0.0](https://github.com/Jeandoumit/softwares/releases/tag/skygrid-v1.0.0) |
| [PanoMask](photogrammetry/PanoMask) | Masks sky, people and vehicles in 360° photos for cleaner point clouds in Agisoft Metashape. | [PanoMask 1.0.0](https://github.com/Jeandoumit/softwares/releases/tag/panomask-v1.0.0) (needs Python 3.12) |
| [360 Point Cloud Colorizer](photogrammetry/360-Point-Cloud-Colorizer) | Colours an existing point cloud (LiDAR, laser or SLAM scan) from a 360° video, with no GPS or calibration needed. | [Colorizer 1.0.0](https://github.com/Jeandoumit/softwares/releases/tag/cloud-colorizer-v1.0.0) (needs Python 3.10 – 3.13) |

Each folder has its own guide and source code. The Windows downloads are on the [Releases page](https://github.com/Jeandoumit/softwares/releases). For SplatSweep and SkyGrid Planner, unzip and run the `.exe`. They are not code-signed, so Windows may show "Windows protected your PC"; click **More info**, then **Run anyway**. PanoMask and the Colorizer run on Python: install 64-bit Python first, then unzip and double-click `PanoMask.bat` or `run_gui.bat`, which installs the rest on first start.

These are new tools and have not yet been tested widely on Windows. Problems and suggestions are welcome in [Issues](https://github.com/Jeandoumit/softwares/issues).

## License

All software here (SplatSweep, SkyGrid Planner, PanoMask and the 360 Point Cloud Colorizer) is released under the [MIT License](LICENSE). The AI models that PanoMask downloads have their own terms.
