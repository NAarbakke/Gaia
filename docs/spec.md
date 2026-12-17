# Gaia: specification

## Original prompts

### 1. Vision

> Hello. I want to build a website / web application that takes a map of the whole world, and
> then I can select a portion of the world, for example a country like Norway, and a web
> application divides it into tiles and overlays Copernicus satellite imagery and terrain
> profiles and tiles it up so that one can download, for example, a certain tile and render
> that in a OpenGL view on the same web application. Does that make sense? Do you kind of
> understand my vision here? Ask if you need further clarification. suggest a tech stack.

### 2. Clarifications

> 10 times 10 kilometer is a good starting point, but the user should also be able to choose.
> And the user should be able to pick a scene from a specific date, and all bands are fine. By
> terrain profiles, I mean literal elevation profiles. I want to open it in the GIS software,
> but I also want maybe to be able to use it in a game engine and for viewing. And the 3D view
> should be able to join neighboring tiles into one seamless view. And yes, it's just for me.
> OpenGL relevant here?

### 3. Build request

> ok go ahead. make sure i can open the stiched tiles in qgis and view it like a 3d scene kinda
> look. also, is there a technique where one only renders the part of the scene in closed
> proximity to camera in full quality and render in lower quality further away, to save
> compute/increase viewing smoothness? does that make sense?

> use git

### 4. Elevation sources

> use kartverket elevation data, make it possible to choose elevetion source. also, what do
> you mean by "draw elevation profile"?

> i want to be able to choose between all fidelity/resolution levels for my elevation data

### 5. Imagery detail

> im not super impressed with the detail of the satellite imagery

> do 1, 2, 3 and find Norge images. also, is there an api for vantor, if i have an account and subscription?

(1 = better colour processing, 2 = relief shading from the elevation data, 3 = procedural
close-up detail.)

## Requirements

| # | Requirement | Status |
|---|---|---|
| R1 | World map; select an area: a country, or a custom area | Done: click a country, or draw a rectangle |
| R2 | Divide the area into tiles; 10×10 km default, user-selectable size | Done: 0.5–100 km, metric UTM grid |
| R3 | Copernicus Sentinel-2 imagery; user picks a scene from a specific date | Done: STAC search, grouped by date + satellite |
| R4 | All spectral bands available | Done: 12 L2A bands + SCL + true colour |
| R5 | Terrain from the Copernicus DEM | Done: GLO-30 |
| R6 | Elevation profiles along a drawn line | Done: chart + stats, hover shows position on map |
| R7 | Download a tile for GIS use | Done: GeoTIFFs with CRS |
| R8 | Download a tile for game engines | Done: 16-bit PNG/RAW heightmap + texture (glTF still to do) |
| R9 | 3D view (WebGL, the browser's version of OpenGL) in the same web app | Done: Three.js |
| R10 | 3D view joins neighbouring tiles seamlessly | Done: shared vertex-aligned edges + skirts |
| R11 | Stitched tiles open in QGIS and can be viewed in 3D there | Done: mosaics + `gaia.qgs`; the 3D view is set up by hand (see export README). Not yet tested in QGIS |
| R12 | Level of detail: full quality near the camera, lower further away | Done: chunked LOD (4×4 chunks per tile) |
| R13 | Single user, runs locally | Done: no auth, no queue, local file cache |
| R14 | Version control with git | Done |
| R15 | Kartverket elevation data (Norway) | Done: DTM and DOM, 1 m native, WCS + point API; Copernicus fills outside Norway |
| R16 | Choose the elevation source | Done: picker in step 4; profiles use the same source |
| R18 | Better-looking imagery: colour, relief shading, close-up detail | Done: enhanced texture, normal-map lighting, procedural detail, viewer sliders |
| R19 | Higher-resolution imagery (Norge i bilder, Vantor) | Researched: Norge i bilder needs an access token; Vantor offers APIs with a subscription |
| R17 | Choose any resolution level for elevation | Done: Kartverket 1–100 m, Copernicus 10–100 m. GIS DEM at full chosen resolution; game heightmap up to 8193²; browser mesh up to 2048 segments per tile |
| R20 | High-res satellite imagery in the 3D view, full detail near the camera | Done: Esri World Imagery streamed as a clipmap, down to 0.15-0.3 m; view only |
| R21 | 3D view without choosing a dated scene | Done: "High-res satellite" in step 3 builds elevation only (scene key `none`) |

## Decisions

- **Stack.** Backend: Python + FastAPI, with rasterio/GDAL, pystac-client, shapely and pyproj.
  Frontend: Vite + TypeScript, with MapLibre GL, Three.js and uPlot.
- **Data access without an account.** Sentinel-2 L2A comes from the Earth Search STAC API.
  The Copernicus DEM comes from the public AWS bucket. The Copernicus Data Space Ecosystem
  could be added later.
- **Grid.** One UTM zone for each selection, picked from the area's centre, so all its tiles
  share one grid and stitch without resampling. Tile id: `<epsg>_<size_m>_<ix>_<iy>`.
- **Acquisition.** All granules from one satellite on one UTC day are mosaicked together.
- **Build on demand.** Tiles are built only when asked for and then cached. Nothing is
  precomputed for a whole country.
- **Imagery and elevation are separate products** (per scene, and per source + resolution),
  so either can change without rebuilding the other.
- **Elevation from one padded fetch per tile.** The DEM, 3D heightmap and game heightmap are
  all derived from the same fetch, which keeps tile edges identical between neighbours.
  Kartverket returns 0 both for sea and outside Norway; zeros outside Norway's border
  (Natural Earth, shrunk by about 2 km) are filled from Copernicus.
- **3D heightmap.** Samples sit exactly on mesh vertices, with a 1-sample border for normals,
  so neighbouring tiles have identical shared edges.

## Open items / ideas

- Vantor (formerly Maxar) imagery as an optional high-resolution source, if a
  subscription is available (Streaming API, OGC WMS/WMTS, API key)
- Norge i bilder orthophotos, if access through a Norge digitalt agreement or a token
  becomes available

- glTF mesh export per tile
- Cloud masking based on the scene classification band (SCL)
- Draw elevation profiles in the 3D view: click points on the terrain, show the line draped
  on it, and link it to the chart
- Move mesh building to a web worker so changing detail level never causes a stutter
