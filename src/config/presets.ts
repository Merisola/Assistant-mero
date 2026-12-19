import type {
  BgName,
  FontName,
  OrbStatus,
  PerfName,
  ProviderId,
  Settings,
  ThemeName,
} from '../types';

export interface ThemePalette {
  bg: string;
  pan: string;
  line: string;
  tx: string;
  mu: string;
  ac: string;
}

export const THEMES: Record<ThemeName, ThemePalette> = {
  plum: { bg: '#171020', pan: '#211830', line: '#35294a', tx: '#f2ecfa', mu: '#a094b8', ac: '#f4b860' },
  sage: { bg: '#121712', pan: '#1b231c', line: '#2e3a2f', tx: '#e9f0e6', mu: '#97a595', ac: '#9bc59d' },
  ocean: { bg: '#0e1620', pan: '#152231', line: '#243649', tx: '#e6f0fa', mu: '#8fa5bb', ac: '#5cc8e8' },
  rose: { bg: '#1c1015', pan: '#2a1820', line: '#44272f', tx: '#fbeaf0', mu: '#bb96a3', ac: '#f27ba0' },
  graphite: { bg: '#131313', pan: '#1d1d1d', line: '#303030', tx: '#ededed', mu: '#9a9a9a', ac: '#d9d9d9' },
  paper: { bg: '#f5f2fa', pan: '#ffffff', line: '#ddd5ea', tx: '#21172e', mu: '#6c6085', ac: '#b8680b' },
};

export const THEME_LABELS: Record<ThemeName, string> = {
  plum: 'Plum',
  sage: 'Sage',
  ocean: 'Ocean',
  rose: 'Rose',
  graphite: 'Graphite',
  paper: 'Paper',
};

export const THEME_IDS = Object.keys(THEMES) as ThemeName[];

export const FONTS: Record<FontName, string> = {
  sans: 'Figtree,system-ui,sans-serif',
  serif: 'Fraunces,Georgia,serif',
  round: 'Nunito,system-ui,sans-serif',
};

export const BG_IDS: BgName[] = ['glow', 'aurora', 'particles', 'plain'];
export const PERF_IDS: PerfName[] = ['lite', 'full', 'still'];
export const PROVIDER_IDS: ProviderId[] = ['gemini', 'openai', 'anthropic'];

export const DEFAULT_MODELS: Record<ProviderId, string> = {
  gemini: 'gemini-3.5-flash-lite',
  openai: 'gpt-4o-mini',
  anthropic: 'claude-sonnet-4-5',
};

/** Secondary models tried after a 429/5xx on the primary model. */
export const FALLBACK_MODELS: Record<ProviderId, string[]> = {
  gemini: ['gemini-3.1-flash-lite'],
  openai: ['gpt-4o-mini'],
  anthropic: ['claude-sonnet-4-5'],
};

export const ENV_NAMES: Record<ProviderId, string> = {
  gemini: 'VITE_GEMINI_API_KEY',
  openai: 'VITE_OPENAI_API_KEY',
  anthropic: 'VITE_ANTHROPIC_API_KEY',
};

/** Keys supplied at build/dev time via .env.local. Empty string when unset. */
export const ENV_KEYS: Record<ProviderId, string> = {
  gemini: (import.meta.env.VITE_GEMINI_API_KEY ?? '').trim(),
  openai: (import.meta.env.VITE_OPENAI_API_KEY ?? '').trim(),
  anthropic: (import.meta.env.VITE_ANTHROPIC_API_KEY ?? '').trim(),
};

export const STATUS_LABEL: Record<OrbStatus, { title: string; sub: string; tag: string }> = {
  idle: { title: 'Ready when you are', sub: 'Nothing is listening or watching right now.', tag: 'ready' },
  listening: { title: 'Listening…', sub: 'Speak now, then release to send.', tag: 'listening' },
  thinking: { title: 'Thinking…', sub: 'One sec.', tag: 'thinking' },
  speaking: { title: 'Talking…', sub: 'Reply in progress.', tag: 'talking' },
};

export function defaultSettings(): Settings {
  const light = window.matchMedia('(prefers-color-scheme: light)').matches;
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  return {
    theme: light ? 'paper' : 'plum',
    accent: '',
    font: 'sans',
    bg: 'glow',
    dim: 20,
    blur: 8,
    radius: 16,
    perf: reduce ? 'still' : 'lite',
    fps: 30,
    size: 280,
    ptt: 'Space',
    speak: true,
    sfx: false,
    askApps: true,
    webStepLimit: 8,
    autoOff: 0,
    provider: 'gemini',
    apiKey: '',
    model: '',
    play: 70,
    blunt: 75,
  };
}

/** Validates/merges unknown input (localStorage, imports) into complete Settings. */
export function sanitizeSettings(raw: unknown): Settings {
  const d = defaultSettings();
  const src = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;

  const str = (k: keyof Settings, fallback: string): string =>
    typeof src[k] === 'string' ? (src[k] as string) : fallback;
  const bool = (k: keyof Settings, fallback: boolean): boolean =>
    typeof src[k] === 'boolean' ? (src[k] as boolean) : fallback;
  const num = (k: keyof Settings, fallback: number, min: number, max: number): number => {
    const n = typeof src[k] === 'number' ? (src[k] as number) : Number(src[k]);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
  };

  const theme = THEME_IDS.includes(src.theme as ThemeName) ? (src.theme as ThemeName) : d.theme;
  const font = Object.keys(FONTS).includes(src.font as string) ? (src.font as FontName) : d.font;
  const bg = BG_IDS.includes(src.bg as BgName) ? (src.bg as BgName) : d.bg;
  const perf = PERF_IDS.includes(src.perf as PerfName) ? (src.perf as PerfName) : d.perf;
  const provider = PROVIDER_IDS.includes(src.provider as ProviderId)
    ? (src.provider as ProviderId)
    : d.provider;
  const accentRaw = typeof src.accent === 'string' ? src.accent : '';
  const accent = /^#[0-9a-fA-F]{6}$/.test(accentRaw) ? accentRaw.toLowerCase() : '';

  return {
    theme,
    accent,
    font,
    bg,
    dim: num('dim', d.dim, 0, 80),
    blur: num('blur', d.blur, 0, 20),
    radius: num('radius', d.radius, 0, 28),
    perf,
    fps: Number(src.fps) === 60 ? 60 : 30,
    size: [220, 280, 340].includes(Number(src.size)) ? Number(src.size) : 280,
    ptt: src.ptt === 'KeyV' ? 'KeyV' : 'Space',
    speak: bool('speak', d.speak),
    sfx: bool('sfx', d.sfx),
    askApps: bool('askApps', d.askApps),
    webStepLimit: num('webStepLimit', d.webStepLimit, 1, 100),
    autoOff: [0, 5, 15, 60].includes(Number(src.autoOff)) ? Number(src.autoOff) : 0,
    provider,
    apiKey: str('apiKey', '').trim(),
    model: str('model', '').trim(),
    play: num('play', d.play, 0, 100),
    blunt: num('blunt', d.blunt, 0, 100),
  };
}

/** Key to use for the active provider: pasted key wins, else env key. */
export function keyFor(s: Settings): string {
  return s.apiKey || ENV_KEYS[s.provider] || '';
}

export function keyForProvider(s: Settings, provider: ProviderId): string {
  if (provider === s.provider && s.apiKey) return s.apiKey;
  return ENV_KEYS[provider] || '';
}

export function modelFor(s: Settings): string {
  return s.model || DEFAULT_MODELS[s.provider];
}
