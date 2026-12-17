/**
 * Terrain shader for the 3D viewer.
 *
 * - Colour: Sentinel-2 texture, or high-resolution imagery streamed around the camera
 *   (hdImagery.ts), with adjustable brightness/saturation.
 * - Shading: per-pixel lighting from a normal map baked from the elevation data at up to
 *   2048 px per tile, so relief stays crisp even where the mesh LOD is coarse.
 *   The satellite image already contains real shadows; "shade" blends extra relief on top.
 * - Detail: procedural noise near the camera (fades out with distance), stronger on steep
 *   slopes. It makes close-ups less blurry, but the detail is synthetic, not real. Not used
 *   on high-resolution imagery, which has real detail.
 */
import * as THREE from 'three';
import { MAX_LEVELS, type HdMapping, type HdUniforms } from './hdImagery';

export interface TerrainUniforms extends HdUniforms {
  [name: string]: THREE.IUniform;
  sunDir: THREE.IUniform<THREE.Vector3>;
  exag: THREE.IUniform<number>;
  shade: THREE.IUniform<number>;
  ambient: THREE.IUniform<number>;
  detail: THREE.IUniform<number>;
  brightness: THREE.IUniform<number>;
  saturation: THREE.IUniform<number>;
  /** 1 = high-resolution imagery (where it has loaded), 0 = Sentinel-2. */
  useHd: THREE.IUniform<number>;
}

/** Uniforms shared by every chunk, so one slider change updates the whole terrain. */
export function sharedUniforms(): TerrainUniforms {
  return {
    ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
    sunDir: { value: new THREE.Vector3() },
    exag: { value: 1.5 },
    shade: { value: 0.7 },
    ambient: { value: 0.35 },
    detail: { value: 0.5 },
    brightness: { value: 1.0 },
    saturation: { value: 1.0 },
    useHd: { value: 0 },
    hdTiles: { value: null },
    hdPages: { value: null },
    hdWin: { value: Array.from({ length: MAX_LEVELS }, () => new THREE.Vector2()) },
    hdMax: { value: 0 },
  } as TerrainUniforms;
}

export function setSun(u: TerrainUniforms, azimuthDeg: number, elevationDeg: number) {
  const az = THREE.MathUtils.degToRad(azimuthDeg), el = THREE.MathUtils.degToRad(elevationDeg);
  // Scene axes: x = east, y = up, z = south. Azimuth is clockwise from north.
  u.sunDir.value.set(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el)).normalize();
}

const vertexShader = /* glsl */ `
  #include <common>
  #include <fog_pars_vertex>
  varying vec2 vUv;
  varying vec3 vWorld;
  void main() {
    vUv = uv;
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorld = wp.xyz;
    vec4 mvPosition = viewMatrix * wp;
    gl_Position = projectionMatrix * mvPosition;
    #include <fog_vertex>
  }
`;

const fragmentShader = /* glsl */ `
  #define HD_LEVELS ${MAX_LEVELS}
  #define HD_WIN 8.0
  #include <common>
  #include <fog_pars_fragment>
  uniform sampler2D map;
  uniform sampler2D normalMap;
  uniform vec3 sunDir;
  uniform float exag, shade, ambient, detail, brightness, saturation, useHd;
  uniform sampler2DArray hdTiles; // one layer per zoom level, 8x8 map tiles each
  uniform sampler2D hdPages;      // which of those map tiles have loaded
  uniform vec2 hdWin[HD_LEVELS];  // first map tile of each level's window
  uniform int hdMax;
  uniform vec3 hdNorm;            // cx, cz, scale
  uniform vec3 hdU0, hdU1, hdV0, hdV1; // quadratic coefficients: [1, X, Z], [X², XZ, Z²]
  uniform vec3 tint;
  varying vec2 vUv;
  varying vec3 vWorld;

  float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float vnoise(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash(i), hash(i + vec2(1, 0)), u.x), mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), u.x), u.y);
  }
  float fbm(vec2 p) {
    float s = 0.0, a = 0.5;
    for (int i = 0; i < 4; i++) { s += a * vnoise(p); p *= 2.03; a *= 0.5; }
    return s;
  }

  // m: position in base-zoom map tiles. Returns alpha 0 if this level has nothing loaded there.
  vec4 hdLevel(int level, vec2 m) {
    vec2 t = m * float(1 << level), c = floor(t);
    if (any(lessThan(c, hdWin[level])) || any(greaterThanEqual(c, hdWin[level] + HD_WIN))) return vec4(0.0);
    vec2 slot = mod(c, HD_WIN);
    if (texelFetch(hdPages, ivec2(slot) + ivec2(0, level * int(HD_WIN)), 0).r < 0.5) return vec4(0.0);
    // Stay half a pixel inside the map tile: its neighbour in the texture may be another place.
    vec2 f = clamp(t - c, 0.5 / 256.0, 1.0 - 0.5 / 256.0);
    return vec4(textureLod(hdTiles, vec3((slot + f) / HD_WIN, float(level)), 0.0).rgb, 1.0);
  }
  /** The given level, or the next coarser one that has loaded. */
  vec4 hdFrom(int level, vec2 m) {
    for (int l = level; l >= 0; l--) {
      vec4 s = hdLevel(l, m);
      if (s.a > 0.0) return s;
    }
    return vec4(0.0);
  }
  /** Filtered lookup: blends between zoom levels, and takes two samples along the view at flat angles. */
  vec4 hdSample(vec2 m, vec2 dx, vec2 dy) {
    float lx = length(dx) * 256.0, ly = length(dy) * 256.0;
    vec2 axis = lx > ly ? dx : dy;
    float major = max(max(lx, ly), 1e-9), minor = max(min(lx, ly), major / 2.0);
    float lod = clamp(-log2(minor) + 0.35, 0.0, float(hdMax));
    int lo = int(floor(lod));
    float mixHi = smoothstep(0.3, 0.7, fract(lod));
    int n = int(ceil(major / minor - 0.2));
    vec4 sum = vec4(0.0);
    for (int i = 0; i < n; i++) {
      vec2 p = m + axis * ((float(i) + 0.5) / float(n) - 0.5);
      vec4 s = mixHi < 1.0 ? hdFrom(lo, p) : vec4(0.0);
      if (mixHi > 0.0) s = mix(s, hdFrom(min(lo + 1, hdMax), p), mixHi);
      sum += s;
    }
    return sum / float(n);
  }

  void main() {
    vec3 col = texture2D(map, vUv).rgb;
    float synth = detail;
    if (useHd > 0.5) {
      vec2 P = (vWorld.xz - hdNorm.xy) / hdNorm.z;
      vec3 b0 = vec3(1.0, P.x, P.y), b1 = vec3(P.x * P.x, P.x * P.y, P.y * P.y);
      vec2 m = vec2(dot(hdU0, b0) + dot(hdU1, b1), dot(hdV0, b0) + dot(hdV1, b1));
      vec4 hd = hdSample(m, dFdx(m), dFdy(m));
      col = col * (1.0 - hd.a) + hd.rgb;
      synth = 0.0;
    }

    // Normal map: R = east, G = north, B = up. Apply vertical exaggeration to the slopes.
    vec3 n = texture2D(normalMap, vUv).rgb * 2.0 - 1.0;
    float up = max(n.z, 0.05);
    vec3 N = normalize(vec3(exag * n.x / up, 1.0, -exag * n.y / up)); // world: z points south

    // Lighting relative to flat ground, so flat areas keep their original colour.
    float lit = ambient + (1.0 - ambient) * max(dot(N, sunDir), 0.0);
    float flatLit = ambient + (1.0 - ambient) * max(sunDir.y, 0.05);
    col *= mix(1.0, clamp(lit / flatLit, 0.2, 1.7), shade);

    // Synthetic close-up detail: ~1-30 m noise, fading out between 300 m and 3 km.
    float dist = length(cameraPosition - vWorld);
    float fade = 1.0 - smoothstep(300.0, 3000.0, dist);
    if (synth > 0.0 && fade > 0.0) {
      float steep = smoothstep(0.15, 0.6, 1.0 - N.y);
      float nz = fbm(vWorld.xz / 3.0) * 0.6 + fbm(vWorld.xz / 25.0) * 0.4;
      col *= 1.0 + (nz - 0.5) * synth * fade * mix(0.35, 0.8, steep);
    }

    float lum = dot(col, vec3(0.2126, 0.7152, 0.0722));
    col = mix(vec3(lum), col, saturation) * brightness * tint;

    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #include <fog_fragment>
  }
`;

export function terrainMaterial(shared: TerrainUniforms, map: THREE.Texture, normalMap: THREE.Texture) {
  return new THREE.ShaderMaterial({
    uniforms: {
      ...shared, map: { value: map }, normalMap: { value: normalMap }, tint: { value: new THREE.Color(1, 1, 1) },
      hdNorm: { value: new THREE.Vector3(0, 0, 1) },
      hdU0: { value: new THREE.Vector3() }, hdU1: { value: new THREE.Vector3() },
      hdV0: { value: new THREE.Vector3() }, hdV1: { value: new THREE.Vector3() },
    },
    vertexShader,
    fragmentShader,
    fog: true,
    side: THREE.DoubleSide,
  });
}

/** Tell a chunk's material where its terrain tile lies in the high-resolution imagery. */
export function setHdMapping(material: THREE.ShaderMaterial, { cu, cv, norm }: HdMapping) {
  const u = material.uniforms;
  u.hdNorm.value.copy(norm);
  u.hdU0.value.set(cu[0], cu[1], cu[2]); u.hdU1.value.set(cu[3], cu[4], cu[5]);
  u.hdV0.value.set(cv[0], cv[1], cv[2]); u.hdV1.value.set(cv[3], cv[4], cv[5]);
}
