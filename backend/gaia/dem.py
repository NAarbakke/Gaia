"""Copernicus DEM GLO-30 (30 m) from the public AWS bucket, cached locally per 1x1 degree cell."""
from __future__ import annotations

import math
import threading
from collections import defaultdict
from pathlib import Path

import httpx
import numpy as np
import rasterio
from rasterio.enums import Resampling
from rasterio.transform import array_bounds
from rasterio.vrt import WarpedVRT
from rasterio.warp import transform_bounds

from .config import DEM_CACHE, GDAL_ENV

DEM_URL = "https://copernicus-dem-30m.s3.amazonaws.com/{name}/{name}.tif"

_locks_guard = threading.Lock()
_locks: dict[str, threading.Lock] = defaultdict(threading.Lock)


def cell_name(lat: int, lon: int) -> str:
    ns = "N" if lat >= 0 else "S"
    ew = "E" if lon >= 0 else "W"
    return f"Copernicus_DSM_COG_10_{ns}{abs(lat):02d}_00_{ew}{abs(lon):03d}_00_DEM"


def cell_path(lat: int, lon: int) -> Path | None:
    """Local path of the DEM cell whose south-west corner is (lat, lon); None for open ocean."""
    name = cell_name(lat, lon)
    path, missing = DEM_CACHE / f"{name}.tif", DEM_CACHE / f"{name}.missing"
    with _locks_guard:
        lock = _locks[name]
    with lock:
        if path.exists():
            return path
        if missing.exists():
            return None
        with httpx.stream("GET", DEM_URL.format(name=name), timeout=300, follow_redirects=True) as r:
            if r.status_code in (403, 404):  # no cell = all sea
                missing.touch()
                return None
            r.raise_for_status()
            part = path.with_suffix(".part")
            with open(part, "wb") as f:
                for chunk in r.iter_bytes(1 << 20):
                    f.write(chunk)
            part.replace(path)
        return path


def read_dem(crs, transform, width: int, height: int) -> np.ndarray:
    """Elevation (m, EGM2008) resampled bilinearly onto the given grid. Sea/missing = 0."""
    lon0, lat0, lon1, lat1 = transform_bounds(crs, "EPSG:4326", *array_bounds(height, width, transform), densify_pts=21)
    out = np.full((height, width), np.nan, dtype=np.float32)
    for lat in range(math.floor(lat0), math.floor(lat1) + 1):
        for lon in range(math.floor(lon0), math.floor(lon1) + 1):
            p = cell_path(lat, lon)
            if p is None:
                continue
            with rasterio.Env(**GDAL_ENV), rasterio.open(p) as src, WarpedVRT(
                src, crs=crs, transform=transform, width=width, height=height,
                resampling=Resampling.bilinear, src_nodata=src.nodata, nodata=np.nan,
                dtype="float32", tolerance=0.001,  # near-exact transform: shared tile edges match
            ) as vrt:
                arr = vrt.read(1)
            m = np.isnan(out) & ~np.isnan(arr)
            out[m] = arr[m]
    return np.nan_to_num(out, nan=0.0)


def sample_points(lons: list[float], lats: list[float]) -> np.ndarray:
    """Copernicus elevation at lon/lat points (nearest 30 m cell; sea/missing = 0)."""
    elev = np.zeros(len(lons), dtype=np.float64)
    cells: dict[tuple[int, int], list[int]] = defaultdict(list)
    for i, (lo, la) in enumerate(zip(lons, lats)):
        cells[(math.floor(la), math.floor(lo))].append(i)
    for (la, lo), idx in cells.items():
        p = cell_path(la, lo)
        if p is None:
            continue
        with rasterio.open(p) as src:
            elev[idx] = [v[0] for v in src.sample([(lons[i], lats[i]) for i in idx])]
    return elev
