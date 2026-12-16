"""Sentinel-2 L2A scene search via the Earth Search STAC API (public, no account needed).

An "acquisition" is every Sentinel-2 granule captured by one satellite on one UTC day.
Granules from the same pass line up seamlessly, so a tile is built from all of them.
"""
from __future__ import annotations

import shapely
from pystac_client import Client
from shapely.geometry import box, mapping, shape

EARTH_SEARCH_URL = "https://earth-search.aws.element84.com/v1"
COLLECTION = "sentinel-2-l2a"

# (Sentinel-2 band name, Earth Search asset key). B10 (cirrus) is not part of L2A.
BAND_ASSETS = [
    ("B01", "coastal"), ("B02", "blue"), ("B03", "green"), ("B04", "red"),
    ("B05", "rededge1"), ("B06", "rededge2"), ("B07", "rededge3"), ("B08", "nir"),
    ("B8A", "nir08"), ("B09", "nir09"), ("B11", "swir16"), ("B12", "swir22"),
]


def _client() -> Client:
    return Client.open(EARTH_SEARCH_URL)


def acq_key(date: str, platform: str) -> str:
    return f"{date}_{platform}"


def parse_acq(key: str) -> tuple[str, str]:
    date, platform = key.split("_", 1)
    return date, platform


def search_acquisitions(bbox, start: str, end: str, max_cloud: float, limit: int = 500) -> list[dict]:
    search = _client().search(
        collections=[COLLECTION],
        bbox=bbox,
        datetime=f"{start}T00:00:00Z/{end}T23:59:59Z",
        query={"eo:cloud_cover": {"lte": max_cloud}},
        max_items=limit,
    )
    groups: dict[str, list] = {}
    for it in search.items():
        key = acq_key(it.datetime.date().isoformat(), it.properties.get("platform", "unknown"))
        groups.setdefault(key, []).append(it)

    aoi = box(*bbox)
    out = []
    for key, items in groups.items():
        fp = shapely.union_all([shape(i.geometry) for i in items])
        cov = fp.intersection(aoi).area / aoi.area if aoi.area else 0
        thumb = items[0].assets.get("thumbnail")
        date, platform = parse_acq(key)
        out.append({
            "key": key,
            "date": date,
            "platform": platform,
            "items": [i.id for i in items],
            "cloud": round(sum(i.properties.get("eo:cloud_cover", 0) for i in items) / len(items), 1),
            "coverage": round(cov * 100, 1),
            "thumbnail": thumb.href if thumb else None,
            "footprint": mapping(fp),
        })
    out.sort(key=lambda a: a["date"], reverse=True)
    return out


def items_for_acquisition(key: str, bbox) -> list:
    date, platform = parse_acq(key)
    search = _client().search(
        collections=[COLLECTION],
        bbox=bbox,
        datetime=f"{date}T00:00:00Z/{date}T23:59:59Z",
        query={"platform": {"eq": platform}},
        max_items=50,
    )
    return sorted(search.items(), key=lambda i: i.properties.get("eo:cloud_cover", 100))
