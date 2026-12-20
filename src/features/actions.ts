import { hosted } from '../ai/serverProxy';
const BRIDGE_URL = (import.meta.env.VITE_ACTION_BRIDGE_URL ?? 'http://127.0.0.1:8765')
  .trim()
  .replace(/\/+$/, '');
const BRIDGE_TOKEN = (import.meta.env.VITE_ACTION_BRIDGE_TOKEN ?? '').trim();

export type ActionResult =
  | { ok: true; label: string }
  | { ok: false; error: string; offline: boolean };

export const ACTION_BRIDGE_URL = BRIDGE_URL;

/** True when the local Action Bridge answers /health. */
export async function bridgeHealth(timeoutMs = 1500): Promise<boolean> {
  if (hosted) return false;
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${BRIDGE_URL}/health`, { signal: controller.signal, cache: 'no-store' });
    return res.ok;
  } catch {
    return false;
  } finally {
    window.clearTimeout(timer);
  }
}

/**
 * Asks the local Action Bridge to run an allowlisted action id.
 * The bridge maps ids to fixed commands; we never send raw commands.
 */
export async function runAction(action: string): Promise<ActionResult> {
  if (hosted) return { ok: false, offline: true, error: 'Local bridges only work from localhost.' };
  if (!BRIDGE_TOKEN) {
    return {
      ok: false,
      offline: false,
      error: 'No bridge token. Set VITE_ACTION_BRIDGE_TOKEN in .env.local and restart the app.',
    };
  }
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${BRIDGE_URL}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Action-Token': BRIDGE_TOKEN },
      body: JSON.stringify({ action }),
      signal: controller.signal,
    });
    const data = (await res.json().catch(() => null)) as
      | { ok?: boolean; label?: string; error?: string }
      | null;
    if (res.ok && data?.ok) return { ok: true, label: data.label || '' };
    return { ok: false, offline: false, error: data?.error || `Bridge returned HTTP ${res.status}` };
  } catch {
    return { ok: false, offline: true, error: 'Bridge unreachable' };
  } finally {
    window.clearTimeout(timer);
  }
}
