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
4. **Scene**: pick dates and a max cloud %, *Search scenes*, click one. An acquisition is
   everything one satellite captured over the area that day.
5. **Build**: about 30 s per 10 km tile. Built tiles turn green.
6. **Use**:
   - *Open 3D view*: the selected built tiles as one terrain. Has sliders for vertical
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
- Country borders: Natural Earth 1:50m.

Generated data lives in `backend/data/` (ignored by git).

## Per-tile outputs

| File | Use |
|---|---|
| `bands.tif` | 12 Sentinel-2 bands, uint16, scale/offset stored per band |
| `scl.tif` | Scene classification (clouds, water, snow…) |
| `rgb.tif` | True colour |
| `dem.tif` | Elevation, metres (EGM2008), 10 m grid |
| `heightmap16.png`, `heightmap.r16` | 16-bit heightmap (513×513 for 10 km), for Unity/Unreal/Godot |
| `texture.jpg` | Colour texture |
| `heightmap.f32` | 3D viewer heightmap: vertex-aligned, 1-sample border |

## 3D level of detail

Each tile is split into 4×4 chunks. Every frame, each chunk chooses a mesh resolution from
its distance to the camera: full detail nearby, half as many vertices per edge for each
doubling of distance. Skirts hide cracks where neighbouring chunks are at different levels.
Mipmapped textures do the same for imagery.
