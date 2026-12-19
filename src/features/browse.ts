import type { MessagePart, ToolDefinition } from '../ai/types';

const BASE = (import.meta.env.VITE_WEB_BRIDGE_URL ?? 'http://127.0.0.1:8766')
  .trim()
  .replace(/\/+$/, '');
const TOKEN = (
  import.meta.env.VITE_WEB_BRIDGE_TOKEN ||
  import.meta.env.VITE_ACTION_BRIDGE_TOKEN ||
  ''
).trim();

export const WEB_BRIDGE_URL = BASE;
/** Command shown to the user when the local Web Bridge isn't running. */
export const WEB_START_HINT = 'npm start --prefix bridge/web';

export interface PageBundle {
  url: string;
  title: string;
  /** One line per interactive element / heading, refs like [e3]. */
  snapshot: string;
  /** Visible page text (already truncated by the bridge). */
  text: string;
  /** JPEG screenshot data URL. */
  screenshot: string;
}

export type WebResult<T> =
  | ({ ok: true } & T)
  | { ok: false; error: string; offline?: boolean; code?: string };

export interface WebHealth {
  ok: boolean;
  allowlist: string[];
}

/** True when the local Web Bridge answers /health. Also returns its allowlist. */
export async function webBridgeHealth(timeoutMs = 1500): Promise<WebHealth> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${BASE}/health`, { signal: controller.signal, cache: 'no-store' });
    if (!res.ok) return { ok: false, allowlist: [] };
    const data = (await res.json().catch(() => null)) as {
      ok?: boolean;
      allowlist?: unknown;
    } | null;
    const allowlist = Array.isArray(data?.allowlist)
      ? data.allowlist.filter((d): d is string => typeof d === 'string')
      : [];
    return { ok: data?.ok === true, allowlist };
  } catch {
    return { ok: false, allowlist: [] };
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

/** Navigate to an allowlisted URL (or refresh the current page) and read it. */
export function browsePage(url?: string, signal?: AbortSignal): Promise<WebResult<PageBundle>> {
  return postBridge<PageBundle>('/browse', url ? { url } : {}, 35000, signal);
}

export interface WebActionRequest {
  op: 'click' | 'type' | 'submit' | 'back';
  ref?: string;
  text?: string;
}

export type WebActionBundle = PageBundle & { action?: string; summary?: string };

/** Ask the bridge to run a guarded page action. Caller must have user approval. */
export function webAction(
  action: WebActionRequest,
  signal?: AbortSignal,
): Promise<WebResult<WebActionBundle>> {
  return postBridge<WebActionBundle>('/act', action, 30000, signal);
}

/** Tools exposed to the model while it is in charge of a chat turn. */
export const BROWSING_TOOLS: ToolDefinition[] = [
  {
    name: 'browse_page',
    description:
      'Open an http(s) URL in the local Playwright browser and return the page title, an element snapshot with refs (like e3), visible text, and a screenshot. Only allowlisted domains can load. Omit url to re-read the current page after it changes on its own.',
    parameters: {
      type: 'object',
      properties: {
        url: {
          type: 'string',
          description: 'Full http(s) URL to open. Omit to refresh the current page.',
        },
      },
    },
  },
  {
    name: 'click_element',
    description:
      "Click an element on the current page using its ref (like 'e3') from the latest snapshot. Pauses for the user's approval. Payments, account deletion/destructive actions, and executable downloads are hard-blocked.",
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
      "Type plain text into a text field on the current page using its ref (like 'e5') from the latest snapshot. Pauses for the user's approval. Password and payment fields are hard-blocked.",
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
      "Submit the form that contains the element with this ref (from the latest snapshot). Pauses for the user's approval. Password/login forms and payment forms are hard-blocked.",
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

/** Finds the snapshot line for a ref, e.g. `button "Sign in"`. */
export function snapshotTarget(snapshot: string, ref: string): string | null {
  const prefix = `[${ref}] `;
  const line = snapshot
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.startsWith(prefix));
  return line ? line.slice(prefix.length) : null;
}
