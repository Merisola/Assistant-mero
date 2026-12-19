import { THEMES } from '../config/presets';
import type { OrbStatus, Settings } from '../types';

export const STATUS_COLORS: Record<OrbStatus, string | null> = {
  idle: null,
  listening: '#f27ba0',
  thinking: '#a99bff',
  speaking: '#ffd9a0',
};

export function accentOf(s: Settings): string {
  return s.accent || THEMES[s.theme].ac;
}

export function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  return (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
}

export function colorForStatus(s: Settings, status: OrbStatus): string {
  return STATUS_COLORS[status] || accentOf(s);
}
