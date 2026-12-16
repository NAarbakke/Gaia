/**
 * 3D terrain viewer (Three.js / WebGL2) with chunked level of detail (LOD).
 *
 * Every tile keeps its full-resolution heightmap in memory and is split into CHUNKS x CHUNKS
 * square chunks. Each chunk can be meshed at several levels: level 0 uses every height
 * sample, level 1 every 2nd, level 2 every 4th, and so on. Each frame, every chunk picks a
 * level from its distance to the camera, so terrain near the camera is dense and distant
 * terrain is cheap. Neighbouring chunks at different levels would show thin cracks along
 * their shared edge; "skirts" (a strip of triangles hanging down from every chunk edge)
 * hide them. Textures use mipmaps, which is the same idea for imagery.
 */
import * as THREE from 'three';
import { MapControls } from 'three/examples/jsm/controls/MapControls.js';

interface TileMeta {
  tile_id: string; acq: string; epsg: number; bounds: [number, number, number, number];
  size: number; segments: number; step: number; hmin: number; hmax: number;
}

const CHUNKS = 4; // chunks per tile edge
const LOD_TINTS = [0xffffff, 0xff9d9d, 0xffd27a, 0xb5f58c, 0x8cdcf5, 0xb29cff, 0xff8cf0];
const SKY = 0xb9d3ea;

class Chunk {
  readonly meshes: (THREE.Mesh | undefined)[] = [];
  readonly box = new THREE.Box3();
  readonly material: THREE.MeshLambertMaterial;
  level = -1;

  constructor(readonly tile: TerrainTile, readonly r0: number, readonly c0: number, readonly n: number,
              texture: THREE.Texture) {
    this.material = new THREE.MeshLambertMaterial({ map: texture, side: THREE.DoubleSide });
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
  private readonly normals: Float32Array;

  constructor(readonly meta: TileMeta, private readonly heights: Float32Array,
              readonly texture: THREE.Texture, private readonly origin: [number, number]) {
    this.normals = this.computeNormals();
    const n = meta.segments / CHUNKS;
    for (let i = 0; i < CHUNKS; i++) for (let j = 0; j < CHUNKS; j++) {
      this.chunks.push(new Chunk(this, i * n, j * n, n, texture));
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

  /** Full-resolution normals by central differences (the heightmap has a 1-sample border). */
  private computeNormals(): Float32Array {
    const S = this.meta.segments, step2 = 2 * this.meta.step;
    const out = new Float32Array((S + 1) * (S + 1) * 3);
    const v = new THREE.Vector3();
    for (let r = 0; r <= S; r++) {
      for (let c = 0; c <= S; c++) {
        const dx = (this.h(r, c + 1) - this.h(r, c - 1)) / step2;
        const dz = (this.h(r + 1, c) - this.h(r - 1, c)) / step2; // +z points south (down the rows)
        v.set(-dx, 1, -dz).normalize();
        out.set([v.x, v.y, v.z], (r * (S + 1) + c) * 3);
      }
    }
    return out;
  }

  buildMesh(chunk: Chunk, level: number): THREE.Mesh {
    const S = this.meta.segments;
    const stride = 2 ** level, n = chunk.n / stride;
    const grid = (n + 1) * (n + 1);
    const vcount = grid + 4 * n;
    const pos = new Float32Array(vcount * 3), nor = new Float32Array(vcount * 3), uv = new Float32Array(vcount * 2);

    const put = (i: number, R: number, C: number, drop: number) => {
      const p = this.local(R, C);
      pos[i * 3] = p.x;
      pos[i * 3 + 1] = this.h(R, C) - drop;
      pos[i * 3 + 2] = p.z;
      const k = (R * (S + 1) + C) * 3;
      nor[i * 3] = this.normals[k]; nor[i * 3 + 1] = this.normals[k + 1]; nor[i * 3 + 2] = this.normals[k + 2];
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
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.computeBoundingSphere();
    return new THREE.Mesh(geo, chunk.material);
  }

  dispose() {
    this.chunks.forEach((c) => c.dispose());
    this.texture.dispose();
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

  constructor(private readonly container: HTMLElement, private readonly statsEl: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
    container.appendChild(this.renderer.domElement);
    this.scene.background = new THREE.Color(SKY);
    this.scene.add(this.terrain);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x5a5040, 1.6));
    const sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(-1, 1.3, -0.4);
    this.scene.add(sun);

    this.controls = new MapControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.03;
    this.controls.zoomToCursor = true;

    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(container);
  }

  set exaggeration(v: number) { this.terrain.scale.y = v; }

  set wireframe(v: boolean) { this.forEachChunk((c) => (c.material.wireframe = v)); }

  private forEachChunk(fn: (c: Chunk) => void) { this.tiles.forEach((t) => t.chunks.forEach(fn)); }

  private resize() {
    const { clientWidth: w, clientHeight: h } = this.container;
    if (!w || !h) return;
    this.renderer.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  async load(acq: string, tileIds: string[], onProgress: (done: number, total: number) => void) {
    this.clear();
    const metas: TileMeta[] = await Promise.all(
      tileIds.map((id) => fetch(`/files/${id}/${acq}/meta.json`).then((r) => r.json())));
    // Shared local origin (centre of all tiles) keeps float32 vertex coordinates precise.
    const xs = metas.flatMap((m) => [m.bounds[0], m.bounds[2]]), ys = metas.flatMap((m) => [m.bounds[1], m.bounds[3]]);
    const origin: [number, number] = [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...ys) + Math.max(...ys)) / 2];
    this.extent = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));

    const loader = new THREE.TextureLoader();
    const maxAniso = this.renderer.capabilities.getMaxAnisotropy();
    let done = 0;
    await Promise.all(metas.map(async (m) => {
      const base = `/files/${m.tile_id}/${acq}`;
      const [buf, tex] = await Promise.all([
        fetch(`${base}/heightmap.f32`).then((r) => r.arrayBuffer()),
        loader.loadAsync(`${base}/texture.jpg`),
      ]);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = maxAniso;
      const tile = new TerrainTile(m, new Float32Array(buf), tex, origin);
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
  }

  private updateLod() {
    const box = new THREE.Box3();
    const scale = this.terrain.scale.y;
    let nearest = Infinity;
    for (const t of this.tiles) {
      const ref = (t.meta.size / CHUNKS) * this.lodBias; // full detail within one chunk width
      for (const c of t.chunks) {
        box.copy(c.box);
        box.min.y *= scale; box.max.y *= scale;
        const d = box.distanceToPoint(this.camera.position);
        nearest = Math.min(nearest, d);
        // One level coarser per doubling of distance beyond `ref`.
        const level = d < ref ? 0 : Math.min(c.maxLevel, Math.floor(Math.log2(d / ref)) + 1);
        c.setLevel(level, t.group);
        c.material.color.setHex(this.lodColors ? LOD_TINTS[Math.min(level, LOD_TINTS.length - 1)] : 0xffffff);
      }
    }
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
    this.renderer.render(this.scene, this.camera);

    this.frames++;
    const now = performance.now();
    if (now - this.lastFps > 500) {
      const fps = (this.frames * 1000) / (now - this.lastFps);
      this.frames = 0;
      this.lastFps = now;
      const levels = new Map<number, number>();
      this.forEachChunk((c) => levels.set(c.level, (levels.get(c.level) ?? 0) + 1));
      const lv = [...levels].sort((a, b) => a[0] - b[0]).map(([l, n]) => `L${l}:${n}`).join(' ');
      this.statsEl.textContent =
        `${fps.toFixed(0)} fps\n` +
        `${this.renderer.info.render.triangles.toLocaleString()} triangles drawn\n` +
        `${this.tiles.length} tiles × ${CHUNKS * CHUNKS} chunks\n${lv}\n` +
        `L0 = full detail, each level halves it`;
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
    this.tiles.forEach((t) => { this.terrain.remove(t.group); t.dispose(); });
    this.tiles = [];
  }
}
