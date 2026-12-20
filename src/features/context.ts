import type { ToolDefinition } from '../ai/types';
import { hosted } from '../ai/serverProxy';

const BASE = (import.meta.env.VITE_CONTEXT_BRIDGE_URL || 'http://127.0.0.1:8767').replace(/\/+$/, '');
const TOKEN = (import.meta.env.VITE_CONTEXT_BRIDGE_TOKEN || import.meta.env.VITE_ACTION_BRIDGE_TOKEN || '').trim();
const CACHE = 'ultron.user-context';

export interface UserContext {
  version: 1;
  profile: { name: string; timezone: string; locale: string };
  routines: string[];
  priorities: string[];
  constraints: string[];
  permissions: { withoutAsking: string[]; askFirst: string[]; never: string[] };
  instructions: string;
}
export interface ContextSource { id: string; label: string; configured: boolean }
export const EMPTY_CONTEXT: UserContext = { version: 1, profile: { name: '', timezone: '', locale: '' }, routines: [], priorities: [], constraints: [], permissions: { withoutAsking: ['read_notes', 'read_tasks', 'read_calendar', 'read_finance'], askFirst: [], never: [] }, instructions: '' };

export function cachedContext(): UserContext {
  try {
    const value = JSON.parse(localStorage.getItem(CACHE) || 'null');
    if (value?.version === 1 && value.profile && value.permissions) return value as UserContext;
  } catch { /* unavailable */ }
  return EMPTY_CONTEXT;
}
function cache(value: UserContext) { try { localStorage.setItem(CACHE, JSON.stringify(value)); } catch { /* unavailable */ } }
async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  if (hosted) throw new Error('Local bridges only work from localhost.');
  if (!TOKEN) throw new Error('Context Bridge token is not configured.');
  const res = await fetch(BASE + path, { ...options, headers: { 'Content-Type': 'application/json', 'X-Action-Token': TOKEN }, signal: options.signal || AbortSignal.timeout(4000), cache: 'no-store' });
  const data = await res.json();
  if (!res.ok || !data.ok) throw new Error(data.error || `Context Bridge returned HTTP ${res.status}`);
  return data as T;
}
export const contextHealth = () => request<{ sources: ContextSource[] }>('/health');
export const contextTools = () => request<{ tools: ToolDefinition[] }>('/tools');
export async function loadContext() {
  const data = await request<{ context: UserContext }>('/context');
  cache(data.context);
  return data.context;
}
export async function saveContext(context: UserContext) {
  const data = await request<{ context: UserContext }>('/context', { method: 'PUT', body: JSON.stringify({ context }) });
  cache(data.context);
  return data.context;
}
export function callContextTool(name: string, args: Record<string, unknown>, signal: AbortSignal) {
  return request<{ ok: true; source: string; fetchedAt: string; result: unknown }>('/call', { method: 'POST', body: JSON.stringify({ name, args }), signal });
}
