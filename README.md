# Gaia

Pick an area on a world map, split it into a metric tile grid, build tiles from a chosen
Copernicus Sentinel-2 scene and the Copernicus DEM, view them as seamless 3D terrain, draw
elevation profiles, and download tiles for GIS (QGIS) or game engines.

## Run

Two terminals:

```powershell
# backend (Python 3.13 + uv)
cd backend
uv run uvicorn gaia.main:app --port 8000 --reload

# frontend (Node)
cd frontend
npm install
npm run dev
```

Open http://localhost:5173.

## Workflow

1. **Area**: click a country, or *Draw rectangle* and drag.
2. **Tile grid**: choose a tile size (km) and click *Make tile grid*. One UTM zone is used
   for the whole area (picked from its centre), so all tiles share one grid and stitch exactly.
3. **Select tiles**: click, Shift + drag to box-select, Alt + click to deselect.
4. **Imagery**: choose *High-res satellite* (no date, 3D view only: builds just the elevation,
   so downloads and exports have no imagery), or a Sentinel-2 scene: pick dates and a max cloud %, *Search scenes*, click one. An acquisition is
   everything one satellite captured over the area that day.
5. **Elevation**: choose a source and resolution in step 4 (see below), then **Build**.
   A progress bar shows the estimated time left. Imagery takes about 30 s per 10 km tile. Built
   tiles turn green.
6. **Use**:
   - *Open 3D view*: the selected built tiles as one terrain, with the chosen imagery. Has sliders for vertical
     exaggeration and detail, and toggles for "Colour by LOD" and wireframe.
   - *Download tile*: a zip with GeoTIFFs plus game-engine heightmaps.
   - *Export stitched for QGIS*: mosaics plus `gaia.qgs`. See the README inside for the
     QGIS 3D view.
7. **Elevation profile**: *Draw profile*, click points, double-click to finish. Hover the
   chart to see the position on the map.

## Data sources (no account needed)

- Sentinel-2 L2A from the [Earth Search STAC API](https://earth-search.aws.element84.com/v1)
  (Cloud-Optimized GeoTIFFs on AWS).
- Copernicus DEM GLO-30, from the `copernicus-dem-30m` AWS bucket. Each 1° cell is cached in
  `backend/data/dem_cache` after its first use.
- Kartverket's national elevation model (Norway, 1 m, DTM = bare ground, DOM = surface),
  from Geonorge's WCS (tiles) and the Høydedata API (profiles). Outside Norway it is
  filled from Copernicus. © Kartverket, CC BY 4.0.
- Country borders: Natural Earth 1:50m.
- Basemaps: Esri Light Gray Canvas (default) and World Imagery, or OpenStreetMap. Switch in the top-left of the map. Fine for personal use; attribution is shown on the map.
- Map elevation overlay and 3D map terrain: Tilezen/Mapzen terrain tiles (AWS Open Data, no key),
  toggled with **Elevation** and **3D** at the top-left of the map.
- High-res imagery in the 3D view: Esri World Imagery, streamed around the camera as you move
  (when *High-res satellite* is chosen in step 3 of the sidebar). Down to about 0.15-0.3 m per pixel where Esri has it, with
  any number of tiles open. View only: it is not saved to disk or included in downloads or QGIS
  exports (Esri's terms do not allow keeping copies). Photo dates vary.

## Elevation sources and resolution

| Source | Native | Selectable | Heights |
|---|---|---|---|
| Copernicus GLO-30 | 30 m, global | 10–100 m | m, EGM2008 |
| Kartverket DTM / DOM | 1 m, Norway | 1–100 m | m, NN2000 |

The chosen resolution sets each output separately, within limits:
- **`dem.tif` (GIS):** exactly the chosen resolution.
- **Game heightmap:** up to 8193² per tile.
- **Browser 3D mesh:** up to 2048 segments per tile edge.

Grids coarser than the source are averaged, not point-sampled. Rough cost for a 10 km tile
from Kartverket: 5 m takes about 10 s and 11 MB; 1 m takes about 3 min and 165 MB for the
DEM, plus 130 MB for the game heightmap.

Imagery and elevation are separate products, so switching elevation never re-downloads imagery:
`tiles/<tile>/<scene>/` and `tiles/<tile>/elev/<source>_<res>m/`.

Generated data lives in `backend/data/` (ignored by git).

## Per-tile outputs

| File | Use |
|---|---|
| `bands.tif` | 12 Sentinel-2 bands, uint16, scale/offset stored per band |
| `scl.tif` | Scene classification (clouds, water, snow…) |
| `rgb.tif` | True colour |
| `dem.tif` | Elevation in metres, at the chosen resolution |
| `heightmap16.png`, `heightmap.r16` | 16-bit heightmap, (2^k+1)² up to 8193², for Unity/Unreal/Godot |
| `texture.jpg` | Colour texture, enhanced from the reflectance bands (same curve for all tiles) |
| `normalmap.jpg` | Terrain normal map up to 4096² (R = east, G = north, B = up) |
| `heightmap.f32` | 3D viewer heightmap: vertex-aligned, 1-sample border |

## 3D level of detail

Each tile is split into 4×4 to 8×8 chunks (about 256 mesh segments each). Every frame, each chunk chooses a mesh resolution from
its distance to the camera: full detail nearby, half as many vertices per edge for each
doubling of distance. Skirts hide cracks where neighbouring chunks are at different levels.
Mipmapped textures do the same for imagery.

High-res imagery uses a clipmap (`hdImagery.ts`): one 2048 px window per map zoom level, all
following the camera, each covering half the ground of the one before at twice the sharpness.
GPU memory is fixed (about 17 MB per level, 7-8 levels for a few 10 km tiles).

## Terrain look

Sentinel-2 is 10 m per pixel, so the viewer adds detail in three ways:
- **Colour:** the texture is built from the reflectance bands with a brighter, more
  saturated curve than the standard true-colour image.
- **Relief shading:** a normal map baked from the elevation data (up to 2048² per tile in
  the viewer) lights every pixel, so relief stays sharp even where the mesh is coarse.
  Sun direction, sun height and shading strength are adjustable.
- **Close-up detail:** procedural noise within about 3 km of the camera, stronger on
  steep slopes. It looks better, but the detail is synthetic.
