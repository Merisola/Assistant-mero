import type { MessagePart, ToolDefinition } from '../ai/types';
import { hosted } from '../ai/serverProxy';

const BASE = (import.meta.env.VITE_WEB_BRIDGE_URL ?? 'http://127.0.0.1:8766')
  .trim()
  .replace(/\/+$/, '');
const TOKEN = (
  import.meta.env.VITE_WEB_BRIDGE_TOKEN ||
  import.meta.env.VITE_ACTION_BRIDGE_TOKEN ||
  ''
).trim();

export const WEB_BRIDGE_URL = BASE;

export interface PendingHost { id: string; host: string; kind: string; count: number; expiresAt: number }
export interface DomainLists { base: string[]; extra: string[]; session: string[] }
export async function getBridgePrivate<T>(path: string): Promise<WebResult<T>> {
  if (hosted) return { ok: false, error: 'Local bridges only work from localhost.' };
  if (!TOKEN) return { ok: false, error: 'Web Bridge token is not configured.' };
  try {
    const res = await fetch(`${BASE}${path}`, { headers: { 'X-Action-Token': TOKEN }, cache: 'no-store', signal: AbortSignal.timeout(3000) });
    const data = await res.json();
    if (!res.ok || !data?.ok) return { ok: false, error: res.status === 401 ? 'Web Bridge token rejected. Reload Ultron after updating the token.' : (data?.error || `Web Bridge returned HTTP ${res.status}`) };
    return data as WebResult<T>;
  } catch { return { ok: false, offline: true, error: 'Web Bridge unreachable' }; }
}

// One queue for Settings edits and decisions: a late response cannot overwrite a newer edit.
let domainMutation: Promise<unknown> = Promise.resolve();
function mutateDomains<T>(path: string, body: unknown): Promise<WebResult<T>> {
  const result = domainMutation.then(() => postBridge<T>(path, body, 5000));
  domainMutation = result.catch(() => {});
  return result;
}
export const editDomain = (host: string, op: 'add' | 'remove') => mutateDomains<{ extra: string[] }>('/allowlist', { host, op });
export const decideDomain = (id: string, decision: 'allow' | 'always' | 'deny') => mutateDomains<{ extra: string[] }>('/decide', { id, decision });
/** Command shown to the user when the local Web Bridge isn't running. */
export const WEB_START_HINT = 'npm start --prefix bridge/web';
/** Launcher for Chrome's dedicated remote-debugging profile (CDP mode only). */
export const WEB_CDP_HINT = 'bridge\\launch_cdp.cmd';

export interface PageBundle {
  url: string;
  title: string;
  navSeq?: string;
  snapshotId?: string;
  interactiveFound?: number;
  interactiveShown?: number;
  /** Main-document status when known, not a subresource error. */
  httpStatus?: number | null;
  /** Heuristic only: a successful page may legitimately contain this text. */
  softNotFound?: boolean;
  /** One line per interactive element / heading, refs like [e3]. */
  snapshot: string;
  /** Visible page text (already truncated by the bridge). */
  text: string;
  /** JPEG screenshot data URL. */
  screenshot: string;
  diagnostics?: {
    requests: { kind: string; host: string; type: string; reason: string; count: number }[];
    hosts?: { host: string; kind: string; outcome: 'allowed' | 'denied' | 'timeout' | 'failed' | 'http'; count: number; lastSeenMs: number }[];
    selectors: { selector: string; matched: number; visible: number }[];
    dialogs?: number;
    interactiveFound?: number;
    interactiveShown?: number;
    pendingHosts: { host: string; kind: string; count: number }[];
    settled?: 'quiet' | 'cap' | 'pending-hosts';
    settleElapsedMs?: number;
    /** Active HTTP requests, excluding requests waiting for domain approval. */
    inFlight?: number;
    waitingOnHosts?: string[];
    autoRetried?: boolean;
    screenshotError?: string;
  };
}

export type WebResult<T> =
  | ({ ok: true } & T)
  | { ok: false; error: string; offline?: boolean; code?: string; freshPage?: PageBundle };

export interface WebCdpHealth {
  /** True when the Web Bridge runs with WEB_BRIDGE_CDP=true. */
  enabled: boolean;
  /** Loopback debugging endpoint Chrome should be listening on. */
  endpoint: string;
  /** True once the bridge is attached to Chrome over CDP. */
  attached: boolean;
  /** True when Chrome is currently listening on the endpoint (even before attach). */
  available: boolean;
}

export interface WebHealth {
  ok: boolean;
  allowlist: string[];
  browser?: string;
  cdp: WebCdpHealth;
}

const NO_CDP: WebCdpHealth = { enabled: false, endpoint: '', attached: false, available: false };

/** True when the local Web Bridge answers /health. Also returns its allowlist and mode. */
export async function webBridgeHealth(timeoutMs = 1500): Promise<WebHealth> {
  if (hosted) return { ok: false, allowlist: [], cdp: NO_CDP };
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${BASE}/health`, { signal: controller.signal, cache: 'no-store' });
    if (!res.ok) return { ok: false, allowlist: [], cdp: NO_CDP };
    const data = (await res.json().catch(() => null)) as {
      ok?: boolean;
      allowlist?: unknown;
      browser?: unknown;
      cdp?: {
        enabled?: unknown;
        endpoint?: unknown;
        attached?: unknown;
        available?: unknown;
      } | null;
    } | null;
    const allowlist = Array.isArray(data?.allowlist)
      ? data.allowlist.filter((d): d is string => typeof d === 'string')
      : [];
    const rawCdp = data?.cdp && typeof data.cdp === 'object' ? data.cdp : null;
    const cdp: WebCdpHealth = {
      enabled: rawCdp?.enabled === true,
      endpoint: typeof rawCdp?.endpoint === 'string' ? rawCdp.endpoint : '',
      attached: rawCdp?.attached === true,
      available: rawCdp?.attached === true || rawCdp?.available === true,
    };
    return {
      ok: data?.ok === true,
      allowlist,
      browser: typeof data?.browser === 'string' ? data.browser : undefined,
      cdp,
    };
  } catch {
    return { ok: false, allowlist: [], cdp: NO_CDP };
  } finally {
    window.clearTimeout(timer);
  }
}

async function postBridge<T>(
  path: string,
  payload: unknown,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<WebResult<T>> {
  if (hosted) return { ok: false, error: 'Local bridges only work from localhost.' };
  if (!TOKEN) {
    return {
      ok: false,
      error:
        'No web bridge token. Set VITE_ACTION_BRIDGE_TOKEN (or VITE_WEB_BRIDGE_TOKEN) in .env.local and restart the app.',
    };
  }
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  signal?.addEventListener('abort', onExternalAbort, { once: true });
  try {
    const res = await fetch(`${BASE}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Action-Token': TOKEN },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const data = (await res.json().catch(() => null)) as
      | ({ ok?: boolean; error?: string; code?: string } & Record<string, unknown>)
      | null;
    if (res.ok && data?.ok) {
      return { ok: true, ...data } as unknown as WebResult<T>;
    }
    return {
      ok: false,
      error: typeof data?.error === 'string' && data.error ? data.error : `Web Bridge returned HTTP ${res.status}`,
      code: typeof data?.code === 'string' ? data.code : undefined,
      freshPage: data?.freshPage && typeof data.freshPage === 'object' ? data.freshPage as unknown as PageBundle : undefined,
    };
  } catch {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (controller.signal.aborted) {
      return { ok: false, error: 'Web Bridge timed out before the page finished.' };
    }
    return { ok: false, offline: true, error: 'Web Bridge unreachable' };
  } finally {
    window.clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}

/** Navigate if needed, or read the current page; refresh forces navigation. */
export function browsePage(url?: string, signal?: AbortSignal, refresh = false): Promise<WebResult<PageBundle>> {
  return postBridge<PageBundle>('/browse', { ...(url ? { url } : {}), ...(refresh ? { refresh: true } : {}) }, 90000, signal);
}

/** Locate a unique visible text match without performing a click. */
export function findVisibleText(text: string, expectedUrl: string, signal?: AbortSignal): Promise<WebResult<{ ref: string; text: string; url: string }>> {
  return postBridge('/find', { text, expectedUrl }, 15000, signal);
}

export interface WebActionRequest {
  op: 'click' | 'type' | 'submit' | 'back';
  ref?: string;
  text?: string;
  expectedUrl?: string;
  expectedNav?: string;
  expectedSnapshot?: string;
}

export type WebActionBundle = PageBundle & { action?: string; summary?: string; typingMethod?: 'fill' | 'keystrokes'; submitState?: { before: boolean[] | null; after: boolean[] | null } };

/** Ask the bridge to run a guarded page action. Caller must have user approval. */
export function webAction(
  action: WebActionRequest,
  signal?: AbortSignal,
): Promise<WebResult<WebActionBundle>> {
  return postBridge<WebActionBundle>('/act', action, 90000, signal);
}

/** Tools exposed to the model while it is in charge of a chat turn. */
export const BROWSING_TOOLS: ToolDefinition[] = [
  {
    name: 'browse_page',
    description:
      'Open an http(s) URL in the local Playwright browser and return the page title, an element snapshot with refs (like e3), visible text, and a screenshot. Unknown domains may require user approval in Ultron. Omit url to read the current page without navigating or refreshing it.',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Full http(s) URL to open. Omit to read the current page without navigating.',
        },
        refresh: {
          type: 'boolean',
          description: 'Set true only when an actual reload or repeated navigation is explicitly needed. If url is omitted, reload the current page.',
        },
      },
    },
  },
  {
    name: 'find_visible_text',
    description: 'Find one exact visible text match, including in open shadow DOM, and return a ref for an approved click. Does not click. Use when the normal snapshot misses a control; ambiguous or hidden matches are refused.',
    parameters: { type: 'object', properties: { text: { type: 'string', description: 'Exact visible text to find (1–120 characters).' } }, required: ['text'] },
  },
  {
    name: 'click_element',
    description:
      "Click an element on the current page using its ref (like 'e3') from the latest snapshot. Requires approval per task and site. Payments, account deletion/destructive actions, and executable downloads are hard-blocked.",
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Element ref from the latest snapshot, e.g. e3.' },
        description: {
          type: 'string',
          description: 'Short human description of the element, e.g. the "Sign in" link.',
        },
      },
      required: ['ref'],
    },
  },
  {
    name: 'type_text',
    description:
      "Type plain text into a text field on the current page using its ref (like 'e5') from the latest snapshot. Requires approval per task and site. Password and payment fields are hard-blocked.",
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Text field ref from the latest snapshot, e.g. e5.' },
        text: { type: 'string', description: 'Text to enter (max 500 characters).' },
        description: {
          type: 'string',
          description: 'Short human description of the field, e.g. the search box.',
        },
      },
      required: ['ref', 'text'],
    },
  },
  {
    name: 'submit_form',
    description:
      "Submit the form that contains the element with this ref (from the latest snapshot). Requires approval per task and site. Password/login forms and payment forms are hard-blocked.",
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Ref of an element inside the form, e.g. a textbox or button.' },
        description: {
          type: 'string',
          description: 'Short human description of the form or its submit button.',
        },
      },
      required: ['ref'],
    },
  },
  {
    name: 'go_back',
    description: "Go back to the previous page in the browsing bridge's browser history.",
    parameters: { type: 'object', properties: {} },
  },
];

/** Converts a data URL from the bridge into a provider image part. */
export function dataUrlToImagePart(dataUrl: string): MessagePart | null {
  const m = /^data:([^;]+);base64,(.+)$/.exec(dataUrl || '');
  if (!m) return null;
  return { type: 'image', mimeType: m[1], dataBase64: m[2] };
}

/** "www.example.com/path" → "example.com" (for short UI labels). */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return url;
  }
}

/** Match navigation URLs without fragments or trailing slashes. */
export function navigationKey(raw: string): string {
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`);
    return url.origin + (url.pathname.replace(/\/+$/, '') || '/') + url.search;
  } catch {
    return '';
  }
}

/** Finds the snapshot line for a ref, e.g. `button "Sign in"`. */
export function snapshotTarget(snapshot: string, ref: string): string | null {
  const prefix = `[${ref}] `;
  const line = snapshot
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.startsWith(prefix));
  return line ? line.slice(prefix.length) : null;
}
