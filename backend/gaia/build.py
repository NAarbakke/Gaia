"""Build tiles. Imagery (per scene) and elevation (per source + resolution) are separate
products, so switching elevation source never re-downloads imagery and vice versa.

    tiles/<tile>/<acq>/              bands.tif scl.tif rgb.tif texture.jpg imagery.json
    tiles/<tile>/elev/<source>_<r>m/ dem.tif heightmap.f32 heightmap16.png heightmap.r16 elevation.json
"""
from __future__ import annotations

import json
import math
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import rasterio
from PIL import Image
from rasterio.crs import CRS
from rasterio.enums import Resampling
from rasterio.transform import from_origin
from rasterio.vrt import WarpedVRT
from rasterio.warp import reproject

from . import elevation, stac
from .config import GDAL_ENV, PIXEL, TILES_DIR
from .grid import Tile

DEM_NODATA = -32768.0
TEXTURE_MAX = 2048
MESH_MAX = 2048      # browser 3D mesh: max segments per tile edge
GAME_MAX_POW = 13    # game-engine heightmap: up to 2^13 + 1 = 8193 px per edge


# ---------- paths ----------
def imagery_dir(tid: str, acq: str) -> Path:
    return TILES_DIR / tid / acq


def elev_key(source: str, res: float) -> str:
    return f"{source}_{res:g}m"


def elev_dir(tid: str, key: str) -> Path:
    return TILES_DIR / tid / "elev" / key


def imagery_built(tid: str, acq: str) -> bool:
    d = imagery_dir(tid, acq)
    return (d / "imagery.json").exists() or ((d / "meta.json").exists() and (d / "rgb.tif").exists())


def elevation_built(tid: str, key: str) -> bool:
    return (elev_dir(tid, key) / "elevation.json").exists()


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
        res = {k: f.result() for k, f in futures.items()}
    if res["visual"] is None:
        raise RuntimeError("Scene has no true-colour asset for this tile")

    out = imagery_dir(tid, acq)
    out.mkdir(parents=True, exist_ok=True)

    # 12-band surface reflectance (digital numbers; scale/offset stored per band).
    bands, scales, offsets = [], [], []
    for name, key in stac.BAND_ASSETS:
        arr = res[key]
        bands.append(arr[0] if arr is not None else np.zeros((n, n), np.uint16))
        asset = items[0].assets.get(key)
        rb = ((asset.extra_fields.get("raster:bands") or [{}])[0]) if asset else {}
        scales.append(rb.get("scale", 0.0001))
        offsets.append(rb.get("offset", 0.0))
    _write(out / "bands.tif", np.stack(bands), crs, tr, 0,
           descriptions=[name for name, _ in stac.BAND_ASSETS], scales=scales, offsets=offsets)
    if res["scl"] is not None:
        _write(out / "scl.tif", res["scl"], crs, tr, 0, descriptions=["SCL"])
    rgb = res["visual"]
    _write(out / "rgb.tif", rgb, crs, tr, 0, descriptions=["Red", "Green", "Blue"])

    img = Image.fromarray(np.moveaxis(rgb, 0, -1))
    if n > TEXTURE_MAX:
        img = img.resize((TEXTURE_MAX, TEXTURE_MAX), Image.Resampling.LANCZOS)
    img.save(out / "texture.jpg", quality=90)

    meta = {
        "tile_id": tid, "acq": acq, "epsg": t.epsg, "bounds": [x0, y0, x1, y1], "size": t.size,
        "pixel": PIXEL, "items": [i.id for i in items], "datetime": items[0].datetime.isoformat(),
        "bands": [name for name, _ in stac.BAND_ASSETS],
    }
    (out / "imagery.json").write_text(json.dumps(meta, indent=2))
    return meta


# ---------- elevation ----------
def _pow2_at_least(v: float) -> int:
    return 2 ** max(0, math.ceil(math.log2(max(v, 1))))


def _resample(src, src_tr, crs, dst_tr, size) -> np.ndarray:
    dst = np.zeros((size, size), np.float32)
    reproject(src, dst, src_transform=src_tr, src_crs=crs, dst_transform=dst_tr, dst_crs=crs,
              resampling=Resampling.bilinear)
    return dst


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

    # One fetch with a margin around the tile; every output is derived from it locally, so
    # neighbouring tiles compute identical values along their shared edges.
    pad = math.ceil(step / pix) + 2
    G = n + 2 * pad
    # Coarse grids from a fine source are averaged from a finer fetch instead of point-sampled.
    f = max(1, math.ceil(pix / max(info["native"], 5))) if pix > info["native"] else 1
    src = elevation.read_grid(source, crs, from_origin(x0 - pad * pix, y1 + pad * pix, pix / f, pix / f), G * f, G * f)
    if f > 1:
        src = src.reshape(G, f, G, f).mean(axis=(1, 3))
    src_tr = from_origin(x0 - pad * pix, y1 + pad * pix, pix, pix)

    out = elev_dir(tid, elev_key(source, res))
    out.mkdir(parents=True, exist_ok=True)

    dem = src[pad:pad + n, pad:pad + n]
    _write(out / "dem.tif", dem[None], crs, from_origin(x0, y1, pix, pix), DEM_NODATA,
           descriptions=[f"Elevation (m, {info['datum']})"])

    # 3D mesh heightmap: samples on mesh vertices plus a 1-sample border for normals.
    hm = _resample(src, src_tr, crs, from_origin(x0 - 1.5 * step, y1 + 1.5 * step, step, step), segs + 3)
    hm.astype("<f4").tofile(out / "heightmap.f32")
    inner = hm[1:-1, 1:-1]

    # Game-engine heightmap: (2^k + 1)^2 vertices covering the tile exactly.
    gh = _resample(src, src_tr, crs, from_origin(x0 - gstep / 2, y1 + gstep / 2, gstep, gstep), game + 1)
    gmin, gmax = float(gh.min()), float(gh.max())
    norm = np.round((gh - gmin) / max(gmax - gmin, 1e-6) * 65535).astype(np.uint16)
    Image.fromarray(norm).save(out / "heightmap16.png")
    norm.astype("<u2").tofile(out / "heightmap.r16")

    meta = {
        "tile_id": tid, "source": source, "label": info["label"], "datum": info["datum"],
        "res": res, "pixel": pix, "epsg": t.epsg, "bounds": [x0, y0, x1, y1], "size": t.size,
        "segments": segs, "step": step, "hmin": float(inner.min()), "hmax": float(inner.max()),
        "game_size": game + 1, "game_min": gmin, "game_max": gmax,
    }
    (out / "elevation.json").write_text(json.dumps(meta, indent=2))
    return meta


def build_tile(tid: str, acq: str, source: str, res: float) -> None:
    if not imagery_built(tid, acq):
        build_imagery(tid, acq)
    if not elevation_built(tid, elev_key(source, res)):
        build_elevation(tid, source, res)
