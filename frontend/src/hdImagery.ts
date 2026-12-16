/**
 * High-resolution imagery for the 3D view: Esri World Imagery (aerial/satellite photos,
 * often under 1 m per pixel), streamed into a texture in the browser.
 *
 * View only: nothing is written to disk or added to downloads/exports. Esri's terms allow
 * display with attribution but not keeping copies for offline use.
 *
 * The imagery comes in Web Mercator map tiles, the terrain is in UTM. Instead of
 * reprojecting pixels, the shader maps each terrain point to the mosaic with a quadratic
 * polynomial fitted per tile (error well under a centimetre over 10 km).
 */
import proj4 from 'proj4';
import * as THREE from 'three';

export const ESRI_ATTRIBUTION = 'Imagery © Esri, Maxar, Earthstar Geographics, and the GIS User Community';
const tileUrl = (z: number, x: number, y: number) =>
  `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
const MAX_ZOOM = 18;
const CONCURRENCY = 16;

export interface HdTexture {
  texture: THREE.Texture;
  /** u and v as quadratics in normalised local coords: [1, X, Z, X², XZ, Z²]. */
  cu: number[];
  cv: number[];
  /** Normalisation: X = (x - cx) / s, Z = (z - cz) / s. */
  norm: THREE.Vector3;
  zoom: number;
  /** Ground size of one mosaic pixel, metres. */
  mpp: number;
}

/** UTM (WGS84 or ETRS89; they differ by under 1 m) to lon/lat. */
function toLonLat(epsg: number): (e: number, n: number) => [number, number] {
  const zone = epsg % 100;
  const south = Math.floor(epsg / 100) === 327;
  const conv = proj4(`+proj=utm +zone=${zone}${south ? ' +south' : ''} +datum=WGS84 +units=m +no_defs`, 'EPSG:4326');
  return (e, n) => conv.forward([e, n]) as [number, number];
}

/** Web Mercator "world pixel" coordinates at zoom z. */
function worldPx(lon: number, lat: number, z: number): [number, number] {
  const size = 256 * 2 ** z;
  const phi = (lat * Math.PI) / 180;
  return [((lon + 180) / 360) * size, ((1 - Math.log(Math.tan(phi) + 1 / Math.cos(phi)) / Math.PI) / 2) * size];
}

// Small shared request queue so a multi-tile view doesn't open hundreds of connections at once.
let active = 0;
const waiting: (() => void)[] = [];
async function limited<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= CONCURRENCY) await new Promise<void>((r) => waiting.push(r));
  active++;
  try { return await fn(); } finally { active--; waiting.shift()?.(); }
}

/** Least-squares fit of a quadratic in (X, Z); solves the 6x6 normal equations. */
function fitQuadratic(pts: [number, number, number][]): number[] {
  const A = Array.from({ length: 6 }, () => new Array(7).fill(0));
  for (const [X, Z, val] of pts) {
    const b = [1, X, Z, X * X, X * Z, Z * Z];
    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 6; j++) A[i][j] += b[i] * b[j];
      A[i][6] += b[i] * val;
    }
  }
  for (let i = 0; i < 6; i++) { // Gaussian elimination with partial pivoting
    let p = i;
    for (let r = i + 1; r < 6; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    [A[i], A[p]] = [A[p], A[i]];
    for (let r = 0; r < 6; r++) {
      if (r === i) continue;
      const f = A[r][i] / A[i][i];
      for (let c = i; c < 7; c++) A[r][c] -= f * A[i][c];
    }
  }
  return A.map((row, i) => row[6] / row[i]);
}

/**
 * Loads the imagery for one terrain tile.
 * bounds: UTM [xmin, ymin, xmax, ymax]; origin: the viewer's local origin (scene x = E - ox, z = oy - N).
 * maxPx: largest mosaic edge in pixels (GPU memory budget).
 */
export async function loadHdTexture(epsg: number, bounds: [number, number, number, number],
                                    origin: [number, number], maxPx: number, maxAniso: number,
                                    progress: { done: number; total: number }, onChange: () => void): Promise<HdTexture> {
  const ll = toLonLat(epsg);
  const [x0, y0, x1, y1] = bounds;
  const corners = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([e, n]) => ll(e, n));

  // Highest zoom whose mosaic fits the budget.
  let z = MAX_ZOOM, px: [number, number][] = [];
  for (; z > 0; z--) {
    px = corners.map(([lon, lat]) => worldPx(lon, lat, z));
    const w = Math.max(...px.map((p) => p[0])) - Math.min(...px.map((p) => p[0]));
    const h = Math.max(...px.map((p) => p[1])) - Math.min(...px.map((p) => p[1]));
    if (Math.max(w, h) <= maxPx - 512) break;
  }
  const tx0 = Math.floor(Math.min(...px.map((p) => p[0])) / 256), tx1 = Math.floor(Math.max(...px.map((p) => p[0])) / 256);
  const ty0 = Math.floor(Math.min(...px.map((p) => p[1])) / 256), ty1 = Math.floor(Math.max(...px.map((p) => p[1])) / 256);
  const W = (tx1 - tx0 + 1) * 256, H = (ty1 - ty0 + 1) * 256;
  progress.total += (tx1 - tx0 + 1) * (ty1 - ty0 + 1);

  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#7a8088';
  ctx.fillRect(0, 0, W, H);

  const jobs: Promise<void>[] = [];
  for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
    jobs.push(limited(async () => {
      try {
        const r = await fetch(tileUrl(z, tx, ty));
        if (r.ok) ctx.drawImage(await createImageBitmap(await r.blob()), (tx - tx0) * 256, (ty - ty0) * 256);
      } catch { /* leave grey */ }
      progress.done++;
      onChange();
    }));
  }
  await Promise.all(jobs);

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = Math.min(maxAniso, 4); // large mosaic: full anisotropy costs too much fill rate

  // Fit texture coordinates against local scene coordinates on a 9x9 grid.
  const cx = (x0 + x1) / 2 - origin[0], cz = origin[1] - (y0 + y1) / 2, s = (x1 - x0) / 2;
  const us: [number, number, number][] = [], vs: [number, number, number][] = [];
  for (let i = 0; i <= 8; i++) for (let j = 0; j <= 8; j++) {
    const e = x0 + ((x1 - x0) * i) / 8, n = y0 + ((y1 - y0) * j) / 8;
    const [wx, wy] = worldPx(...ll(e, n), z);
    const X = (e - origin[0] - cx) / s, Z = (origin[1] - n - cz) / s;
    us.push([X, Z, (wx - tx0 * 256) / W]);
    vs.push([X, Z, 1 - (wy - ty0 * 256) / H]); // canvas textures are flipped: v = 1 at the top row
  }
  return { texture, cu: fitQuadratic(us), cv: fitQuadratic(vs), norm: new THREE.Vector3(cx, cz, s), zoom: z,
           mpp: (156543.034 * Math.cos((corners[0][1] * Math.PI) / 180)) / 2 ** z };
}
