import type { OrbStatus, Settings } from '../types';
import { colorForStatus } from './color';

export function updateFavicon(settings: Settings, status: OrbStatus): void {
  const c = colorForStatus(settings, status);
  const svg =
    `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'>` +
    `<circle cx='16' cy='16' r='16' fill='#171020'/>` +
    `<circle cx='16' cy='16' r='9' fill='none' stroke='${c}' stroke-width='2.5'/>` +
    `<circle cx='16' cy='16' r='4.5' fill='${c}'/></svg>`;
  const el = document.getElementById('fav');
  if (el) el.setAttribute('href', 'data:image/svg+xml,' + encodeURIComponent(svg));
}
