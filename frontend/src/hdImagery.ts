/**
 * High-resolution imagery for the 3D view: Esri World Imagery (aerial/satellite photos,
 * down to about 0.15-0.3 m per pixel), streamed around the camera.
 *
 * View only: nothing is written to disk or added to downloads/exports. Esri's terms allow
 * display with attribution but not keeping copies for offline use.
 *
 * How it works (a "clipmap"): one texture layer per map zoom level, each holding a window of
 * 8x8 map tiles (2048 px). All windows follow the camera. Every zoom level covers half the
 * ground of the one before, at twice the sharpness, so pixels are spent where they are seen
 * and GPU memory does not depend on how many terrain tiles are open. Windows wrap around
 * (tile x goes in column x mod 8), so moving only loads the newly exposed edge. The shader
 * uses the zoom that matches the screen, or the next coarser one that has loaded.
 *
 * Map tiles are Web Mercator, the terrain is UTM. Instead of reprojecting pixels, the shader
 * maps terrain to map tiles with a quadratic polynomial fitted per terrain tile (error well
 * under a centimetre over 10 km).
 */
import proj4 from 'proj4';
import * as THREE from 'three';

export const ESRI_ATTRIBUTION = 'Imagery © Esri, Maxar, Earthstar Geographics, and the GIS User Community';
// blankTile=false: answer 404 where there is no imagery, instead of a "no data" picture.
const tileUrl = (z: number, x: number, y: number) =>
  `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}?blankTile=false`;
const MAX_ZOOM = 19;
const CONCURRENCY = 16;
const UPLOADS_PER_FRAME = 8;
const UPDATE_MS = 100;
const PX = 256;
/** Window size in map tiles. Must match HD_WIN in terrainMaterial.ts. */
const WIN = 8;
/** Most zoom levels kept at once. Must match HD_LEVELS in terrainMaterial.ts. */
export const MAX_LEVELS = 12;

type Bounds = [number, number, number, number];

/** Terrain (local x/z) to map-tile coordinates at the base zoom, as quadratics [1, X, Z, X², XZ, Z²]. */
export interface HdMapping {
  cu: number[];
  cv: number[];
  /** Normalisation: X = (x - cx) / s, Z = (z - cz) / s. */
  norm: THREE.Vector3;
}

export interface HdUniforms {
  hdTiles: THREE.IUniform<THREE.Texture | null>;
  hdPages: THREE.IUniform<THREE.Texture | null>;
  hdWin: THREE.IUniform<THREE.Vector2[]>;
  hdMax: THREE.IUniform<number>;
}

/** UTM (WGS84 or ETRS89; they differ by under 1 m) to lon/lat. */
function toLonLat(epsg: number): (e: number, n: number) => [number, number] {
  const zone = epsg % 100;
  const south = Math.floor(epsg / 100) === 327;
  const conv = proj4(`+proj=utm +zone=${zone}${south ? ' +south' : ''} +datum=WGS84 +units=m +no_defs`, 'EPSG:4326');
  return (e, n) => conv.forward([e, n]) as [number, number];
}

/** Web Mercator position as a fraction of the world, 0..1 from the north-west corner. */
function mercator([lon, lat]: [number, number]): [number, number] {
  const phi = (lat * Math.PI) / 180;
  return [(lon + 180) / 360, (1 - Math.log(Math.tan(phi) + 1 / Math.cos(phi)) / Math.PI) / 2];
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

/** One cell of a level's window: which map tile it should show, and how far along that is. */
interface Slot { x: number; y: number; state: 'empty' | 'loading' | 'ready'; abort?: AbortController }
const wrap = (v: number) => ((v % WIN) + WIN) % WIN;

export class HdImagery {
  readonly mappings: HdMapping[];
  private readonly ll: (e: number, n: number) => [number, number];
  private readonly baseZoom: number;
  private readonly levels: number;
  /** Map tile at the base zoom that all coordinates are relative to (keeps them small). */
  private readonly base: [number, number];
  /** Terrain tile extents in base-zoom map-tile units: [x0, y0, x1, y1]. */
  private readonly extents: Bounds[];
  /** Ground size of one pixel at the base zoom, metres. */
  private readonly baseMpp: number;
  private readonly slots: Slot[][];
  private readonly tiles: THREE.DataArrayTexture;
  private readonly pages: THREE.DataTexture;
  private readonly pageData: Uint8Array<ArrayBuffer>;
  private readonly missing = new Set<string>();
  private readonly uploads: { level: number; slot: Slot; bitmap: ImageBitmap }[] = [];
  private queue: { level: number; slot: Slot }[] = [];
  private active = 0;
  private lastUpdate = -Infinity;

  /** bounds: UTM extent of each terrain tile; origin: local origin (scene x = E - ox, z = oy - N). */
  constructor(private readonly renderer: THREE.WebGLRenderer, private readonly uniforms: HdUniforms,
              epsg: number, bounds: Bounds[], private readonly origin: [number, number]) {
    this.ll = toLonLat(epsg);
    const world = bounds.map(([x0, y0, x1, y1]) => {
      const c = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]].map(([e, n]) => mercator(this.ll(e, n)));
      const xs = c.map((p) => p[0]), ys = c.map((p) => p[1]);
      return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] as Bounds;
    });
    const wx0 = Math.min(...world.map((b) => b[0])), wy0 = Math.min(...world.map((b) => b[1]));
    const span = Math.max(Math.max(...world.map((b) => b[2])) - wx0, Math.max(...world.map((b) => b[3])) - wy0);
    // Base level: the sharpest zoom where one window holds the whole terrain, wherever the camera is.
    this.baseZoom = Math.max(0, Math.min(MAX_ZOOM, Math.floor(Math.log2((WIN - 1) / span))));
    this.levels = Math.min(MAX_LEVELS, MAX_ZOOM - this.baseZoom + 1);
    const size = 2 ** this.baseZoom;
    this.base = [Math.floor(wx0 * size), Math.floor(wy0 * size)];
    this.extents = world.map((b) => b.map((v, i) => v * size - this.base[i % 2]) as Bounds);
    this.mappings = bounds.map((b) => this.fit(b));
    const lat = this.ll(origin[0], origin[1])[1];
    this.baseMpp = (156543.034 * Math.cos((lat * Math.PI) / 180)) / size;

    this.slots = Array.from({ length: this.levels }, () =>
      Array.from({ length: WIN * WIN }, () => ({ x: NaN, y: NaN, state: 'empty' as const })));

    this.tiles = new THREE.DataArrayTexture(null, WIN * PX, WIN * PX, this.levels);
    this.tiles.source.dataReady = false; // allocate only; map tiles are copied in one by one
    this.tiles.colorSpace = THREE.SRGBColorSpace;
    this.tiles.minFilter = this.tiles.magFilter = THREE.LinearFilter;
    this.tiles.needsUpdate = true;
    this.pageData = new Uint8Array(WIN * WIN * this.levels);
    this.pages = new THREE.DataTexture(this.pageData, WIN, WIN * this.levels, THREE.RedFormat);
    this.pages.needsUpdate = true;

    uniforms.hdTiles.value = this.tiles;
    uniforms.hdPages.value = this.pages;
    uniforms.hdMax.value = this.levels - 1;
  }

  /** UTM to map-tile units at the base zoom, relative to `base`. */
  private toBase(e: number, n: number): [number, number] {
    const [x, y] = mercator(this.ll(e, n)), size = 2 ** this.baseZoom;
    return [x * size - this.base[0], y * size - this.base[1]];
  }

  private fit([x0, y0, x1, y1]: Bounds): HdMapping {
    const cx = (x0 + x1) / 2 - this.origin[0], cz = this.origin[1] - (y0 + y1) / 2, s = (x1 - x0) / 2;
    const us: [number, number, number][] = [], vs: [number, number, number][] = [];
    for (let i = 0; i <= 8; i++) for (let j = 0; j <= 8; j++) {
      const X = i / 4 - 1, Z = j / 4 - 1;
      const [u, v] = this.toBase(this.origin[0] + cx + X * s, this.origin[1] - cz - Z * s);
      us.push([X, Z, u]);
      vs.push([X, Z, v]);
    }
    return { cu: fitQuadratic(us), cv: fitQuadratic(vs), norm: new THREE.Vector3(cx, cz, s) };
  }

  /**
   * Call every frame. distance: metres from the camera to the nearest terrain;
   * pixelAngle: size of one screen pixel at 1 m distance.
   */
  update(camera: THREE.Camera, distance: number, pixelAngle: number) {
    this.upload();
    const now = performance.now();
    if (now - this.lastUpdate < UPDATE_MS) return;
    this.lastUpdate = now;

    // Levels sharper than the screen can show (even for the nearest terrain) are not loaded.
    const needed = Math.max(distance, 1) * pixelAngle;
    const finest = Math.min(this.levels - 1, Math.max(0, Math.ceil(Math.log2(this.baseMpp / needed) + 0.35)));
    const dir = camera.getWorldDirection(new THREE.Vector3());
    const queue: { level: number; slot: Slot; d: number }[] = [];

    for (let l = 0; l < this.levels; l++) {
      const k = 2 ** l;
      // Shift each window ahead of the camera when looking towards the horizon.
      const ahead = (0.5 * WIN * PX * this.baseMpp) / k * 0.6;
      const c = this.toBase(this.origin[0] + camera.position.x + dir.x * ahead,
                            this.origin[1] - camera.position.z - dir.z * ahead);
      const win = [0, 1].map((i) => {
        const lo = Math.floor(Math.min(...this.extents.map((b) => b[i])) * k);
        const hi = Math.floor(Math.max(...this.extents.map((b) => b[i + 2])) * k);
        return Math.max(lo, Math.min(Math.round(c[i] * k) - WIN / 2, hi - WIN + 1));
      });
      this.uniforms.hdWin.value[l].set(win[0], win[1]);

      for (let y = win[1]; y < win[1] + WIN; y++) for (let x = win[0]; x < win[0] + WIN; x++) {
        const i = wrap(y) * WIN + wrap(x), slot = this.slots[l][i];
        if (slot.x !== x || slot.y !== y) {
          slot.abort?.abort();
          this.slots[l][i] = { x, y, state: 'empty' }; // a new object: late results for the old one are ignored
          this.setPage(l, i, 0);
        }
        const s = this.slots[l][i];
        if (l > finest) { s.abort?.abort(); continue; }
        if (s.state !== 'empty' || !this.hasTerrain(x / k, y / k, 1 / k) || this.isMissing(l, x, y)) continue;
        queue.push({ level: l, slot: s, d: Math.hypot(x + 0.5 - c[0] * k, y + 0.5 - c[1] * k) });
      }
    }
    // Coarse levels first (they cover everything quickly), then from the middle outwards.
    this.queue = queue.sort((a, b) => a.level - b.level || a.d - b.d);
    this.pump();
  }

  private hasTerrain(x: number, y: number, size: number) {
    return this.extents.some((b) => x < b[2] && x + size > b[0] && y < b[3] && y + size > b[1]);
  }

  /** Known to have no imagery, at this zoom or a coarser one. */
  private isMissing(l: number, x: number, y: number) {
    if (!this.missing.size) return false;
    for (let up = 0; up <= l; up++) if (this.missing.has(`${l - up}/${x >> up}/${y >> up}`)) return true;
    return false;
  }

  private setPage(level: number, i: number, value: number) {
    const p = level * WIN * WIN + i;
    if (this.pageData[p] === value) return;
    this.pageData[p] = value;
    this.pages.needsUpdate = true;
  }

  private pump() {
    while (this.active < CONCURRENCY && this.queue.length) {
      const { level, slot } = this.queue.shift()!;
      if (slot.state === 'empty') void this.fetchTile(level, slot);
    }
  }

  private async fetchTile(level: number, slot: Slot) {
    const abort = new AbortController();
    slot.abort = abort;
    slot.state = 'loading';
    this.active++;
    try {
      const k = 2 ** level;
      const r = await fetch(tileUrl(this.baseZoom + level, this.base[0] * k + slot.x, this.base[1] * k + slot.y),
                            { signal: abort.signal });
      if (!r.ok) throw new Error(String(r.status));
      const bitmap = await createImageBitmap(await r.blob());
      if (abort.signal.aborted) { bitmap.close(); slot.state = 'empty'; } else this.uploads.push({ level, slot, bitmap });
    } catch {
      slot.state = 'empty';
      if (!abort.signal.aborted) {
        // Usually "no imagery here" (404). Could also be a network hiccup, so try again after a while.
        const key = `${level}/${slot.x}/${slot.y}`;
        this.missing.add(key);
        setTimeout(() => this.missing.delete(key), 120_000);
      }
    } finally {
      slot.abort = undefined;
      this.active--;
      this.pump();
    }
  }

  /** Copy decoded map tiles to the GPU, a few per frame so the view stays smooth. */
  private upload() {
    for (let n = 0; n < UPLOADS_PER_FRAME && this.uploads.length; n++) {
      const { level, slot, bitmap } = this.uploads.shift()!;
      const i = wrap(slot.y) * WIN + wrap(slot.x);
      if (this.slots[level][i] === slot) {
        const src = new THREE.Texture(bitmap);
        this.renderer.copyTextureToTexture(src, this.tiles, null, new THREE.Vector3(wrap(slot.x) * PX, wrap(slot.y) * PX, level));
        slot.state = 'ready';
        this.setPage(level, i, 255);
      }
      bitmap.close();
    }
  }

  /** Map tiles still to come, and the sharpest pixel size on the ground (m) loaded right now. */
  get status(): { pending: number; mpp: number | null } {
    let best = -1;
    this.slots.forEach((s, l) => { if (s.some((t) => t.state === 'ready')) best = l; });
    return { pending: this.queue.length + this.active + this.uploads.length, mpp: best < 0 ? null : this.baseMpp / 2 ** best };
  }

  /** Stop loading (what is already loaded is kept for when it is switched on again). */
  pause() {
    this.queue = [];
    this.slots.flat().forEach((s) => s.abort?.abort());
  }

  dispose() {
    this.pause();
    this.uploads.forEach((u) => u.bitmap.close());
    this.uploads.length = 0;
    this.uniforms.hdTiles.value = null;
    this.uniforms.hdPages.value = null;
    this.tiles.dispose();
    this.pages.dispose();
  }
}
