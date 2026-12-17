"""Kartverket national elevation model (Norway, 1 m) via Geonorge's WCS and the Høydedata point API.

Layers: "dtm" = terrain model (bare ground), "dom" = surface model (trees, buildings).
Heights are metres above NN2000. Services exist in UTM zones 32, 33 and 35 (ETRS89,
EPSG:258xx). ETRS89 and WGS84 differ by under a metre, so EPSG:326xx grids are requested
from the 258xx service with the same coordinates.

Outside Norway the WCS returns 0, the same as the sea; callers fill those cells from
another source.
"""
from __future__ import annotations

import json
from concurrent.futures import ThreadPoolExecutor

import httpx
import numpy as np
from rasterio.crs import CRS
from rasterio.enums import Resampling
from rasterio.io import MemoryFile
from rasterio.transform import array_bounds, from_origin
from rasterio.warp import reproject, transform_bounds

from . import progress

WCS_URL = "https://wcs.geonorge.no/skwms1/wcs.hoyde-{layer}-nhm-{epsg}"
POINT_URL = "https://ws.geonorge.no/hoydedata/v1/datakilder/{layer}1/punkt"
ZONES = {32: 25832, 33: 25833, 35: 25835}
BLOCK = 2048  # the service returns at most 3840 x 2160 pixels per request


def _zone(epsg: int) -> int | None:
    if 32601 <= epsg <= 32660 or 25828 <= epsg <= 25838:
        return epsg % 100
    return None


def service_epsg(epsg: int) -> int:
    return ZONES.get(_zone(epsg), 25833)


def _get_block(layer: str, sepsg: int, bbox: tuple[float, float, float, float], w: int, h: int) -> np.ndarray:
    params = {
        "service": "WCS", "version": "1.0.0", "request": "GetCoverage",
        "coverage": f"nhm_{layer}_topo_{sepsg}", "crs": f"EPSG:{sepsg}",
        "bbox": ",".join(f"{v:.3f}" for v in bbox), "width": w, "height": h,
        "format": "GeoTIFF", "interpolation": "bilinear",
    }
    for attempt in range(3):
        try:
            r = httpx.get(WCS_URL.format(layer=layer, epsg=sepsg), params=params, timeout=300)
            r.raise_for_status()
            break
        except httpx.HTTPError:
            if attempt == 2:
                raise
    if "tiff" not in r.headers.get("content-type", ""):
        raise RuntimeError(f"Kartverket WCS error: {r.text[:300]}")
    with MemoryFile(r.content) as mf, mf.open() as ds:
        if (ds.width, ds.height) != (w, h):
            raise RuntimeError(f"Kartverket WCS returned {ds.width}x{ds.height}, expected {w}x{h}")
        return ds.read(1).astype(np.float32)


def _fetch_grid(layer: str, sepsg: int, x0: float, y1: float, res: float, W: int, H: int) -> np.ndarray:
    """Fetch a north-up grid (top-left corner x0, y1; pixel size res) in the service CRS."""
    out = np.empty((H, W), np.float32)
    jobs = []
    for r0 in range(0, H, BLOCK):
        for c0 in range(0, W, BLOCK):
            h, w = min(BLOCK, H - r0), min(BLOCK, W - c0)
            bbox = (x0 + c0 * res, y1 - (r0 + h) * res, x0 + (c0 + w) * res, y1 - r0 * res)
            jobs.append((r0, c0, h, w, bbox))
    with ThreadPoolExecutor(max_workers=4) as ex:
        results = ex.map(lambda j: (j, _get_block(layer, sepsg, j[4], j[3], j[2])), jobs)
        for i, ((r0, c0, h, w, _), arr) in enumerate(results, 1):
            out[r0:r0 + h, c0:c0 + w] = arr
            progress.report(i / len(jobs))
    return out


def read_grid(layer: str, crs: CRS, transform, width: int, height: int) -> np.ndarray:
    """Elevation (m, NN2000) on the given north-up grid. 0 = sea or outside Norway."""
    epsg = crs.to_epsg()
    sepsg = service_epsg(epsg)
    res = transform.a
    if _zone(epsg) == sepsg % 100:
        return _fetch_grid(layer, sepsg, transform.c, transform.f, res, width, height)

    # Different zone: fetch a covering grid in the service CRS, then reproject.
    west, south, east, north = transform_bounds(crs, CRS.from_epsg(sepsg),
                                                *array_bounds(height, width, transform), densify_pts=21)
    west, north = west - 2 * res, north + 2 * res
    W, H = int(np.ceil((east - west) / res)) + 2, int(np.ceil((north - south) / res)) + 2
    src = _fetch_grid(layer, sepsg, west, north, res, W, H)
    dst = np.zeros((height, width), np.float32)
    reproject(src, dst, src_transform=from_origin(west, north, res, res), src_crs=CRS.from_epsg(sepsg),
              dst_transform=transform, dst_crs=crs, resampling=Resampling.bilinear)
    return dst


def sample_points(layer: str, lons: list[float], lats: list[float]) -> list[float | None]:
    """Point elevations (m, NN2000); None outside Kartverket's coverage."""
    def batch(i: int) -> list:
        pts = [[round(lons[k], 7), round(lats[k], 7)] for k in range(i, min(i + 50, len(lons)))]
        r = httpx.get(POINT_URL.format(layer=layer),
                      params={"koordsys": 4258, "punkter": json.dumps(pts)}, timeout=60)
        r.raise_for_status()
        return [p.get("z") for p in r.json()["punkter"]]

    with ThreadPoolExecutor(max_workers=6) as ex:
        return [z for part in ex.map(batch, range(0, len(lons), 50)) for z in part]
