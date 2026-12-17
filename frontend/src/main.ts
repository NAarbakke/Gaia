import * as maplibregl from 'maplibre-gl';
import { ESRI_ATTRIBUTION } from './hdImagery';
import type { GeoJSONSource, MapMouseEvent } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';
import { api, NO_IMAGERY, type Acquisition, type ElevationSource, type FC, type Geometry, type GridResp, type Profile } from './api';
import { destroyProfileChart, showProfileChart } from './profile';
import { TerrainViewer } from './viewer3d';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const EMPTY: FC = { type: 'FeatureCollection', features: [] };

// ---------- state ----------
let region: { name: string; geometry: Geometry } | null = null;
let grid: GridResp | null = null;
const selected = new Set<string>();
let built = new Set<string>();
/** The chosen imagery: a Sentinel-2 scene, or { key: NO_IMAGERY } for elevation + streamed high-res only. */
let acq: Pick<Acquisition, 'key'> | null = null;
const noScene = () => acq?.key === NO_IMAGERY;
let mode: 'idle' | 'rect' | 'profile' = 'idle';
let profilePts: [number, number][] = [];
let profile: Profile | null = null;
let viewer: TerrainViewer | null = null;
let countries: FC = EMPTY;
let elevSources: Record<string, ElevationSource> = {};

const elevSource = () => $<HTMLSelectElement>('elev-source').value;
const elevRes = () => Number($<HTMLSelectElement>('elev-res').value);
/** Must match backend build.elev_key(): "<source>_<res>m". */
const elevKey = () => `${elevSource()}_${elevRes()}m`;

const status = (msg = '', error = false) => {
  $('status').textContent = msg;
  $('status').classList.toggle('error', error);
};
async function guard(fn: () => Promise<void>) {
  try { status(''); await fn(); } catch (e) { status(String((e as Error).message ?? e), true); }
}

// ---------- map ----------
const BASEMAPS = [['light', 'Light'], ['osm', 'OSM'], ['satellite', 'Satellite']] as const;
const map = new maplibregl.Map({
  container: 'map',
  style: {
    version: 8,
    // Sky for the tilted 3D map, same colours as the 3D viewer.
    sky: { 'sky-color': '#5f93cf', 'horizon-color': '#b9d3ea', 'fog-color': '#b9d3ea',
           'sky-horizon-blend': 0.6, 'horizon-fog-blend': 0.8, 'fog-ground-blend': 0.9 },
    sources: {
      light: {
        type: 'raster', tileSize: 256, maxzoom: 16,
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}'],
        attribution: 'Basemap © Esri, HERE, Garmin, © OpenStreetMap contributors · Copernicus Sentinel-2 & DEM (ESA)',
      },
      'light-labels': {
        type: 'raster', tileSize: 256, maxzoom: 16,
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Reference/MapServer/tile/{z}/{y}/{x}'],
      },
      osm: {
        type: 'raster', tileSize: 256, maxzoom: 19,
        tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
        attribution: '© OpenStreetMap contributors · Copernicus Sentinel-2 & DEM (ESA)',
      },
      // Global elevation (Mapzen/Tilezen terrain tiles on AWS Open Data, no key), for the
      // elevation overlay and 3D terrain on the map. Two sources, as MapLibre recommends.
      dem: {
        type: 'raster-dem', tileSize: 256, maxzoom: 15, encoding: 'terrarium',
        tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'],
        attribution: 'Elevation: Tilezen terrain tiles (AWS Open Data)',
      },
      'dem-3d': {
        type: 'raster-dem', tileSize: 256, maxzoom: 15, encoding: 'terrarium',
        tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'],
      },
      satellite: {
        type: 'raster', tileSize: 256, maxzoom: 19,
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
        attribution: 'Imagery © Esri, Maxar, Earthstar Geographics · Copernicus Sentinel-2 & DEM (ESA)',
      },
    },
    layers: [
      ...[...BASEMAPS.map(([id]) => id), 'light-labels'].map((id) => ({
        id, type: 'raster' as const, source: id,
        layout: { visibility: id.startsWith('light') ? 'visible' as const : 'none' as const },
      })),
      // Elevation overlay (off by default): hypsometric colours plus hillshade. Sea (0 m) stays clear.
      {
        id: 'elev-relief', type: 'color-relief' as const, source: 'dem', layout: { visibility: 'none' as const },
        paint: {
          'color-relief-opacity': 0.5,
          'color-relief-color': ['interpolate', ['linear'], ['elevation'],
            0, 'rgba(0,0,0,0)', 1, '#1a9850', 200, '#91cf60', 500, '#d9ef8b', 900, '#fee08b',
            1300, '#fc8d59', 1800, '#d73027', 2400, '#f7f7f7'],
        },
      },
      {
        id: 'elev-hillshade', type: 'hillshade' as const, source: 'dem', layout: { visibility: 'none' as const },
        paint: { 'hillshade-exaggeration': 0.55, 'hillshade-shadow-color': '#1f2937', 'hillshade-highlight-color': '#ffffff' },
      },
    ],
  },
  center: [12, 63],
  zoom: 3.5,
  boxZoom: false,
});
map.addControl(new maplibregl.NavigationControl(), 'top-right');
map.addControl({
  onAdd() {
    const el = document.createElement('div');
    el.className = 'maplibregl-ctrl maplibregl-ctrl-group basemaps';
    for (const [id, label] of BASEMAPS) {
      const b = document.createElement('button');
      b.textContent = label;
      b.classList.toggle('on', id === 'light');
      b.onclick = () => {
        for (const [other] of BASEMAPS) map.setLayoutProperty(other, 'visibility', other === id ? 'visible' : 'none');
        map.setLayoutProperty('light-labels', 'visibility', id === 'light' ? 'visible' : 'none');
        el.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
      };
      el.appendChild(b);
    }
    const sep = document.createElement('span');
    sep.className = 'sep';
    el.appendChild(sep);
    const elev = document.createElement('button');
    elev.textContent = 'Elevation';
    elev.title = 'Colour relief and hillshade (global 30 m-ish terrain tiles)';
    elev.onclick = () => {
      const on = !elev.classList.contains('on');
      elev.classList.toggle('on', on);
      for (const id of ['elev-relief', 'elev-hillshade']) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
      $('elev-legend').hidden = !on;
    };
    const terrain = document.createElement('button');
    terrain.textContent = '3D';
    terrain.title = 'Tilt the map over 3D terrain (right-drag or Ctrl+drag to rotate and tilt)';
    terrain.onclick = () => {
      const on = !terrain.classList.contains('on');
      terrain.classList.toggle('on', on);
      map.setTerrain(on ? { source: 'dem-3d', exaggeration: 1.5 } : null);
      map.easeTo({ pitch: on ? 60 : 0, duration: 800 });
    };
    el.append(elev, terrain);
    return el;
  },
  onRemove() {},
}, 'top-left');
map.addControl(new maplibregl.ScaleControl(), 'bottom-right');

const src = (id: string) => map.getSource(id) as GeoJSONSource;

map.on('load', async () => {
  for (const id of ['countries', 'region', 'footprint', 'rect', 'profile', 'profile-pt']) {
    map.addSource(id, { type: 'geojson', data: EMPTY });
  }
  map.addSource('grid', { type: 'geojson', data: EMPTY, promoteId: 'id' });

  map.addLayer({ id: 'countries-fill', type: 'fill', source: 'countries', paint: { 'fill-color': '#000', 'fill-opacity': 0 } });
  map.addLayer({ id: 'countries-line', type: 'line', source: 'countries', paint: { 'line-color': '#556', 'line-width': 0.5, 'line-opacity': 0.5 } });
  map.addLayer({ id: 'region-line', type: 'line', source: 'region', paint: { 'line-color': '#2563eb', 'line-width': 2 } });
  map.addLayer({
    id: 'grid-fill', type: 'fill', source: 'grid',
    paint: {
      'fill-color': ['case', ['boolean', ['feature-state', 'selected'], false], '#2563eb',
                     ['boolean', ['feature-state', 'built'], false], '#16a34a', '#ffffff'],
      'fill-opacity': ['case', ['boolean', ['feature-state', 'selected'], false], 0.45,
                       ['boolean', ['feature-state', 'built'], false], 0.4, 0.08],
    },
  });
  map.addLayer({ id: 'grid-line', type: 'line', source: 'grid', paint: { 'line-color': '#334155', 'line-width': ['interpolate', ['linear'], ['zoom'], 4, 0.3, 9, 1], 'line-opacity': 0.55 } });
  map.addLayer({ id: 'footprint-line', type: 'line', source: 'footprint', paint: { 'line-color': '#ea580c', 'line-width': 2, 'line-dasharray': [2, 2] } });
  map.addLayer({ id: 'rect-fill', type: 'fill', source: 'rect', paint: { 'fill-color': '#2563eb', 'fill-opacity': 0.12 } });
  map.addLayer({ id: 'profile-line', type: 'line', source: 'profile', paint: { 'line-color': '#dc2626', 'line-width': 3 } });
  map.addLayer({ id: 'profile-pt', type: 'circle', source: 'profile-pt', paint: { 'circle-radius': 6, 'circle-color': '#dc2626', 'circle-stroke-color': '#fff', 'circle-stroke-width': 2 } });

  await guard(async () => {
    elevSources = await api.elevationSources();
    const sel = $<HTMLSelectElement>('elev-source');
    sel.innerHTML = Object.entries(elevSources).map(([k, s]) => `<option value="${k}">${s.label}</option>`).join('');
    fillResolutions();
  });
  await guard(async () => {
    status('Loading country borders…');
    countries = await api.countries();
    src('countries').setData(countries);
    status('');
  });
});

// ---------- region ----------
function setRegion(name: string, geometry: Geometry) {
  region = { name, geometry };
  src('region').setData({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry }] });
  $('region-name').textContent = name;
  $<HTMLButtonElement>('btn-grid').disabled = false;
}

$('btn-grid').onclick = () => guard(async () => {
  if (!region) return;
  status('Making grid…');
  grid = await api.grid(region.geometry, Number($<HTMLInputElement>('tile-km').value));
  selected.clear();
  src('grid').setData(grid.geojson);
  $('grid-info').textContent = `${grid.count} tiles of ${grid.tile_size_m / 1000} km · EPSG:${grid.epsg}`;
  $<HTMLButtonElement>('btn-scenes').disabled = false;
  await refreshBuilt();
  updateSelectionUi();
  status('');
});

// ---------- selection ----------
function setSelected(id: string, on: boolean) {
  if (on) selected.add(id); else selected.delete(id);
  map.setFeatureState({ source: 'grid', id }, { selected: on });
}

function updateSelectionUi() {
  const n = selected.size;
  const nBuilt = [...selected].filter((id) => built.has(id)).length;
  $('sel-info').textContent = `${n} selected` + (acq ? ` · ${nBuilt} built${noScene() ? '' : ' for this scene'}` : '');
  $<HTMLButtonElement>('btn-build').disabled = !acq || n === 0 || nBuilt === n;
  $('next-step').textContent =
    !grid ? 'Next: choose an area and click “Make tile grid” (step 1).'
    : n === 0 ? 'Next: select tiles on the map (step 2).'
    : !acq ? 'Next: choose imagery: high-res satellite, or search for a Sentinel-2 scene (step 3).'
    : nBuilt < n ? `Next: click “Build selected tiles” (${n - nBuilt} of ${n} not built with this ${noScene() ? 'elevation' : 'scene + elevation'}).`
    : '';
  $<HTMLButtonElement>('btn-3d').disabled = nBuilt === 0;
  $<HTMLButtonElement>('btn-qgis').disabled = nBuilt === 0;
  $<HTMLButtonElement>('btn-download').disabled = !(n === 1 && nBuilt === 1);
}

$('btn-clear').onclick = () => {
  [...selected].forEach((id) => setSelected(id, false));
  updateSelectionUi();
};

async function refreshBuilt() {
  if (!grid) return;
  built.forEach((id) => map.setFeatureState({ source: 'grid', id }, { built: false }));
  built = new Set(acq ? (await api.built(acq.key, elevKey())).built : []);
  built.forEach((id) => map.setFeatureState({ source: 'grid', id }, { built: true }));
  updateSelectionUi();
}

function selectionBbox(): number[] | null {
  const feats = grid?.geojson.features.filter((f) => selected.has(f.properties.id)) ?? [];
  const coords = (feats.length ? feats.map((f) => f.geometry) : region ? [region.geometry] : [])
    .flatMap((g) => JSON.stringify(g.coordinates).match(/-?\d+\.?\d*,-?\d+\.?\d*/g) ?? [])
    .map((s) => s.split(',').map(Number));
  if (!coords.length) return null;
  const lons = coords.map((c) => c[0]), lats = coords.map((c) => c[1]);
  return [Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)];
}

// ---------- map interaction ----------
map.on('click', (e: MapMouseEvent) => {
  if (mode === 'profile') {
    profilePts.push([e.lngLat.lng, e.lngLat.lat]);
    drawProfileLine();
    return;
  }
  if (mode !== 'idle') return;
  const tile = map.queryRenderedFeatures(e.point, { layers: ['grid-fill'] })[0];
  if (tile) {
    const id = tile.properties.id as string;
    setSelected(id, e.originalEvent.altKey ? false : !selected.has(id));
    updateSelectionUi();
    return;
  }
  const country = map.queryRenderedFeatures(e.point, { layers: ['countries-fill'] })[0];
  if (country) {
    // Use the full-resolution source geometry, not the clipped render tile.
    const name = country.properties.name as string;
    const f = countries.features.find((x) => x.properties.name === name);
    setRegion(name, (f?.geometry ?? country.geometry) as Geometry);
  }
});

// Shift-drag box selection, and rectangle drawing.
const boxEl = $('box');
let dragStart: maplibregl.Point | null = null;
let dragStartLngLat: maplibregl.LngLat | null = null;
const canvas = map.getCanvasContainer();

canvas.addEventListener('mousedown', (ev) => {
  if (!(ev.shiftKey || mode === 'rect') || ev.button !== 0) return;
  ev.preventDefault();
  ev.stopPropagation();
  map.dragPan.disable();
  const r = canvas.getBoundingClientRect();
  dragStart = new maplibregl.Point(ev.clientX - r.left, ev.clientY - r.top);
  dragStartLngLat = map.unproject(dragStart);
}, true);

window.addEventListener('mousemove', (ev) => {
  if (!dragStart) return;
  const r = canvas.getBoundingClientRect();
  const p = new maplibregl.Point(ev.clientX - r.left, ev.clientY - r.top);
  Object.assign(boxEl.style, {
    left: `${Math.min(p.x, dragStart.x)}px`, top: `${Math.min(p.y, dragStart.y)}px`,
    width: `${Math.abs(p.x - dragStart.x)}px`, height: `${Math.abs(p.y - dragStart.y)}px`,
  });
  boxEl.hidden = false;
});

window.addEventListener('mouseup', (ev) => {
  if (!dragStart) return;
  const r = canvas.getBoundingClientRect();
  const end = new maplibregl.Point(ev.clientX - r.left, ev.clientY - r.top);
  const start = dragStart;
  dragStart = null;
  boxEl.hidden = true;
  map.dragPan.enable();
  if (Math.abs(end.x - start.x) < 4 && Math.abs(end.y - start.y) < 4) return;

  if (mode === 'rect') {
    const a = dragStartLngLat!, b = map.unproject(end);
    const [w, e] = [Math.min(a.lng, b.lng), Math.max(a.lng, b.lng)];
    const [s, n] = [Math.min(a.lat, b.lat), Math.max(a.lat, b.lat)];
    const geometry = { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] };
    src('rect').setData({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry }] });
    setRegion(`Rectangle ${w.toFixed(2)}, ${s.toFixed(2)} → ${e.toFixed(2)}, ${n.toFixed(2)}`, geometry);
    setMode('idle');
  } else {
    for (const f of map.queryRenderedFeatures([start, end], { layers: ['grid-fill'] })) {
      setSelected(f.properties.id as string, !ev.altKey);
    }
    updateSelectionUi();
  }
});

function setMode(m: typeof mode) {
  mode = m;
  $('btn-rect').classList.toggle('active', m === 'rect');
  $('btn-profile').classList.toggle('active', m === 'profile');
  $('btn-profile').textContent = m === 'profile' ? 'Finish profile (or double-click)' : 'Draw profile';
  map.getCanvas().style.cursor = m === 'idle' ? '' : 'crosshair';
  if (m === 'profile') map.doubleClickZoom.disable(); else map.doubleClickZoom.enable();
}

$('btn-rect').onclick = () => setMode(mode === 'rect' ? 'idle' : 'rect');

// ---------- scenes ----------
const iso = (d: Date) => d.toISOString().slice(0, 10);
$<HTMLInputElement>('date-to').value = iso(new Date());
$<HTMLInputElement>('date-from').value = iso(new Date(Date.now() - 120 * 864e5));

/** Choose a Sentinel-2 scene, or null for high-res satellite without a scene. */
async function chooseImagery(a: Acquisition | null, el: HTMLElement) {
  acq = a ?? { key: NO_IMAGERY };
  document.querySelectorAll('.scene').forEach((s) => s.classList.remove('chosen'));
  el.classList.add('chosen');
  src('footprint')?.setData(a ? { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: a.footprint }] } : EMPTY);
  $('acq-info').textContent = a ? `Scene ${a.date} (${a.platform})` : 'High-res satellite (no date), elevation only in downloads';
  await refreshBuilt();
}
$('scene-none').onclick = () => guard(() => chooseImagery(null, $('scene-none')));

$('btn-scenes').onclick = () => guard(async () => {
  const bbox = selectionBbox();
  if (!bbox) throw new Error('Select an area or tiles first');
  status('Searching Sentinel-2 scenes…');
  const list = await api.scenes(bbox, $<HTMLInputElement>('date-from').value,
    $<HTMLInputElement>('date-to').value, Number($<HTMLInputElement>('max-cloud').value));
  const box = $('scenes');
  box.innerHTML = list.length ? '' : '<p class="hint">No scenes found. Widen the dates or raise max cloud.</p>';
  for (const a of list) {
    const el = document.createElement('div');
    el.className = 'scene' + (acq?.key === a.key ? ' chosen' : '');
    el.innerHTML = `<img loading="lazy" src="${a.thumbnail ?? ''}" alt="">
      <div class="meta"><b>${a.date}</b> · ${a.platform.replace('sentinel-', 'S')}<br>
      cloud ${a.cloud}% · covers ${a.coverage}%<br>${a.items.length} granule(s)</div>`;
    el.onclick = () => guard(() => chooseImagery(a, el));
    box.appendChild(el);
  }
  status(`${list.length} acquisitions. "Cloud" is for the whole 110 km granule; check the thumbnail.`);
});

// ---------- build ----------
$('btn-build').onclick = () => guard(async () => {
  if (!acq) return;
  const ids = [...selected];
  const { job_id } = await api.build(acq.key, elevSource(), elevRes(), ids);
  const info = $('build-info');
  for (;;) {
    const j = await api.job(job_id);
    info.textContent = `Built ${j.done}/${j.total}` + (j.failed ? ` · ${j.failed} failed` : '');
    for (const [id, s] of Object.entries(j.tiles)) {
      if (s === 'done' && !built.has(id)) { built.add(id); map.setFeatureState({ source: 'grid', id }, { built: true }); }
    }
    updateSelectionUi();
    if (j.finished) {
      const errs = Object.entries(j.errors);
      if (errs.length) status(errs.map(([id, e]) => `${id}: ${e}`).join('\n'));
      break;
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
});

const builtSelection = () => [...selected].filter((id) => built.has(id));

$('btn-download').onclick = () => {
  const [id] = builtSelection();
  if (id && acq) location.href = `/api/tiles/${id}/download?acq=${encodeURIComponent(acq.key)}&elev=${encodeURIComponent(elevKey())}`;
};

$('btn-qgis').onclick = () => guard(async () => {
  if (!acq) return;
  status('Stitching tiles for QGIS…');
  await api.exportQgis(acq.key, elevKey(), builtSelection());
  status('Export downloaded. Open gaia.qgs; see README.txt inside for the 3D view.');
});

// ---------- 3D ----------
$('btn-3d').onclick = () => guard(async () => {
  if (!acq) return;
  $('viewer').hidden = false;
  $('viewer-problems').textContent = '';
  viewer ??= new TerrainViewer($('viewer'), $('viewer-stats'));
  viewer.exaggeration = Number($<HTMLInputElement>('exag').value);
  viewer.lodBias = Number($<HTMLInputElement>('lod-bias').value);
  sun();
  for (const k of ['shade', 'detail', 'brightness', 'saturation'] as const) viewer.uniforms[k].value = Number($<HTMLInputElement>(k).value);
  const problems = await viewer.load(noScene() ? null : acq.key, elevKey(), builtSelection(),
    (d, t) => ($('viewer-stats').textContent = `Loading ${d}/${t} tiles…`));
  $('viewer-problems').textContent = problems.join('\n');
  applyImagery();
});

// Imagery in the 3D view: Sentinel-2 (built, downloadable) or streamed high-res (view only).
let hdWanted = false;
function applyImagery() {
  const hd = hdWanted || noScene();
  document.querySelectorAll<HTMLButtonElement>('#imagery-seg button').forEach((b) => {
    b.classList.toggle('on', (b.dataset.hd === '1') === hd);
    b.disabled = b.dataset.hd === '0' && noScene();
  });
  $<HTMLInputElement>('detail').disabled = hd; // synthetic detail is only for the 10 m imagery
  $('viewer-attrib').hidden = !hd;
  $('viewer-attrib').textContent = ESRI_ATTRIBUTION;
  viewer?.setHdImagery(hd);
  imageryNote();
}
function imageryNote() {
  if ($('viewer').hidden) return;
  const s = viewer?.hdStatus;
  $('imagery-note').textContent = !s ? 'Your built imagery: all bands, chosen date, in downloads.'
    : (s.mpp === null ? 'Loading…' : `Sharpest now: ${s.mpp.toFixed(s.mpp < 1 ? 2 : 1)} m per pixel${s.pending ? ', loading more…' : '.'}`)
      + ' Move closer for more detail. Photo dates vary. View only: not saved or exported.';
}
setInterval(imageryNote, 500);
document.querySelectorAll<HTMLButtonElement>('#imagery-seg button').forEach((b) => {
  b.onclick = () => { hdWanted = b.dataset.hd === '1'; applyImagery(); };
});
$('btn-3d-close').onclick = () => { viewer?.stop(); $('viewer').hidden = true; };
$<HTMLInputElement>('exag').oninput = (e) => {
  const v = Number((e.target as HTMLInputElement).value);
  if (viewer) viewer.exaggeration = v;
  $('exag-v').textContent = `${v}×`;
};
$<HTMLInputElement>('lod-bias').oninput = (e) => {
  const v = Number((e.target as HTMLInputElement).value);
  if (viewer) viewer.lodBias = v;
  $('lod-bias-v').textContent = `${v}×`;
};
const sun = () => viewer?.setSun(Number($<HTMLInputElement>('sun-az').value), Number($<HTMLInputElement>('sun-el').value));
for (const [id, unit, apply] of [
  ['sun-az', '°', sun],
  ['sun-el', '°', sun],
  ['shade', '', (v: number) => viewer && (viewer.uniforms.shade.value = v)],
  ['detail', '', (v: number) => viewer && (viewer.uniforms.detail.value = v)],
  ['brightness', '', (v: number) => viewer && (viewer.uniforms.brightness.value = v)],
  ['saturation', '', (v: number) => viewer && (viewer.uniforms.saturation.value = v)],
] as [string, string, (v: number) => void][]) {
  $<HTMLInputElement>(id).oninput = (e) => {
    const v = Number((e.target as HTMLInputElement).value);
    apply(v);
    $(`${id}-v`).textContent = `${v}${unit}`;
  };
}
$<HTMLInputElement>('lod-colors').onchange = (e) => { if (viewer) viewer.lodColors = (e.target as HTMLInputElement).checked; };
$<HTMLInputElement>('wireframe').onchange = (e) => { if (viewer) viewer.wireframe = (e.target as HTMLInputElement).checked; };

// ---------- profile ----------
function drawProfileLine() {
  src('profile').setData({
    type: 'FeatureCollection',
    features: profilePts.length > 1 ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: profilePts } }] : [],
  });
  src('profile-pt').setData({
    type: 'FeatureCollection',
    features: profilePts.map((c) => ({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: c } })),
  });
}

async function finishProfile() {
  setMode('idle');
  if (profilePts.length < 2) { profilePts = []; drawProfileLine(); return; }
  await guard(async () => {
    status('Sampling elevation…');
    profile = await api.profile(profilePts, elevSource());
    $('profile-panel').hidden = false;
    $('profile-stats').textContent = `${elevSources[elevSource()]?.label ?? ''} · ` +
      `Length ${(profile.length / 1000).toFixed(2)} km · min ${profile.min} m · max ${profile.max} m · ` +
      `ascent ${profile.ascent} m · descent ${profile.descent} m`;
    showProfileChart($('profile-chart'), profile, (i) => {
      src('profile-pt').setData({
        type: 'FeatureCollection',
        features: i == null || !profile ? [] : [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [profile.lon[i], profile.lat[i]] } }],
      });
    });
    status('');
  });
}

$('btn-profile').onclick = () => {
  if (mode === 'profile') { void finishProfile(); return; }
  profilePts = [];
  drawProfileLine();
  setMode('profile');
};
map.on('dblclick', (e) => {
  if (mode !== 'profile') return;
  e.preventDefault();
  // A double-click also fires two clicks; drop the duplicate point it added.
  if (profilePts.length > 2) profilePts.pop();
  void finishProfile();
});
$('btn-profile-close').onclick = () => {
  $('profile-panel').hidden = true;
  destroyProfileChart();
  profilePts = [];
  drawProfileLine();
};

// ---------- elevation source / resolution ----------
function fillResolutions() {
  const s = elevSources[elevSource()];
  if (!s) return;
  const sel = $<HTMLSelectElement>('elev-res');
  sel.innerHTML = s.resolutions.map((r) =>
    `<option value="${r}" ${r === s.default_res ? 'selected' : ''}>${r} m${r === s.native ? ' (native)' : r < s.native ? ' (interpolated)' : ''}</option>`).join('');
  updateElevNote();
}

function updateElevNote() {
  const s = elevSources[elevSource()];
  const r = elevRes();
  const mesh = Math.min(2048, 2 ** Math.ceil(Math.log2(Math.max(64, 10000 / r))));
  $('elev-note').textContent =
    `Heights in m (${s.datum}). For a 10 km tile: GIS DEM ${Math.round(10000 / r)}² px, ` +
    `3D mesh ${mesh} segments (${(10000 / mesh).toFixed(1)} m)` +
    (r <= 2 ? '. 1–2 m tiles are large (up to ~170 MB) and take a few minutes each.' : '.') +
    (elevSource().startsWith('kartverket') ? ' Outside Norway, Copernicus fills in.' : '');
}

$('elev-source').onchange = () => { fillResolutions(); void guard(refreshBuilt); };
$('elev-res').onchange = () => { updateElevNote(); void guard(refreshBuilt); };

updateSelectionUi();
