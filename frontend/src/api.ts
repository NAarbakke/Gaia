export type Geometry = { type: string; coordinates: any };
export type FC = { type: 'FeatureCollection'; features: { type: 'Feature'; id?: string | number; properties: any; geometry: Geometry }[] };

export interface GridResp { epsg: number; tile_size_m: number; count: number; geojson: FC }
export interface Acquisition {
  key: string; date: string; platform: string; items: string[];
  cloud: number; coverage: number; thumbnail: string | null; footprint: Geometry;
}
export interface Job {
  id: string; acq: string; tiles: Record<string, string>; errors: Record<string, string>;
  finished: boolean; done: number; failed: number; total: number;
}
export interface Profile {
  distance: number[]; elevation: number[]; lon: number[]; lat: number[];
  length: number; min: number; max: number; ascent: number; descent: number;
}

async function call<T>(url: string, body?: unknown): Promise<T> {
  const r = await fetch(url, body === undefined ? undefined : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!r.ok) {
    let msg = await r.text();
    try { msg = JSON.parse(msg).detail ?? msg; } catch { /* plain text */ }
    throw new Error(msg);
  }
  return r.json();
}

export const api = {
  countries: () => call<FC>('/api/countries'),
  grid: (geometry: Geometry, tile_km: number) => call<GridResp>('/api/grid', { geometry, tile_km }),
  scenes: (bbox: number[], start: string, end: string, max_cloud: number) =>
    call<Acquisition[]>('/api/scenes', { bbox, start, end, max_cloud }),
  build: (acq: string, tile_ids: string[]) => call<{ job_id: string }>('/api/build', { acq, tile_ids }),
  job: (id: string) => call<Job>(`/api/jobs/${id}`),
  built: (acq: string) => call<{ built: string[] }>(`/api/built?acq=${encodeURIComponent(acq)}`),
  profile: (coordinates: number[][]) => call<Profile>('/api/profile', { coordinates }),
  async exportQgis(acq: string, tile_ids: string[]): Promise<void> {
    const r = await fetch('/api/export/qgis', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ acq, tile_ids }),
    });
    if (!r.ok) throw new Error(await r.text());
    const name = /filename="?([^";]+)/.exec(r.headers.get('Content-Disposition') ?? '')?.[1] ?? 'gaia_qgis.zip';
    const url = URL.createObjectURL(await r.blob());
    const a = Object.assign(document.createElement('a'), { href: url, download: name });
    a.click();
    URL.revokeObjectURL(url);
  },
};
