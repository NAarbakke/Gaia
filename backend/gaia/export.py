"""Download bundles: a single tile, or several tiles stitched into one QGIS-ready set."""
from __future__ import annotations

import hashlib
import shutil
import json
import zipfile
from pathlib import Path
from xml.sax.saxutils import escape

import rasterio
from pyproj import CRS as PyCRS
from rasterio.crs import CRS
from rasterio.enums import Resampling
from rasterio.transform import from_origin
from rasterio.windows import Window

from .build import NO_IMAGERY, elev_dir, imagery_dir, is_built
from .config import EXPORTS, GDAL_ENV
from .grid import Tile

TILE_README = """Gaia tile {tid} - acquisition {acq} - elevation {elabel} at {pix:.3g} m
CRS: EPSG:{epsg} (UTM). Imagery 10 m pixels. Bounds (m): {bounds}

GIS (QGIS, ArcGIS ...)
  bands.tif     Sentinel-2 L2A, 12 bands (B01..B12, no B10), uint16 digital numbers.
                Reflectance = DN * scale + offset (stored per band in the file).
  scl.tif       Sentinel-2 scene classification (clouds, water, snow ...).
  rgb.tif       True colour (8-bit).
  dem.tif       Elevation in metres ({datum}), {pix:.3g} m pixels. Source: {elabel}.

Game engines
  heightmap16.png / heightmap.r16   {hs}x{hs} 16-bit heightmap (raw = little-endian).
                0 = {hmin:.1f} m, 65535 = {hmax:.1f} m. Terrain size {size} m x {size} m.
                Unity: import heightmap.r16 (Windows byte order), size {size} x {height_range:.1f} x {size}.
  texture.jpg   Matching colour texture (north up, colour-enhanced).
  normalmap.jpg Terrain normal map (R = east, G = north, B = up; OpenGL convention).
  imagery.json, elevation.json   Metadata as JSON.

{credits}
"""

QGIS_README = """Gaia stitched export - acquisition {acq}, {n} tiles, EPSG:{epsg}
Elevation: {elabel}, {pix:.3g} m pixels, heights in metres ({datum}).

Open gaia.qgs in QGIS (3.28 or newer). It loads:
  Imagery (true colour)      rgb.tif
  Elevation (DEM)            dem.tif
  Hillshade                  dem.tif   (styled as a hillshade)
  Sentinel-2 bands           bands.tif (12 bands, hidden by default)
  Scene classification       scl.tif   (hidden by default)

3D view in QGIS
  1. View > 3D Map Views > New 3D Map View.
  2. In the 3D window click the wrench icon (Configure).
  3. Terrain: Type = "DEM (Raster Layer)", Elevation = "Elevation (DEM)".
     Vertical scale 1.0 is true scale; 1.5-2 makes relief easier to read.
     Raise "Tile resolution" (e.g. 64 -> 128) for sharper terrain.
  4. OK. The visible 2D layers (Imagery) are draped on the terrain.
     Navigate: drag to pan, right-drag or Ctrl+drag to tilt/rotate, wheel to zoom.

Elevation profiles in QGIS: View > Elevation Profile, then draw a line; the DEM
layer is already marked as an elevation source.

If gaia.qgs ever fails to load, drag the .tif files into QGIS directly; they
carry their own coordinate system.

{credits}
"""


IMAGERY_FILES = ("bands.tif", "scl.tif", "rgb.tif", "texture.jpg", "imagery.json")
ELEVATION_FILES = ("dem.tif", "heightmap16.png", "heightmap.r16", "normalmap.jpg", "elevation.json")


def _credits(source: str, acq: str) -> str:
    imagery = "" if acq == NO_IMAGERY else "Contains modified Copernicus Sentinel data (ESA / Copernicus programme).\n"
    if source.startswith("kartverket"):
        return imagery + "Elevation: (c) Kartverket, CC BY 4.0."
    return imagery + "Contains modified Copernicus DEM data (ESA / Copernicus programme)."


def _readme(template: str, acq: str, **fields) -> str:
    """Fill in a README; for elevation-only exports, leave out the lines about imagery files."""
    text = template.format(acq=acq, **fields)
    if acq != NO_IMAGERY:
        return text
    out, skipping = [], False
    for line in text.splitlines():
        # An entry is a line naming an imagery file plus the deeper-indented lines that continue it.
        if any(f in line for f in ("bands.tif", "scl.tif", "rgb.tif", "texture.jpg")):
            skipping = True
            continue
        if skipping and line.startswith(" " * 10):
            continue
        skipping = False
        out.append(line)
    text = "\n".join(out) + "\n"
    return (text.replace("acquisition none", "elevation only (no imagery)")
            .replace("Imagery 10 m pixels. ", "").replace("imagery.json, elevation.json ", "elevation.json ")
            .replace("The visible 2D layers (Imagery) are", "The visible 2D layers (Hillshade) are"))


def export_tile(tid: str, acq: str, key: str) -> Path:
    em = json.loads((elev_dir(tid, key) / "elevation.json").read_text())
    zpath = EXPORTS / f"gaia_{tid}_{acq}_{key}.zip"
    with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED) as z:
        # Name the files: tiles built before imagery and elevation were split also hold an old DEM.
        for name in IMAGERY_FILES:
            f = imagery_dir(tid, acq) / name
            if f.exists():
                z.write(f, name)
        for name in ELEVATION_FILES:
            z.write(elev_dir(tid, key) / name, name)
        z.writestr("README.txt", _readme(
            TILE_README, acq, tid=tid, epsg=em["epsg"], bounds=em["bounds"], hs=em["game_size"],
            hmin=em["game_min"], hmax=em["game_max"], size=em["size"], height_range=em["game_max"] - em["game_min"],
            elabel=em["label"], pix=em["pixel"], datum=em["datum"], credits=_credits(em["source"], acq)))
    return zpath


def _stitch(name: str, tiles: list[Tile], folder, outdir: Path, X0: float, Y1: float, X1: float, Y0: float) -> Path | None:
    first = folder(tiles[0].id) / name
    if not first.exists():
        return None
    with rasterio.open(first) as src:
        profile = src.profile.copy()
        desc, scales, offsets = src.descriptions, src.scales, src.offsets
        pix = src.transform.a
    W, H = round((X1 - X0) / pix), round((Y1 - Y0) / pix)
    profile.update(width=W, height=H, transform=from_origin(X0, Y1, pix, pix),
                   tiled=True, blockxsize=512, blockysize=512, BIGTIFF="IF_SAFER")
    out = outdir / name
    with rasterio.Env(**GDAL_ENV), rasterio.open(out, "w", **profile) as dst:
        dst.descriptions, dst.scales, dst.offsets = desc, scales, offsets
        # Row by row so partially-written compressed blocks stay in GDAL's cache.
        for t in sorted(tiles, key=lambda t: (-t.iy, t.ix)):
            x0, _, _, y1 = t.bounds
            with rasterio.open(folder(t.id) / name) as src:
                dst.write(src.read(), window=Window(round((x0 - X0) / pix), round((Y1 - y1) / pix), src.width, src.height))
        factors = [f for f in (2, 4, 8, 16, 32, 64) if min(W, H) // f >= 256]
        if factors:
            dst.build_overviews(factors, Resampling.nearest if name == "scl.tif" else Resampling.average)
    return out


def _srs(crs: CRS) -> str:
    return (f"<spatialrefsys><wkt>{escape(crs.to_wkt())}</wkt><proj4>{escape(crs.to_proj4())}</proj4>"
            f"<authid>EPSG:{crs.to_epsg()}</authid><description>{escape(PyCRS.from_epsg(crs.to_epsg()).name)}</description></spatialrefsys>")


def _contrast(tag: str, lo: float, hi: float, algo: str = "StretchToMinimumMaximum") -> str:
    return f"<{tag}><minValue>{lo}</minValue><maxValue>{hi}</maxValue><algorithm>{algo}</algorithm></{tag}>"


def _layer(lid, name, src, srs, extent, renderer, extra="") -> str:
    xmin, ymin, xmax, ymax = extent
    return f"""
    <maplayer type="raster" autoRefreshMode="Disabled" styleCategories="AllStyleCategories" hasScaleBasedVisibilityFlag="0" maxScale="0" minScale="1e+08">
      <extent><xmin>{xmin}</xmin><ymin>{ymin}</ymin><xmax>{xmax}</xmax><ymax>{ymax}</ymax></extent>
      <id>{lid}</id>
      <datasource>./{src}</datasource>
      <layername>{escape(name)}</layername>
      <srs>{srs}</srs>
      <provider>gdal</provider>
      {extra}
      <pipe>
        {renderer}
        <brightnesscontrast brightness="0" contrast="0" gamma="1"/>
        <huesaturation saturation="0" grayscaleMode="0" colorizeOn="0" colorizeStrength="100" colorizeRed="255" colorizeGreen="128" colorizeBlue="128" invertColors="0"/>
        <rasterresampler maxOversampling="2" zoomedInResampler="bilinear" zoomedOutResampler="bilinear"/>
      </pipe>
      <blendMode>0</blendMode>
    </maplayer>"""


def _qgis_project(outdir: Path, epsg: int, extent, hmin: float, hmax: float, has: dict) -> None:
    crs = CRS.from_epsg(epsg)
    srs = _srs(crs)
    layers = []  # (id, name, file, visible, renderer, extra)
    if has.get("rgb"):
        layers.append(("imagery", "Imagery (true colour)", "rgb.tif", True,
                       '<rasterrenderer type="multibandcolor" redBand="1" greenBand="2" blueBand="3" opacity="1" alphaBand="-1" nodataColor="">'
                       "<rasterTransparency/>" + _contrast("redContrastEnhancement", 0, 255, "NoEnhancement")
                       + _contrast("greenContrastEnhancement", 0, 255, "NoEnhancement")
                       + _contrast("blueContrastEnhancement", 0, 255, "NoEnhancement") + "</rasterrenderer>", ""))
    # Without imagery the hillshade is the visible layer, so the project does not open empty.
    layers.append(("hillshade", "Hillshade", "dem.tif", not has.get("rgb"),
                   '<rasterrenderer type="hillshade" band="1" opacity="0.5" alphaBand="-1" angle="45" azimuth="315" zFactor="1" multidirection="1" nodataColor=""><rasterTransparency/></rasterrenderer>', ""))
    layers.append(("dem", "Elevation (DEM)", "dem.tif", False,
                   '<rasterrenderer type="singlebandgray" grayBand="1" gradient="BlackToWhite" opacity="1" alphaBand="-1" nodataColor=""><rasterTransparency/>'
                   + _contrast("contrastEnhancement", hmin, hmax) + "</rasterrenderer>",
                   '<elevation enabled="1" band="1" zscale="1" zoffset="0" symbology="Line"/>'))
    if has.get("bands"):
        layers.append(("bands", "Sentinel-2 bands (B01-B12)", "bands.tif", False,
                       '<rasterrenderer type="multibandcolor" redBand="8" greenBand="4" blueBand="3" opacity="1" alphaBand="-1" nodataColor=""><rasterTransparency/>'
                       + _contrast("redContrastEnhancement", 0, 5000) + _contrast("greenContrastEnhancement", 0, 2500)
                       + _contrast("blueContrastEnhancement", 0, 2500) + "</rasterrenderer>", ""))
    if has.get("scl"):
        layers.append(("scl", "Scene classification (SCL)", "scl.tif", False,
                       '<rasterrenderer type="singlebandgray" grayBand="1" gradient="BlackToWhite" opacity="1" alphaBand="-1" nodataColor=""><rasterTransparency/>'
                       + _contrast("contrastEnhancement", 0, 11) + "</rasterrenderer>", ""))

    xmin, ymin, xmax, ymax = extent
    tree = "\n".join(
        f'    <layer-tree-layer id="{lid}" name="{escape(name)}" source="./{src}" providerKey="gdal" checked="{"Qt::Checked" if vis else "Qt::Unchecked"}" expanded="0"><customproperties/></layer-tree-layer>'
        for lid, name, src, vis, _, _ in layers)
    maplayers = "".join(_layer(lid, name, src, srs, extent, rend, extra) for lid, name, src, _, rend, extra in layers)
    order = "".join(f'<item>{lid}</item>' for lid, *_ in layers)
    xml = f"""<!DOCTYPE qgis PUBLIC 'http://mrcc.com/qgis.dtd' 'SYSTEM'>
<qgis projectname="Gaia" version="3.34.0-Prizren">
  <homePath path=""/>
  <title>Gaia</title>
  <projectCrs>{srs}</projectCrs>
  <layer-tree-group>
    <customproperties/>
{tree}
    <custom-order enabled="0">{order}</custom-order>
  </layer-tree-group>
  <mapcanvas name="theMapCanvas" annotationsVisible="1">
    <units>meters</units>
    <extent><xmin>{xmin}</xmin><ymin>{ymin}</ymin><xmax>{xmax}</xmax><ymax>{ymax}</ymax></extent>
    <rotation>0</rotation>
    <destinationsrs>{srs}</destinationsrs>
  </mapcanvas>
  <projectlayers>{maplayers}
  </projectlayers>
  <properties>
    <Paths><Absolute type="bool">false</Absolute></Paths>
  </properties>
</qgis>
"""
    (outdir / "gaia.qgs").write_text(xml, encoding="utf-8")


def export_stitched(acq: str, key: str, tile_ids: list[str]) -> Path:
    tiles = [Tile.parse(t) for t in sorted(set(tile_ids)) if is_built(t, acq, key)]
    if not tiles:
        raise ValueError("None of the selected tiles are built for this acquisition")
    if len({(t.epsg, t.size) for t in tiles}) > 1:
        raise ValueError("Tiles come from different grids (zone or tile size); export them separately")

    bounds = [t.bounds for t in tiles]
    X0, Y0 = min(b[0] for b in bounds), min(b[1] for b in bounds)
    X1, Y1 = max(b[2] for b in bounds), max(b[3] for b in bounds)

    digest = hashlib.sha1(",".join(t.id for t in tiles).encode()).hexdigest()[:8]
    name = f"gaia_{acq}_{key}_{len(tiles)}tiles_{digest}"
    outdir = EXPORTS / name
    zpath = EXPORTS / f"{name}.zip"
    if zpath.exists():
        return zpath
    outdir.mkdir(exist_ok=True)

    has = {}
    for f in ("rgb.tif", "bands.tif", "scl.tif"):
        has[f[:-4]] = _stitch(f, tiles, lambda tid: imagery_dir(tid, acq), outdir, X0, Y1, X1, Y0) is not None
    has["dem"] = _stitch("dem.tif", tiles, lambda tid: elev_dir(tid, key), outdir, X0, Y1, X1, Y0) is not None

    metas = [json.loads((elev_dir(t.id, key) / "elevation.json").read_text()) for t in tiles]
    hmin, hmax = min(m["hmin"] for m in metas), max(m["hmax"] for m in metas)
    em = metas[0]
    _qgis_project(outdir, tiles[0].epsg, (X0, Y0, X1, Y1), hmin, hmax, has)
    (outdir / "README.txt").write_text(_readme(
        QGIS_README, acq, n=len(tiles), epsg=tiles[0].epsg, elabel=em["label"], pix=em["pixel"],
        datum=em["datum"], credits=_credits(em["source"], acq)))
    (outdir / "tiles.json").write_text(json.dumps({"acq": acq, "elevation": key, "tiles": [t.id for t in tiles]}, indent=2))

    with zipfile.ZipFile(zpath, "w", zipfile.ZIP_DEFLATED) as z:
        for f in sorted(outdir.iterdir()):
            z.write(f, f"{name}/{f.name}")
    shutil.rmtree(outdir)  # the zip is the deliverable; don't keep a second copy
    return zpath
