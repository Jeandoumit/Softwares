# SkyGrid Planner

**A Windows desktop app for planning drone mapping flights (area grids, corridors and orbits) and exporting them as waypoint missions for DJI and Litchi.**

Draw or import the area you want to map, pick your drone, set the height or ground resolution and the overlaps, and SkyGrid Planner lays out the flight lines, counts photos and batteries, checks the plan against the terrain and exports a mission file.

![Area mission with a terrain clearance check](docs/images/area-terrain-check.png)

## Download and install

1. Open the [SkyGrid Planner 1.0.0 release](https://github.com/Jeandoumit/softwares/releases/tag/skygrid-v1.0.0) and download `SkyGrid-Planner-1.0.0-win64.zip` (about 105 MB).
2. Unzip it anywhere, for example `C:\Programs\SkyGrid Planner`.
3. Double-click `SkyGrid Planner.exe`.

There is no installer and no account. Missions are kept on your computer.

**"Windows protected your PC"**: the program is not code-signed, so Windows SmartScreen shows this warning the first time. Click **More info**, then **Run anyway**.

An internet connection is needed for the background maps and for ground heights (terrain follow and terrain check).

## Quick start

1. **New mission ▾** and choose *Area* (draw the outline on the map), *Area quick box*, *Corridor* or *Orbit*. Or **Import** a KML/KMZ outline.
2. Choose your **drone** (or a custom camera) and set the **height** or the **GSD** (they are linked), the **front and side overlap** and the **speed**.
3. Read the **summary**: GSD, flight time, photos, waypoints, area, batteries and the return-to-home height to set.
4. Press **Check terrain clearance**, or tick **Follow terrain**, if the ground is not flat.
5. **Export** as DJI KMZ, Litchi CSV or KML, then check the mission on site before flying.

## Features

### Missions
- Missions list with new, duplicate, delete and rename; saved automatically.
- Mission types: **Area** (drawn or quick box), **Corridor** (along a line, always an even number of flight lines) and **Orbit** (radius, photos per circle, several circles at increasing height, camera aimed at the subject).
- **Import KML/KMZ** by the Import button or drag and drop: polygons become Area missions, lines become Corridors, points become Orbits.
- **Workspace files** (`.json`) save and reopen all missions at once.

### Map and editing
- Background maps: Esri satellite (with or without labels), Esri topographic and streets, OpenTopoMap, or your own XYZ tile address.
- Go to coordinates; drag corners, drag midpoints to add corners, right-click to remove one; Ctrl+Z undo; lock editing; draggable take-off point.

### Flight settings
- Drone presets: DJI Mini 4 Pro, Mini 3, Mini 2, Air 3, Mavic 3, Mavic 3 Enterprise, Mavic 3 Multispectral, Phantom 4 Pro, or a custom camera.
- Height and GSD linked; speed tied to the photo interval; front and side overlap; camera angle; automatic or manual line direction; line extension past the edges; finish action; signal-loss behaviour.
- Batteries are planned at 70% of the rated flight time.

![Corridor mission](docs/images/corridor.png)

### Terrain and safety
- **Follow terrain** keeps the height above the ground under the drone and adds waypoints where the ground changes more than a threshold you set.
- **Check terrain clearance** tests a fixed-height plan against the ground.
- Ground heights come from the free [Open-Meteo elevation service](https://open-meteo.com/en/docs/elevation-api) (Copernicus DEM, about 90 m grid). **Trees and buildings are not included.**
- Warnings under 20 m clearance; export is blocked (with an override) under 5 m; warnings for photo intervals under 2 s, heights over 120 m and very long missions.

## Export formats

- **DJI KMZ (WPML)**: `wpmz/template.kml` and `wpmz/waylines.wpml`, heights relative to the take-off point. Opens in **DJI Pilot 2** and **FlightHub 2**.
- **DJI Fly** (Mini 4 Pro, Air 3) has no import button. The usual workaround: save any waypoint flight in DJI Fly, then replace its file in `Android/data/dji.go.v5/files/waypoint/<ID>/<ID>.kmz` with the exported file renamed to the same name, and restart DJI Fly. This route is unofficial and DJI can change it.
- **Litchi CSV** for Litchi Mission Hub (up to 99 waypoints).
- **KML** with the outline and the flight path, for Google Earth or QGIS.

Photo modes: *Photo at each waypoint* (works with DJI Fly and Litchi) or *Interval shooting* (a photo every N metres along each line, for DJI Pilot 2).

## Limits and current status

- **Not yet tested widely on Windows.** It was built and tested with automated tests and on a Linux display; it has not yet been run on many real Windows machines, and imports into DJI Fly, DJI Pilot 2 and Litchi have not yet been checked on real controllers. Please report problems in [Issues](https://github.com/Jeandoumit/softwares/issues).
- The DJI drone code used for the Mini 4 Pro may need adjusting; it can be edited in the app under *DJI drone code (advanced)*.
- Terrain data is a 90 m grid without trees or buildings, so it does not replace a check of obstacles on site.
- **Always check every mission on site before flying, and follow your local airspace rules. You remain the pilot in command.**

## Build from source

Requires [Node.js](https://nodejs.org) 20 or later.

```
npm install
npm test             # flight planning and file formats
npm start            # run in development
npm run build:win    # writes "dist/SkyGrid Planner-win32-x64"
```

Source layout:

| File | Role |
| --- | --- |
| `app/main.js` | Window, menus, file dialogs, elevation requests |
| `app/preload.js` | Safe bridge between window and file system |
| `app/renderer/js/engine.js` | Flight planning (lines, photos, terrain follow, checks) |
| `app/renderer/js/formats.js` | KMZ, CSV and KML export; KML/KMZ import |
| `app/renderer/js/app.js` | Interface |

Built with [Electron](https://www.electronjs.org) 33, [Leaflet](https://leafletjs.com) 1.9 (BSD-2-Clause) and [JSZip](https://stuk.github.io/jszip/) 3 (MIT), which are included in `app/renderer/vendor` with their copyright notices.

## License

Released under the [MIT License](../../LICENSE). The Windows download also bundles Electron and Chromium, whose licenses are included in the zip (`LICENSE` and `LICENSES.chromium.html`).
