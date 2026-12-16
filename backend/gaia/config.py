from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "data"
TILES_DIR = DATA / "tiles"
DEM_CACHE = DATA / "dem_cache"
EXPORTS = DATA / "exports"
for _d in (DATA, TILES_DIR, DEM_CACHE, EXPORTS):
    _d.mkdir(parents=True, exist_ok=True)

# Imagery grid resolution in metres (Sentinel-2's native 10 m).
PIXEL = 10.0

# GDAL settings for fast, windowed reads of remote Cloud-Optimized GeoTIFFs.
GDAL_ENV = dict(
    GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR",
    CPL_VSIL_CURL_ALLOWED_EXTENSIONS=".tif,.TIF,.tiff",
    GDAL_HTTP_MULTIRANGE="YES",
    GDAL_HTTP_MERGE_CONSECUTIVE_RANGES="YES",
    GDAL_HTTP_MAX_RETRY="4",
    GDAL_HTTP_RETRY_DELAY="1",
    VSI_CACHE="TRUE",
    VSI_CACHE_SIZE=str(64 * 1024 * 1024),
    GDAL_CACHEMAX=1024 * 1024 * 1024,  # bytes
    AWS_NO_SIGN_REQUEST="YES",
)
