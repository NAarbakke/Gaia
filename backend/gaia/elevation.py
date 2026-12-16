"""Elevation sources: one interface over Copernicus (global) and Kartverket (Norway)."""
from __future__ import annotations

import json
from functools import lru_cache

import numpy as np
import shapely
from pyproj import Geod
from rasterio.features import geometry_mask
from shapely.geometry import mapping, shape

from . import dem, kartverket
from .config import DATA
from .grid import transformer

SOURCES: dict[str, dict] = {
    "copernicus": {
        "label": "Copernicus DEM GLO-30 (global, 30 m native)",
        "native": 30, "default_res": 30, "datum": "EGM2008",
        "resolutions": [10, 20, 30, 50, 100],
    },
    "kartverket-dtm": {
        "label": "Kartverket DTM (Norway, 1 m native, bare ground)",
        "native": 1, "default_res": 5, "datum": "NN2000", "layer": "dtm",
        "resolutions": [1, 2, 5, 10, 20, 30, 50, 100],
    },
    "kartverket-dom": {
        "label": "Kartverket DOM (Norway, 1 m native, surface incl. trees and buildings)",
        "native": 1, "default_res": 5, "datum": "NN2000", "layer": "dom",
        "resolutions": [1, 2, 5, 10, 20, 30, 50, 100],
    },
}


def check(source: str, res: float) -> None:
    if source not in SOURCES:
        raise ValueError(f"Unknown elevation source {source!r}")
    if not 0.5 <= res <= 1000:
        raise ValueError("Elevation resolution must be between 0.5 and 1000 m")


@lru_cache(maxsize=1)
def _norway_core():
    """Norway (Natural Earth 1:50m) shrunk by ~2 km: inside it, 0 from Kartverket means sea."""
    fc = json.loads((DATA / "countries.geojson").read_text())
    geom = next(shape(f["geometry"]) for f in fc["features"] if f["properties"].get("iso") == "NOR"
                or f["properties"].get("name") == "Norway")
    return geom.buffer(-0.02)


def _outside_norway(crs, transform, width: int, height: int) -> np.ndarray:
    fwd = transformer(4326, crs.to_epsg())
    core = shapely.transform(_norway_core(), lambda xy: np.column_stack(fwd.transform(xy[:, 0], xy[:, 1])))
    return geometry_mask([mapping(core)], out_shape=(height, width), transform=transform)


def read_grid(source: str, crs, transform, width: int, height: int) -> np.ndarray:
    """Elevation in metres on a north-up grid."""
    if source == "copernicus":
        return dem.read_dem(crs, transform, width, height)
    out = kartverket.read_grid(SOURCES[source]["layer"], crs, transform, width, height)
    zero = out == 0
    if zero.any():
        # Kartverket returns 0 both for sea and outside Norway; fill the latter from Copernicus.
        fill = zero & _outside_norway(crs, transform, width, height)
        if fill.any():
            out[fill] = dem.read_dem(crs, transform, width, height)[fill]
    return out


def sample(source: str, lons: list[float], lats: list[float]) -> np.ndarray:
    """Point elevations; Kartverket gaps (sea, abroad) come from Copernicus."""
    cop = dem.sample_points(lons, lats)
    if source == "copernicus":
        return cop
    kv = kartverket.sample_points(SOURCES[source]["layer"], lons, lats)
    return np.array([c if k is None else k for k, c in zip(kv, cop)], dtype=np.float64)


_geod = Geod(ellps="WGS84")


def profile(source: str, coords: list[list[float]], samples: int = 600) -> dict:
    """Elevation profile along a lon/lat polyline."""
    if len(coords) < 2:
        raise ValueError("A profile needs at least two points")
    seg_len = [_geod.inv(a[0], a[1], b[0], b[1])[2] for a, b in zip(coords, coords[1:])]
    total = sum(seg_len)
    if total <= 0:
        raise ValueError("Profile line has zero length")

    lons, lats, dist = [coords[0][0]], [coords[0][1]], [0.0]
    acc = 0.0
    for (a, b), L in zip(zip(coords, coords[1:]), seg_len):
        k = max(1, round(samples * L / total))
        mids = _geod.npts(a[0], a[1], b[0], b[1], k - 1) if k > 1 else []
        for i, (lo, la) in enumerate(list(mids) + [(b[0], b[1])], start=1):
            lons.append(lo)
            lats.append(la)
            dist.append(acc + L * i / k)
        acc += L

    elev = sample(source, lons, lats)
    diffs = np.diff(elev)
    return {
        "source": source,
        "distance": [round(d, 1) for d in dist],
        "elevation": [round(float(e), 1) for e in elev],
        "lon": lons,
        "lat": lats,
        "length": round(total, 1),
        "min": round(float(elev.min()), 1),
        "max": round(float(elev.max()), 1),
        "ascent": round(float(diffs[diffs > 0].sum()), 1),
        "descent": round(float(-diffs[diffs < 0].sum()), 1),
    }
