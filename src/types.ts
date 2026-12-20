export type ThemeName = 'plum' | 'sage' | 'ocean' | 'rose' | 'graphite' | 'paper';
export type FontName = 'sans' | 'serif' | 'round';
export type BgName = 'glow' | 'aurora' | 'particles' | 'plain';
export type PerfName = 'lite' | 'full' | 'still';
export type ProviderId = 'gemini' | 'openai' | 'anthropic';
export type PersonaId = 'dani' | 'mero' | 'tester';
export type OrbStatus = 'idle' | 'listening' | 'thinking' | 'speaking';
export type PageId = 'talk' | 'persona' | 'act' | 'set';

export interface Settings {
  theme: ThemeName;
  accent: string;
  font: FontName;
  bg: BgName;
  dim: number;
  blur: number;
  radius: number;
  perf: PerfName;
  fps: number;
  size: number;
  ptt: string;
  speak: boolean;
  sfx: boolean;
  askApps: boolean;
  webStepLimit: number;
  autoOff: number;
  /* AI */
  provider: ProviderId;
  apiKey: string;
  model: string;
  /* Persona tone */
  play: number;
  blunt: number;
}

export interface Persona {
  id: PersonaId;
  name: string;
  role: string;
  glyph: string;
  description: string;
  greeting: string;
  starters: (string | { label: string; prompt: string })[];
  voice: { pitch: number; rate: number };
  systemPrompt: string;
}

export interface ApprovalState {
  app: string;
  status: 'pending' | 'approved' | 'denied';
  /** Action Bridge id for allowlisted apps. */
  action?: string;
  /** Present for guarded web-browsing actions (click / type / submit). */
  web?: WebApproval;
}

export interface WebApproval {
  op: 'click' | 'type' | 'submit';
  ref: string;
  /** Text to type (type actions only). */
  text?: string;
  /** Short description of the target element (for the card + logs). */
  target: string;
  host: string;
}

/** One browsing tool step shown as a trace card in the chat log. */
export interface ToolTrace {
  kind: string;
  label: string;
  summary: string;
  status: 'running' | 'ok' | 'error' | 'blocked';
  /** Screenshot data URL of the browsed page. */
  shot?: string;
}

export interface ChatItem {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  /** Screen snapshot attached to a user message (data URL). */
  image?: string;
  streaming?: boolean;
  error?: boolean;
  approval?: ApprovalState;
  /** Browsing tool trace rendered as a compact step card. */
  tool?: ToolTrace;
  /** Structured lifecycle for desktop and approved web actions. */
  actionStatus?: 'pending' | 'running' | 'done' | 'error' | 'blocked' | 'denied' | 'stopped';
}

export interface EvItem {
  id: string;
  time: string;
  text: string;
}
