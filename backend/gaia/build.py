"""Build one tile: Sentinel-2 bands + true colour + DEM + 3D heightmap, all on the tile's UTM grid."""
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

from . import stac
from .config import GDAL_ENV, PIXEL, TILES_DIR
from .dem import read_dem
from .grid import Tile

DEM_NODATA = -32768.0
TEXTURE_MAX = 2048


def tile_dir(tid: str, acq: str) -> Path:
    return TILES_DIR / tid / acq


def is_built(tid: str, acq: str) -> bool:
    return (tile_dir(tid, acq) / "meta.json").exists()


def built_tiles(acq: str) -> list[str]:
    return sorted(p.parent.parent.name for p in TILES_DIR.glob(f"*/{acq}/meta.json"))


def heightmap_segments(size_m: int) -> int:
    """Mesh segments per tile edge: a power of two near the DEM's 30 m spacing (64..512)."""
    return int(min(512, max(64, 2 ** math.ceil(math.log2(size_m / 30)))))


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
            empty = (acc == 0).all(0)
            fill = empty & (arr != 0).any(0)
            acc[:, fill] = arr[:, fill]
        if not (acc == 0).all(0).any():
            break
    return acc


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
        if min(h, w) >= 512:
            dst.build_overviews([2, 4, 8, 16], Resampling.average)
            dst.update_tags(ns="rio_overview", resampling="average")


def build_tile(tid: str, acq: str) -> dict:
    t = Tile.parse(tid)
    x0, y0, x1, y1 = t.bounds
    crs = CRS.from_epsg(t.epsg)
    n = int(round(t.size / PIXEL))
    tr = from_origin(x0, y1, PIXEL, PIXEL)

    items = stac.items_for_acquisition(acq, t.wgs84_bbox())
    if not items:
        raise RuntimeError("No Sentinel-2 data covers this tile on that date")

    out = tile_dir(tid, acq)
    out.mkdir(parents=True, exist_ok=True)

    jobs = {key: (key, Resampling.bilinear, "uint16") for _, key in stac.BAND_ASSETS}
    jobs["scl"] = ("scl", Resampling.nearest, "uint8")
    jobs["visual"] = ("visual", Resampling.bilinear, "uint8")
    with ThreadPoolExecutor(max_workers=6) as ex:
        futures = {k: ex.submit(_mosaic, items, a, crs, tr, n, r, d) for k, (a, r, d) in jobs.items()}
        # DEM work runs on this thread while imagery downloads.
        dem = read_dem(crs, tr, n, n)
        segs = heightmap_segments(t.size)
        step = t.size / segs
        # Heightmap samples sit exactly on mesh vertices, with a 1-sample border for normals.
        # Neighbouring tiles therefore sample identical heights along their shared edge.
        htr = from_origin(x0 - 1.5 * step, y1 + 1.5 * step, step, step)
        hm = read_dem(crs, htr, segs + 3, segs + 3)
        res = {k: f.result() for k, f in futures.items()}

    if res["visual"] is None:
        raise RuntimeError("Scene has no true-colour asset for this tile")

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
    _write(out / "dem.tif", dem[None], crs, tr, DEM_NODATA, descriptions=["Elevation (m, EGM2008)"])

    img = Image.fromarray(np.moveaxis(rgb, 0, -1))
    if n > TEXTURE_MAX:
        img = img.resize((TEXTURE_MAX, TEXTURE_MAX), Image.Resampling.LANCZOS)
    img.save(out / "texture.jpg", quality=90)

    # 3D / game-engine heightmaps.
    hm.astype("<f4").tofile(out / "heightmap.f32")
    inner = hm[1:-1, 1:-1]
    hmin, hmax = float(inner.min()), float(inner.max())
    norm = np.round((inner - hmin) / max(hmax - hmin, 1e-6) * 65535).astype(np.uint16)
    Image.fromarray(norm).save(out / "heightmap16.png")
    norm.astype("<u2").tofile(out / "heightmap.r16")

    meta = {
        "tile_id": tid,
        "acq": acq,
        "epsg": t.epsg,
        "bounds": [x0, y0, x1, y1],
        "size": t.size,
        "pixel": PIXEL,
        "segments": segs,
        "step": step,
        "hmin": hmin,
        "hmax": hmax,
        "heightmap_size": segs + 1,
        "items": [i.id for i in items],
        "datetime": items[0].datetime.isoformat(),
        "bands": [name for name, _ in stac.BAND_ASSETS],
    }
    (out / "meta.json").write_text(json.dumps(meta, indent=2))
    return meta
