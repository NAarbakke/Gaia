"""Metric tile grid in a single UTM zone.

A tile id is "<epsg>_<size_m>_<ix>_<iy>"; its lower-left corner is (ix*size, iy*size)
in that EPSG's metres. Using one zone for a whole selection keeps every neighbouring
tile on exactly the same grid, so they stitch without resampling (Norway itself uses
UTM 33 nationally for the same reason).
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from functools import lru_cache

import numpy as np
import shapely
from pyproj import Transformer
from shapely.geometry import shape

MAX_CANDIDATES = 3_000_000
MAX_TILES = 50_000


@lru_cache(maxsize=64)
def transformer(src: int | str, dst: int | str) -> Transformer:
    return Transformer.from_crs(src, dst, always_xy=True)


def utm_epsg(lon: float, lat: float) -> int:
    zone = min(max(int((lon + 180) // 6) + 1, 1), 60)
    return (32600 if lat >= 0 else 32700) + zone


@dataclass(frozen=True)
class Tile:
    epsg: int
    size: int
    ix: int
    iy: int

    @property
    def id(self) -> str:
        return f"{self.epsg}_{self.size}_{self.ix}_{self.iy}"

    @staticmethod
    def parse(tid: str) -> "Tile":
        e, s, x, y = tid.split("_")
        return Tile(int(e), int(s), int(x), int(y))

    @property
    def bounds(self) -> tuple[float, float, float, float]:
        x0, y0 = self.ix * self.size, self.iy * self.size
        return (x0, y0, x0 + self.size, y0 + self.size)

    def wgs84_ring(self, n: int = 4) -> list[list[float]]:
        x0, y0, x1, y1 = self.bounds
        t = np.linspace(0, 1, n, endpoint=False)
        xs = np.concatenate([x0 + (x1 - x0) * t, np.full(n, x1), x1 - (x1 - x0) * t, np.full(n, x0)])
        ys = np.concatenate([np.full(n, y0), y0 + (y1 - y0) * t, np.full(n, y1), y1 - (y1 - y0) * t])
        lon, lat = transformer(self.epsg, 4326).transform(xs, ys)
        ring = [[round(a, 6), round(b, 6)] for a, b in zip(lon, lat)]
        return ring + [ring[0]]

    def wgs84_bbox(self) -> tuple[float, float, float, float]:
        ring = np.array(self.wgs84_ring())
        return (ring[:, 0].min(), ring[:, 1].min(), ring[:, 0].max(), ring[:, 1].max())


def grid_for_geometry(geometry: dict, tile_km: float, epsg: int | None = None) -> dict:
    size = int(round(tile_km * 1000))
    if not 500 <= size <= 100_000:
        raise ValueError("Tile size must be between 0.5 and 100 km")
    if size % 10:
        raise ValueError("Tile size must be a whole number of 10 m pixels")

    g = shape(geometry)
    if not g.is_valid:
        g = g.buffer(0)
    if epsg is None:
        c = g.centroid
        epsg = utm_epsg(c.x, c.y)

    fwd = transformer(4326, epsg)
    gp = shapely.transform(g, lambda xy: np.column_stack(fwd.transform(xy[:, 0], xy[:, 1])))

    minx, miny, maxx, maxy = gp.bounds
    ix0, ix1 = math.floor(minx / size), math.ceil(maxx / size)
    iy0, iy1 = math.floor(miny / size), math.ceil(maxy / size)
    if (ix1 - ix0) * (iy1 - iy0) > MAX_CANDIDATES:
        raise ValueError("Area too large for this tile size; increase the tile size")

    xs, ys = np.meshgrid(np.arange(ix0, ix1), np.arange(iy0, iy1))
    xs, ys = xs.ravel(), ys.ravel()
    boxes = shapely.box(xs * size, ys * size, (xs + 1) * size, (ys + 1) * size)
    shapely.prepare(gp)
    hit = shapely.intersects(gp, boxes)
    if hit.sum() > MAX_TILES:
        raise ValueError(f"{int(hit.sum())} tiles is too many; increase the tile size")

    features = []
    for ix, iy in zip(xs[hit], ys[hit]):
        t = Tile(epsg, size, int(ix), int(iy))
        features.append({
            "type": "Feature",
            "properties": {"id": t.id},
            "geometry": {"type": "Polygon", "coordinates": [t.wgs84_ring()]},
        })
    return {
        "epsg": epsg,
        "tile_size_m": size,
        "count": len(features),
        "geojson": {"type": "FeatureCollection", "features": features},
    }
