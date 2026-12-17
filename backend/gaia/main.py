from __future__ import annotations

import json
import threading
import time
import traceback
import uuid
from concurrent.futures import ThreadPoolExecutor

import httpx
from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from . import elevation, export, grid, progress, stac
from .build import build_tile, built_tiles, elev_key, is_built
from .config import DATA, TILES_DIR

app = FastAPI(title="Gaia")

COUNTRIES_URL = "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_50m_admin_0_countries.geojson"
COUNTRIES_FILE = DATA / "countries.geojson"


@app.get("/api/countries")
def countries():
    if not COUNTRIES_FILE.exists():
        raw = httpx.get(COUNTRIES_URL, timeout=120, follow_redirects=True).raise_for_status().json()
        for f in raw["features"]:
            p = f["properties"]
            f["properties"] = {"name": p.get("NAME") or p.get("ADMIN"), "iso": p.get("ISO_A3")}
        COUNTRIES_FILE.write_text(json.dumps(raw))
    return FileResponse(COUNTRIES_FILE, media_type="application/geo+json")


class GridReq(BaseModel):
    geometry: dict
    tile_km: float = 10
    epsg: int | None = None


@app.post("/api/grid")
def make_grid(req: GridReq):
    try:
        return grid.grid_for_geometry(req.geometry, req.tile_km, req.epsg)
    except ValueError as e:
        raise HTTPException(400, str(e))


class ScenesReq(BaseModel):
    bbox: list[float] = Field(min_length=4, max_length=4)
    start: str
    end: str
    max_cloud: float = 30


@app.post("/api/scenes")
def scenes(req: ScenesReq):
    return stac.search_acquisitions(req.bbox, req.start, req.end, req.max_cloud)


# --- Tile build jobs (in-process; this is a single-user local app) ---
_executor = ThreadPoolExecutor(max_workers=2)
_jobs: dict[str, dict] = {}
_jobs_lock = threading.Lock()


@app.get("/api/elevation-sources")
def elevation_sources():
    return elevation.SOURCES


class BuildReq(BaseModel):
    acq: str
    source: str = "copernicus"
    res: float = 30
    tile_ids: list[str]


def _run(job_id: str, tid: str, acq: str, source: str, res: float):
    job = _jobs[job_id]
    job["started"] = job["started"] or time.monotonic()
    job["tiles"][tid] = "running"
    progress.start(lambda f: job["fractions"].__setitem__(tid, f))
    try:
        build_tile(tid, acq, source, res)
        job["tiles"][tid] = "done"
    except Exception as e:  # report per tile, keep going
        traceback.print_exc()
        job["tiles"][tid] = "error"
        job["errors"][tid] = str(e)
    finally:
        progress.start(None)
        job["fractions"][tid] = 1.0
        job["elapsed"] = time.monotonic() - job["started"]


@app.post("/api/build")
def build(req: BuildReq):
    if len(req.tile_ids) > 400:
        raise HTTPException(400, "Build at most 400 tiles at a time")
    try:
        elevation.check(req.source, req.res)
    except ValueError as e:
        raise HTTPException(400, str(e))
    key = elev_key(req.source, req.res)
    job_id = uuid.uuid4().hex[:10]
    job = {"id": job_id, "acq": req.acq, "elev": key, "tiles": {}, "errors": {},
           "fractions": {}, "started": None, "elapsed": 0.0}
    with _jobs_lock:
        _jobs[job_id] = job
    for tid in req.tile_ids:
        if is_built(tid, req.acq, key):
            job["tiles"][tid] = "done"
        else:
            job["tiles"][tid] = "queued"
            job["fractions"][tid] = 0.0
            _executor.submit(_run, job_id, tid, req.acq, req.source, req.res)
    return {"job_id": job_id}


@app.get("/api/jobs/{job_id}")
def job_status(job_id: str):
    job = _jobs.get(job_id)
    if not job:
        raise HTTPException(404, "Unknown job")
    states = list(job["tiles"].values())
    finished = all(s in ("done", "error") for s in states)
    # Only tiles that needed work count; time left assumes the pace so far continues.
    parts = list(job["fractions"].values())
    fraction = sum(parts) / len(parts) if parts else 1.0
    elapsed = job["elapsed"] or 0.0 if finished or not job["started"] else time.monotonic() - job["started"]
    eta = elapsed * (1 - fraction) / fraction if fraction > 0.05 and elapsed > 3 else None
    return {"id": job["id"], "tiles": job["tiles"], "errors": job["errors"], "finished": finished,
            "progress": fraction, "elapsed": elapsed, "eta": eta,
            "done": states.count("done"), "failed": states.count("error"), "total": len(states)}


@app.get("/api/built")
def built(acq: str, elev: str):
    return {"built": built_tiles(acq, elev)}


@app.get("/api/tiles/{tid}/download")
def download_tile(tid: str, acq: str, elev: str):
    if not is_built(tid, acq, elev):
        raise HTTPException(404, "Tile not built")
    p = export.export_tile(tid, acq, elev)
    return FileResponse(p, filename=p.name, media_type="application/zip")


class ExportReq(BaseModel):
    acq: str
    elev: str
    tile_ids: list[str]


@app.post("/api/export/qgis")
def export_qgis(req: ExportReq):
    try:
        p = export.export_stitched(req.acq, req.elev, req.tile_ids)
    except ValueError as e:
        raise HTTPException(400, str(e))
    return FileResponse(p, filename=p.name, media_type="application/zip")


class ProfileReq(BaseModel):
    coordinates: list[list[float]]
    source: str = "copernicus"
    samples: int = 600


@app.post("/api/profile")
def profile(req: ProfileReq):
    try:
        elevation.check(req.source, 1)
        return elevation.profile(req.source, req.coordinates, min(max(req.samples, 50), 5000))
    except ValueError as e:
        raise HTTPException(400, str(e))


# Built tile files (texture.jpg, elev/<key>/heightmap.f32 ...) for the 3D viewer.
app.mount("/files", StaticFiles(directory=TILES_DIR), name="files")
