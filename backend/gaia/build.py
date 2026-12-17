"""Build tiles. Imagery (per scene) and elevation (per source + resolution) are separate
products, so switching elevation source never re-downloads imagery and vice versa.

    tiles/<tile>/<acq>/              bands.tif scl.tif rgb.tif texture.jpg imagery.json
    tiles/<tile>/elev/<source>_<r>m/ dem.tif heightmap.f32 heightmap16.png heightmap.r16
                                     normalmap.jpg normalmap_view.jpg elevation.json
"""
from __future__ import annotations

import json
import math
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

import numpy as np
import rasterio
import rasterio.errors
from PIL import Image
from rasterio.crs import CRS
from rasterio.enums import Resampling
from rasterio.transform import from_origin
from rasterio.vrt import WarpedVRT
from rasterio.warp import reproject

from . import elevation, progress, stac
from .config import GDAL_ENV, PIXEL, TILES_DIR
from .grid import Tile

DEM_NODATA = -32768.0
TEXTURE_MAX = 2048
MESH_MAX = 2048      # browser 3D mesh: max segments per tile edge
GAME_MAX_POW = 13    # game-engine heightmap: up to 2^13 + 1 = 8193 px per edge
NORMAL_MAX = 4096    # normal map for downloads (px per edge)
NORMAL_VIEW_MAX = 2048  # normal map loaded by the browser viewer
# Bump when an output format changes; older builds are then upgraded on the next Build.
IMAGERY_VERSION = 3  # 2: colour-enhanced texture from reflectance bands; 3: highlight roll-off for snow
ELEVATION_VERSION = 2  # 2: normal maps


# "Acquisition" key for tiles built without Sentinel-2 imagery (elevation only).
NO_IMAGERY = "none"


# ---------- paths ----------
def imagery_dir(tid: str, acq: str) -> Path:
    return TILES_DIR / tid / acq


def elev_key(source: str, res: float) -> str:
    return f"{source}_{res:g}m"


def elev_dir(tid: str, key: str) -> Path:
    return TILES_DIR / tid / "elev" / key


def _version(path: Path) -> int:
    try:
        return json.loads(path.read_text()).get("version", 1)
    except (OSError, ValueError):
        return 0


def imagery_built(tid: str, acq: str) -> bool:
    return acq == NO_IMAGERY or _version(imagery_dir(tid, acq) / "imagery.json") >= IMAGERY_VERSION


def elevation_built(tid: str, key: str) -> bool:
    return _version(elev_dir(tid, key) / "elevation.json") >= ELEVATION_VERSION


def is_built(tid: str, acq: str, key: str) -> bool:
    return imagery_built(tid, acq) and elevation_built(tid, key)


def built_tiles(acq: str, key: str) -> list[str]:
    return sorted(p.name for p in TILES_DIR.iterdir() if p.is_dir() and is_built(p.name, acq, key))


# ---------- shared ----------
def _write(path: Path, data: np.ndarray, crs, transform, nodata, descriptions=None, scales=None, offsets=None):
    count, h, w = data.shape
    profile = dict(driver="GTiff", width=w, height=h, count=count, dtype=data.dtype, crs=crs,
                   transform=transform, nodata=nodata, compress="deflate", BIGTIFF="IF_SAFER")
    if data.dtype != np.uint8:
        profile["predictor"] = 3 if data.dtype.kind == "f" else 2
    if min(h, w) >= 512:
        profile.update(tiled=True, blockxsize=256, blockysize=256)
    with rasterio.open(path, "w", **profile) as dst:
        dst.write(data)
        if descriptions:
            dst.descriptions = tuple(descriptions)
        if scales:
            dst.scales, dst.offsets = tuple(scales), tuple(offsets)
        factors = [f for f in (2, 4, 8, 16, 32) if min(h, w) // f >= 256]
        if factors:
            dst.build_overviews(factors, Resampling.average)
            dst.update_tags(ns="rio_overview", resampling="average")


# ---------- imagery ----------
def _warp_read(href, crs, transform, n, resampling, dtype) -> np.ndarray:
    with rasterio.Env(**GDAL_ENV), rasterio.open(href) as src, WarpedVRT(
        src, crs=crs, transform=transform, width=n, height=n,
        resampling=resampling, src_nodata=src.nodata, nodata=0, dtype=dtype,
    ) as vrt:
        return vrt.read()


def _mosaic(items, asset_key, crs, transform, n, resampling, dtype) -> np.ndarray | None:
    acc = None
    for it in items:
        asset = it.assets.get(asset_key)
        if asset is None:
            continue
        arr = _warp_read(asset.href, crs, transform, n, resampling, dtype)
        if acc is None:
            acc = arr
        else:
            fill = (acc == 0).all(0) & (arr != 0).any(0)
            acc[:, fill] = arr[:, fill]
        if not (acc == 0).all(0).any():
            break
    return acc


def build_imagery(tid: str, acq: str) -> dict:
    t = Tile.parse(tid)
    x0, y0, x1, y1 = t.bounds
    crs = CRS.from_epsg(t.epsg)
    n = int(round(t.size / PIXEL))
    tr = from_origin(x0, y1, PIXEL, PIXEL)

    items = stac.items_for_acquisition(acq, t.wgs84_bbox())
    if not items:
        raise RuntimeError("No Sentinel-2 data covers this tile on that date")

    jobs = {key: (key, Resampling.bilinear, "uint16") for _, key in stac.BAND_ASSETS}
    jobs["scl"] = ("scl", Resampling.nearest, "uint8")
    jobs["visual"] = ("visual", Resampling.bilinear, "uint8")
    with ThreadPoolExecutor(max_workers=6) as ex:
        futures = {k: ex.submit(_mosaic, items, a, crs, tr, n, r, d) for k, (a, r, d) in jobs.items()}
        for i, _ in enumerate(as_completed(futures.values()), 1):
            progress.report(0.85 * i / len(futures))
        res = {k: f.result() for k, f in futures.items()}
    if res["visual"] is None:
        raise RuntimeError("Scene has no true-colour asset for this tile")

    out = imagery_dir(tid, acq)
    out.mkdir(parents=True, exist_ok=True)

    # 12-band surface reflectance (digital numbers; scale/offset stored per band).
    bands, scales, offsets = [], [], []
    # Earth Search stores harmonised values (the -0.1 offset of processing baseline 04.00+ is
    # already applied) but still lists offset -0.1 per band; then the true offset is 0.
    applied = items[0].properties.get("earthsearch:boa_offset_applied", False)
    for name, key in stac.BAND_ASSETS:
        arr = res[key]
        bands.append(arr[0] if arr is not None else np.zeros((n, n), np.uint16))
        asset = items[0].assets.get(key)
        rb = ((asset.extra_fields.get("raster:bands") or [{}])[0]) if asset else {}
        scales.append(rb.get("scale", 0.0001))
        offsets.append(0.0 if applied else rb.get("offset", 0.0))
    _write(out / "bands.tif", np.stack(bands), crs, tr, 0,
           descriptions=[name for name, _ in stac.BAND_ASSETS], scales=scales, offsets=offsets)
    if res["scl"] is not None:
        _write(out / "scl.tif", res["scl"], crs, tr, 0, descriptions=["SCL"])
    rgb = res["visual"]
    _write(out / "rgb.tif", rgb, crs, tr, 0, descriptions=["Red", "Green", "Blue"])

    meta = {
        "version": IMAGERY_VERSION, "tile_id": tid, "acq": acq, "epsg": t.epsg,
        "bounds": [x0, y0, x1, y1], "size": t.size, "pixel": PIXEL,
        "items": [i.id for i in items], "datetime": items[0].datetime.isoformat(),
        "bands": [name for name, _ in stac.BAND_ASSETS],
    }
    make_texture(out)
    (out / "imagery.json").write_text(json.dumps(meta, indent=2))
    return meta


def make_texture(d: Path) -> None:
    """Colour texture from the B04/B03/B02 reflectance bands.

    The same fixed curve is used for every tile and scene, so neighbouring tiles match.
    It is brighter than Sentinel-2's standard true-colour product, which maps 0-0.3
    reflectance linearly (dark terrain, clipped snow), and keeps detail in snow and cloud.
    """
    with rasterio.open(d / "bands.tif") as src:
        idx = [src.descriptions.index(b) + 1 for b in ("B04", "B03", "B02")]
        dn = src.read(idx).astype(np.float32)
        scale = np.array([src.scales[i - 1] for i in idx], np.float32)[:, None, None]
        offset = np.array([src.offsets[i - 1] for i in idx], np.float32)[:, None, None]
    nodata = (dn == 0).all(0)
    refl = np.clip(dn * scale + offset, 0, None)
    refl = np.clip(refl - 0.01, 0, None)          # light haze removal
    # Extended Reinhard tone curve: dark and mid tones are lifted, bright surfaces (snow,
    # cloud, at 0.5-0.9 reflectance) roll off smoothly instead of clipping to flat white.
    x = refl / 0.25
    v = x * (1 + x / 16) / (1 + x)                # white point at reflectance 1.0
    v = np.clip(v, 0, 1) ** (1 / 1.5)
    lum = (0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2])[None]
    v = lum + (v - lum) * (1 + 0.25 * (1 - lum))  # more saturation in darker areas, less on snow
    rgb = (np.clip(v, 0, 1) * 255 + 0.5).astype(np.uint8)
    rgb[:, nodata] = 0
    img = Image.fromarray(np.moveaxis(rgb, 0, -1))
    if img.width > TEXTURE_MAX:
        img = img.resize((TEXTURE_MAX, TEXTURE_MAX), Image.Resampling.LANCZOS)
    img.save(d / "texture.jpg", quality=92)


def upgrade_imagery(tid: str, acq: str) -> bool:
    """Bring an older imagery build up to date from its local files. False if not possible."""
    d = imagery_dir(tid, acq)
    if not (d / "bands.tif").exists() or not (d / "rgb.tif").exists():
        return False
    old = d / "imagery.json" if (d / "imagery.json").exists() else d / "meta.json"
    if not old.exists():
        return False
    meta = json.loads(old.read_text())
    # Builds before IMAGERY_VERSION 2 stored Earth Search's misleading -0.1 offsets (see build_imagery).
    with rasterio.open(d / "bands.tif", "r+") as dst:
        dst.offsets = tuple(0.0 for _ in range(dst.count))
    make_texture(d)
    keep = ("tile_id", "acq", "epsg", "bounds", "size", "pixel", "items", "datetime", "bands")
    meta = {"version": IMAGERY_VERSION, **{k: meta[k] for k in keep if k in meta}}
    (d / "imagery.json").write_text(json.dumps(meta, indent=2))
    return True


# ---------- elevation ----------
def _pow2_at_least(v: float) -> int:
    return 2 ** max(0, math.ceil(math.log2(max(v, 1))))


def _resample(src, src_tr, crs, dst_tr, size, resampling=Resampling.bilinear) -> np.ndarray:
    dst = np.zeros((size, size), np.float32)
    reproject(src, dst, src_transform=src_tr, src_crs=crs, dst_transform=dst_tr, dst_crs=crs,
              resampling=resampling)
    return dst


def _normal_map(h: np.ndarray, spacing: float) -> np.ndarray:
    """RGB normal map from heights with a 1-pixel border. R = east, G = north, B = up
    (the OpenGL convention for a north-up terrain texture)."""
    dzdx = (h[1:-1, 2:] - h[1:-1, :-2]) / (2 * spacing)
    dzdn = (h[:-2, 1:-1] - h[2:, 1:-1]) / (2 * spacing)  # row 0 is north
    n = np.stack([-dzdx, -dzdn, np.ones_like(dzdx)])
    n /= np.linalg.norm(n, axis=0, keepdims=True)
    return np.moveaxis(((n * 0.5 + 0.5) * 255 + 0.5).astype(np.uint8), 0, -1)


def _write_normal_maps(out: Path, src, src_tr, crs, x0: float, y1: float, size: float, n: int) -> int:
    """Normal maps (download: up to NORMAL_MAX px; viewer: up to NORMAL_VIEW_MAX px) from a
    height grid that extends beyond the tile. Returns the download size in px."""
    m = min(n, NORMAL_MAX)
    pnm = size / m
    nh = _resample(src, src_tr, crs, from_origin(x0 - pnm, y1 + pnm, pnm, pnm), m + 2,
                   Resampling.average if pnm > src_tr.a * 1.01 else Resampling.bilinear)
    img = Image.fromarray(_normal_map(nh, pnm))
    img.save(out / "normalmap.jpg", quality=92)
    if m > NORMAL_VIEW_MAX:
        img = img.resize((NORMAL_VIEW_MAX, NORMAL_VIEW_MAX), Image.Resampling.LANCZOS)
    img.save(out / "normalmap_view.jpg", quality=92)
    return m


def upgrade_elevation(tid: str, key: str) -> bool:
    """Add normal maps to an older elevation build from its local dem.tif (no download).
    The tile edge is extended by copying edge pixels, so shading right at tile seams is
    marginally less exact than in a fresh build."""
    d = elev_dir(tid, key)
    if not (d / "dem.tif").exists() or not (d / "elevation.json").exists():
        return False
    meta = json.loads((d / "elevation.json").read_text())
    try:
        with rasterio.open(d / "dem.tif") as ds:
            dem, tr, crs, n = ds.read(1), ds.transform, ds.crs, ds.width
    except rasterio.errors.RasterioIOError:
        return False  # damaged file (e.g. written while the disk was full): rebuild instead
    t = Tile.parse(tid)
    x0, _, _, y1 = t.bounds
    pix = tr.a
    pad = math.ceil((t.size / min(n, NORMAL_MAX)) / pix) + 2
    src = np.pad(dem, pad, mode="edge")
    src_tr = from_origin(tr.c - pad * pix, tr.f + pad * pix, pix, pix)
    meta["normal_size"] = _write_normal_maps(d, src, src_tr, crs, x0, y1, t.size, n)
    meta["version"] = ELEVATION_VERSION
    (d / "elevation.json").write_text(json.dumps(meta, indent=2))
    return True


def build_elevation(tid: str, source: str, res: float) -> dict:
    elevation.check(source, res)
    info = elevation.SOURCES[source]
    t = Tile.parse(tid)
    x0, y0, x1, y1 = t.bounds
    crs = CRS.from_epsg(t.epsg)

    # GIS grid: n x n pixels of (very nearly) the requested size, aligned across tiles.
    n = max(1, round(t.size / res))
    pix = t.size / n
    # Browser mesh and game heightmap sizes follow the chosen resolution, within limits.
    segs = int(min(MESH_MAX, max(64, _pow2_at_least(n))))
    step = t.size / segs
    game = 2 ** min(GAME_MAX_POW, max(6, math.ceil(math.log2(n))))
    gstep = t.size / game
    m = min(n, NORMAL_MAX)
    pnm = t.size / m

    # One fetch with a margin around the tile; every output is derived from it locally, so
    # neighbouring tiles compute identical values along their shared edges.
    pad = math.ceil(max(step, pnm) / pix) + 2
    G = n + 2 * pad
    # Coarse grids from a fine source are averaged from a finer fetch instead of point-sampled.
    f = max(1, math.ceil(pix / max(info["native"], 5))) if pix > info["native"] else 1
    with progress.span(0, 0.6):
        src = elevation.read_grid(source, crs, from_origin(x0 - pad * pix, y1 + pad * pix, pix / f, pix / f), G * f, G * f)
    if f > 1:
        src = src.reshape(G, f, G, f).mean(axis=(1, 3))
    src_tr = from_origin(x0 - pad * pix, y1 + pad * pix, pix, pix)

    out = elev_dir(tid, elev_key(source, res))
    out.mkdir(parents=True, exist_ok=True)

    dem = src[pad:pad + n, pad:pad + n]
    _write(out / "dem.tif", dem[None], crs, from_origin(x0, y1, pix, pix), DEM_NODATA,
           descriptions=[f"Elevation (m, {info['datum']})"])
    progress.report(0.7)

    # 3D mesh heightmap: samples on mesh vertices plus a 1-sample border for normals.
    hm = _resample(src, src_tr, crs, from_origin(x0 - 1.5 * step, y1 + 1.5 * step, step, step), segs + 3)
    hm.astype("<f4").tofile(out / "heightmap.f32")
    inner = hm[1:-1, 1:-1]

    # Game-engine heightmap: (2^k + 1)^2 vertices covering the tile exactly.
    gh = _resample(src, src_tr, crs, from_origin(x0 - gstep / 2, y1 + gstep / 2, gstep, gstep), game + 1)
    gmin, gmax = float(gh.min()), float(gh.max())
    norm = np.round((gh - gmin) / max(gmax - gmin, 1e-6) * 65535).astype(np.uint16)
    progress.report(0.8)
    Image.fromarray(norm).save(out / "heightmap16.png")
    norm.astype("<u2").tofile(out / "heightmap.r16")
    progress.report(0.9)

    _write_normal_maps(out, src, src_tr, crs, x0, y1, t.size, n)

    meta = {
        "version": ELEVATION_VERSION, "normal_size": min(n, NORMAL_MAX),
        "tile_id": tid, "source": source, "label": info["label"], "datum": info["datum"],
        "res": res, "pixel": pix, "epsg": t.epsg, "bounds": [x0, y0, x1, y1], "size": t.size,
        "segments": segs, "step": step, "hmin": float(inner.min()), "hmax": float(inner.max()),
        "game_size": game + 1, "game_min": gmin, "game_max": gmax,
    }
    (out / "elevation.json").write_text(json.dumps(meta, indent=2))
    return meta


def build_tile(tid: str, acq: str, source: str, res: float) -> None:
    key = elev_key(source, res)
    size = Tile.parse(tid).size
    # Rough seconds for each part, only used to weight the progress bar.
    pixels = (size / max(res, elevation.SOURCES[source]["native"])) ** 2
    secs_img = 0 if imagery_built(tid, acq) else 5 + 25 * (size / 10_000) ** 2
    secs_elev = 0 if elevation_built(tid, key) else 3 + 1.2e-6 * pixels
    split = secs_img / ((secs_img + secs_elev) or 1)
    with progress.span(0, split):
        if not imagery_built(tid, acq) and not upgrade_imagery(tid, acq):
            build_imagery(tid, acq)
    with progress.span(split, 1):
        if not elevation_built(tid, key) and not upgrade_elevation(tid, key):
            build_elevation(tid, source, res)
