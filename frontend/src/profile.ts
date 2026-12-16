import uPlot from 'uplot';
import 'uplot/dist/uPlot.min.css';
import type { Profile } from './api';

let plot: uPlot | null = null;

export function showProfileChart(el: HTMLElement, p: Profile, onHover: (i: number | null) => void) {
  plot?.destroy();
  const km = p.distance.map((d) => d / 1000);
  plot = new uPlot({
    width: el.clientWidth,
    height: el.clientHeight - 45, // leave room for the legend row
    scales: { x: { time: false } },
    axes: [
      { label: 'Distance (km)', size: 40 },
      { label: 'Elevation (m)', size: 60 },
    ],
    series: [
      { label: 'km', value: (_u, v) => (v == null ? '' : v.toFixed(2)) },
      { label: 'Elevation', stroke: '#9a3412', fill: 'rgba(154,52,18,0.15)', width: 2,
        value: (_u, v) => (v == null ? '' : `${v.toFixed(0)} m`) },
    ],
    legend: { show: true },
    hooks: { setCursor: [(u) => onHover(u.cursor.idx ?? null)] },
  }, [km, p.elevation], el);
}

export function destroyProfileChart() {
  plot?.destroy();
  plot = null;
}
