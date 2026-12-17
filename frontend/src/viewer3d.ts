/**
 * 3D terrain viewer (Three.js / WebGL2) with chunked level of detail (LOD).
 *
 * Every tile keeps its full-resolution heightmap in memory and is split into square chunks
 * (4x4 to 8x8 per tile, depending on its resolution). Each chunk can be meshed at several levels: level 0 uses every height
 * sample, level 1 every 2nd, level 2 every 4th, and so on. Each frame, every chunk picks a
 * level from its distance to the camera, so terrain near the camera is dense and distant
 * terrain is cheap. Neighbouring chunks at different levels would show thin cracks along
 * their shared edge; "skirts" (a strip of triangles hanging down from every chunk edge)
 * hide them. Textures use mipmaps, which is the same idea for imagery.
 */
import * as THREE from 'three';
import { MapControls } from 'three/examples/jsm/controls/MapControls.js';
import { setHdMapping, setSun, sharedUniforms, terrainMaterial, type TerrainUniforms } from './terrainMaterial';
import { HdImagery } from './hdImagery';

interface TileMeta {
  tile_id: string; epsg: number; bounds: [number, number, number, number];
  size: number; segments: number; step: number; hmin: number; hmax: number;
}

/** Chunks per tile edge: ~256 segments each, 4..8 per edge. */
const chunksPerEdge = (segments: number) => Math.min(8, Math.max(4, segments / 256));
const LOD_TINTS = [0xffffff, 0xff9d9d, 0xffd27a, 0xb5f58c, 0x8cdcf5, 0xb29cff, 0xff8cf0];
const SKY = 0xb9d3ea;

/** 1x1 "straight up" normal map, used when a tile has none (flat relief shading). */
function flatNormalMap(): THREE.Texture {
  const t = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
  t.needsUpdate = true;
  return t;
}

/** 1x1 neutral grey, for tiles without built imagery. */
function plainTexture(): THREE.Texture {
  const t = new THREE.DataTexture(new Uint8Array([150, 155, 150, 255]), 1, 1);
  t.needsUpdate = true;
  return t;
}

class Chunk {
  readonly meshes: (THREE.Mesh | undefined)[] = [];
  readonly box = new THREE.Box3();
  readonly material: THREE.ShaderMaterial;
  level = -1;

  constructor(readonly tile: TerrainTile, readonly r0: number, readonly c0: number, readonly n: number,
              material: THREE.ShaderMaterial) {
    this.material = material;
    let lo = Infinity, hi = -Infinity;
    for (let r = r0; r <= r0 + n; r++) for (let c = c0; c <= c0 + n; c++) {
      const h = tile.h(r, c);
      if (h < lo) lo = h;
      if (h > hi) hi = h;
    }
    const a = tile.local(r0, c0), b = tile.local(r0 + n, c0 + n);
    this.box.set(new THREE.Vector3(a.x, lo, a.z), new THREE.Vector3(b.x, hi, b.z));
  }

  get maxLevel() { return Math.max(0, Math.log2(this.n / 4)); }

  setLevel(level: number, group: THREE.Group) {
    if (level === this.level) return;
    if (this.level >= 0) group.remove(this.meshes[this.level]!);
    this.meshes[level] ??= this.tile.buildMesh(this, level);
    group.add(this.meshes[level]!);
    this.level = level;
  }

  dispose() {
    this.meshes.forEach((m) => m?.geometry.dispose());
    this.material.dispose();
  }
}

class TerrainTile {
  readonly group = new THREE.Group();
  readonly chunks: Chunk[] = [];
  readonly chunkSize: number;

  constructor(readonly meta: TileMeta, private readonly heights: Float32Array,
              readonly texture: THREE.Texture, readonly normalMap: THREE.Texture,
              shared: TerrainUniforms, private readonly origin: [number, number]) {
    const k = chunksPerEdge(meta.segments);
    const n = meta.segments / k;
    this.chunkSize = meta.size / k;
    for (let i = 0; i < k; i++) for (let j = 0; j < k; j++) {
      // One material per chunk (they share textures and uniforms) so LOD tints can differ.
      this.chunks.push(new Chunk(this, i * n, j * n, n, terrainMaterial(shared, texture, normalMap)));
    }
  }

  /** Height at mesh vertex (row r from the north edge, column c from the west), 0..segments. */
  h(r: number, c: number): number {
    return this.heights[(r + 1) * (this.meta.segments + 3) + (c + 1)];
  }

  /** Local scene x/z of vertex (r, c). x = east, z = south. */
  local(r: number, c: number) {
    const [x0, , , y1] = this.meta.bounds;
    return { x: x0 + c * this.meta.step - this.origin[0], z: this.origin[1] - (y1 - r * this.meta.step) };
  }

  buildMesh(chunk: Chunk, level: number): THREE.Mesh {
    const S = this.meta.segments;
    const stride = 2 ** level, n = chunk.n / stride;
    const grid = (n + 1) * (n + 1);
    const vcount = grid + 4 * n;
    // No vertex normals: the shader lights the terrain from the normal map.
    const pos = new Float32Array(vcount * 3), uv = new Float32Array(vcount * 2);

    const put = (i: number, R: number, C: number, drop: number) => {
      const p = this.local(R, C);
      pos[i * 3] = p.x;
      pos[i * 3 + 1] = this.h(R, C) - drop;
      pos[i * 3 + 2] = p.z;
      uv[i * 2] = C / S; uv[i * 2 + 1] = 1 - R / S;
    };
    const R = (r: number) => chunk.r0 + r * stride, C = (c: number) => chunk.c0 + c * stride;

    for (let r = 0; r <= n; r++) for (let c = 0; c <= n; c++) put(r * (n + 1) + c, R(r), C(c), 0);

    const idx = new Uint32Array(6 * n * n + 6 * 4 * n);
    let q = 0;
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        const a = r * (n + 1) + c, b = a + n + 1;
        idx.set([a, b, a + 1, a + 1, b, b + 1], q);
        q += 6;
      }
    }

    // Skirt: walk the perimeter, add a vertex below each edge vertex, stitch a strip.
    const perim: [number, number][] = [];
    for (let c = 0; c < n; c++) perim.push([0, c]);
    for (let r = 0; r < n; r++) perim.push([r, n]);
    for (let c = n; c > 0; c--) perim.push([n, c]);
    for (let r = n; r > 0; r--) perim.push([r, 0]);
    const depth = stride * this.meta.step + 50;
    perim.forEach(([r, c], k) => put(grid + k, R(r), C(c), depth));
    for (let k = 0; k < perim.length; k++) {
      const k2 = (k + 1) % perim.length;
      const p = perim[k][0] * (n + 1) + perim[k][1], p2 = perim[k2][0] * (n + 1) + perim[k2][1];
      idx.set([p, grid + k, p2, p2, grid + k, grid + k2], q);
      q += 6;
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.computeBoundingSphere();
    return new THREE.Mesh(geo, chunk.material);
  }

  dispose() {
    this.chunks.forEach((c) => c.dispose());
    this.texture.dispose();
    this.normalMap.dispose();
  }
}

export class TerrainViewer {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(50, 1, 5, 1e6);
  private controls: MapControls;
  private terrain = new THREE.Group();
  private tiles: TerrainTile[] = [];
  private extent = 10000;
  private running = false;
  private frames = 0;
  private lastFps = performance.now();
  private resizeObs: ResizeObserver;

  lodBias = 1;
  lodColors = false;
  /** Lighting, detail and colour controls shared by all terrain chunks. */
  readonly uniforms = sharedUniforms();

  constructor(private readonly container: HTMLElement, private readonly statsEl: HTMLElement) {
    // Transparent canvas: the sky gradient is CSS on the container (see updateHorizon).
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    container.appendChild(this.renderer.domElement);
    this.scene.add(this.terrain);
    setSun(this.uniforms, 225, 35); // from the south-west, 35 degrees up

    this.controls = new MapControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.03;
    this.controls.zoomToCursor = true;

    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(container);
  }

  private horizonPct = -1;
  private readonly hv = new THREE.Vector3();
  /** Tell the CSS sky gradient where the horizon is on screen, so it meets the fog colour there. */
  private updateHorizon() {
    const cam = this.camera, v = this.hv;
    cam.getWorldDirection(v);
    v.y = 0;
    if (v.lengthSq() < 1e-6) v.set(0, 0, -1);
    v.normalize().multiplyScalar(cam.far * 0.5).add(cam.position);
    v.project(cam);
    const pct = Math.round(Math.min(Math.max((1 - v.y) * 50, -50), 150) * 2) / 2;
    if (pct !== this.horizonPct) {
      this.horizonPct = pct;
      this.container.style.setProperty('--horizon', `${pct}%`);
    }
  }

  private origin: [number, number] = [0, 0];

  private hd?: HdImagery;

  /**
   * Switch between Sentinel-2 and high-resolution imagery (Esri World Imagery, view only),
   * which then streams in around the camera as it moves.
   */
  setHdImagery(on: boolean) {
    this.uniforms.useHd.value = on ? 1 : 0;
    if (!on) { this.hd?.pause(); return; }
    if (this.hd || !this.tiles.length) return;
    this.hd = new HdImagery(this.renderer, this.uniforms, this.tiles[0].meta.epsg,
                            this.tiles.map((t) => t.meta.bounds), this.origin);
    this.tiles.forEach((t, i) => t.chunks.forEach((c) => setHdMapping(c.material, this.hd!.mappings[i])));
  }

  /** Loading state of the high-resolution imagery, or null when it is off. */
  get hdStatus() { return this.uniforms.useHd.value && this.hd ? this.hd.status : null; }

  /** Height of the camera above the ground below it, or null when it is not over a tile. */
  private heightAboveGround(): number | null {
    const { x, y, z } = this.camera.position;
    const e = x + this.origin[0], n = this.origin[1] - z;
    for (const t of this.tiles) {
      const [x0, y0, x1, y1] = t.meta.bounds, step = t.meta.step;
      if (e >= x0 && e < x1 && n > y0 && n <= y1) {
        return y - t.h(Math.floor((y1 - n) / step), Math.floor((e - x0) / step)) * this.terrain.scale.y;
      }
    }
    return null;
  }

  set exaggeration(v: number) { this.terrain.scale.y = v; this.uniforms.exag.value = v; }

  setSun(azimuthDeg: number, elevationDeg: number) { setSun(this.uniforms, azimuthDeg, elevationDeg); }

  set wireframe(v: boolean) { this.forEachChunk((c) => (c.material.wireframe = v)); }

  private forEachChunk(fn: (c: Chunk) => void) { this.tiles.forEach((t) => t.chunks.forEach(fn)); }

  private resize() {
    const { clientWidth: w, clientHeight: h } = this.container;
    if (!w || !h) return;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  /**
   * Loads tiles. acq: the Sentinel-2 scene, or null for elevation only (plain grey until
   * high-res imagery is switched on). Returns problems (tiles skipped, missing normal maps) for the caller to show.
   */
  async load(acq: string | null, elevKey: string, tileIds: string[],
             onProgress: (done: number, total: number) => void): Promise<string[]> {
    this.clear();
    const problems: string[] = [];
    const fetched = await Promise.all(tileIds.map(async (id) => {
      const r = await fetch(`/files/${id}/elev/${elevKey}/elevation.json`);
      if (r.ok) return (await r.json()) as TileMeta;
      problems.push(`${id}: no ${elevKey} elevation (build it first)`);
      return null;
    }));
    const metas = fetched.filter((m): m is TileMeta => m !== null);
    if (!metas.length) throw new Error(`Nothing to show. ${problems.join('; ')}`);
    // Shared local origin (centre of all tiles) keeps float32 vertex coordinates precise.
    const xs = metas.flatMap((m) => [m.bounds[0], m.bounds[2]]), ys = metas.flatMap((m) => [m.bounds[1], m.bounds[3]]);
    const origin: [number, number] = [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
    this.extent = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
    this.origin = origin;

    const loader = new THREE.TextureLoader();
    const maxAniso = this.renderer.capabilities.getMaxAnisotropy();
    let done = 0;
    await Promise.all(metas.map(async (m) => {
      const elev = `/files/${m.tile_id}/elev/${elevKey}`;
      let buf: ArrayBuffer, tex: THREE.Texture, nrm: THREE.Texture;
      try {
        [buf, tex] = await Promise.all([
          fetch(`${elev}/heightmap.f32`).then((r) => { if (!r.ok) throw new Error('heightmap'); return r.arrayBuffer(); }),
          acq ? loader.loadAsync(`/files/${m.tile_id}/${acq}/texture.jpg`) : plainTexture(),
        ]);
      } catch {
        problems.push(`${m.tile_id}: missing files, skipped (rebuild it)`);
        return;
      }
      nrm = await loader.loadAsync(`${elev}/normalmap_view.jpg`).catch(() => {
        problems.push(`${m.tile_id}: no normal map, flat shading (click Build to add it)`);
        return flatNormalMap();
      });
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = maxAniso;
      nrm.colorSpace = THREE.NoColorSpace; // data, not colour
      nrm.anisotropy = maxAniso;
      const tile = new TerrainTile(m, new Float32Array(buf), tex, nrm, this.uniforms, origin);
      this.tiles.push(tile);
      this.terrain.add(tile.group);
      onProgress(++done, metas.length);
    }));

    const extent = this.extent;
    const hmax = Math.max(...metas.map((m) => m.hmax));
    this.scene.fog = new THREE.Fog(SKY, extent * 2, extent * 8);
    this.camera.position.set(0, hmax + extent * 0.6, extent * 0.75);
    this.controls.target.set(0, 0, 0);
    this.controls.maxDistance = extent * 5;
    this.controls.update();
    this.resize();
    this.start();
    return problems;
  }

  private nearest = 0;

  private updateLod() {
    const box = new THREE.Box3();
    const scale = this.terrain.scale.y;
    let nearest = Infinity;
    for (const t of this.tiles) {
      const ref = t.chunkSize * this.lodBias; // full detail within one chunk width
      for (const c of t.chunks) {
        box.copy(c.box);
        box.min.y *= scale; box.max.y *= scale;
        const d = box.distanceToPoint(this.camera.position);
        nearest = Math.min(nearest, d);
        // One level coarser per doubling of distance beyond `ref`.
        const level = d < ref ? 0 : Math.min(c.maxLevel, Math.floor(Math.log2(d / ref)) + 1);
        c.setLevel(level, t.group);
        c.meshes[level]!.renderOrder = d; // nearest first, so the GPU can skip hidden pixels
        c.material.uniforms.tint.value.setHex(this.lodColors ? LOD_TINTS[Math.min(level, LOD_TINTS.length - 1)] : 0xffffff);
      }
    }
    this.nearest = nearest;
    // Tight near/far planes keep depth precision without a (slow) logarithmic depth buffer.
    const near = Math.max(1, Math.min(nearest, this.camera.position.distanceTo(this.controls.target)) * 0.1);
    const far = this.camera.position.length() + this.extent * 10;
    if (Math.abs(near - this.camera.near) > near * 0.2 || far !== this.camera.far) {
      this.camera.near = near;
      this.camera.far = far;
      this.camera.updateProjectionMatrix();
    }
  }

  private loop = () => {
    if (!this.running) return;
    requestAnimationFrame(this.loop);
    this.controls.update();
    this.updateLod();
    this.updateHorizon();
    if (this.hd && this.uniforms.useHd.value) {
      // Chunk boxes are coarse, so use the height above ground too when the camera is inside one.
      const distance = Math.max(this.nearest, 0.5 * (this.heightAboveGround() ?? 0));
      const pixelAngle = (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2))) / this.renderer.domElement.height;
      this.hd.update(this.camera, distance, pixelAngle);
    }
    this.renderer.render(this.scene, this.camera);

    this.frames++;
    const now = performance.now();
    if (now - this.lastFps > 500) {
      const fps = (this.frames * 1000) / (now - this.lastFps);
      this.frames = 0;
      this.lastFps = now;
      const hd = this.hdStatus;
      const lines = [`${fps.toFixed(0)} fps`];
      if (hd) lines.push(hd.mpp === null ? 'Imagery loading…' : `Imagery ${hd.mpp.toFixed(hd.mpp < 1 ? 2 : 1)} m/px${hd.pending ? ', loading…' : ''}`);
      if (this.lodColors) {
        const levels = new Map<number, number>();
        this.forEachChunk((c) => levels.set(c.level, (levels.get(c.level) ?? 0) + 1));
        lines.push(`${this.renderer.info.render.triangles.toLocaleString()} triangles`,
                   [...levels].sort((a, b) => a[0] - b[0]).map(([l, n]) => `L${l}:${n}`).join(' '));
      }
      this.statsEl.textContent = lines.join('\n');
    }
  };

  private start() {
    if (this.running) return;
    this.running = true;
    this.loop();
  }

  stop() { this.running = false; }

  clear() {
    this.stop();
    this.hd?.dispose();
    this.hd = undefined;
    this.tiles.forEach((t) => { this.terrain.remove(t.group); t.dispose(); });
    this.tiles = [];
  }
}
