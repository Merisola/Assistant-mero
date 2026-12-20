import type { ProviderId } from '../types';

export const hosted = import.meta.env.PROD && !['localhost', '127.0.0.1', '::1', '[::1]'].includes(window.location.hostname);
const ACCESS_KEY = 'ultron.proxy.access-key';
export const proxyAccessKey = () => localStorage.getItem(ACCESS_KEY) || '';
export function setProxyAccessKey(value: string) {
  if (value) localStorage.setItem(ACCESS_KEY, value);
  else localStorage.removeItem(ACCESS_KEY);
  window.dispatchEvent(new Event('ultron-proxy-change'));
}
export async function proxyProviders(): Promise<Record<ProviderId, boolean> | null> {
  try {
    const response = await fetch('/api/ai', { cache: 'no-store' });
    if (!response.ok) return null;
    return (await response.json()).providers;
  } catch { return null; }
}
export function proxyRequest(provider: ProviderId, model: string) {
  return { url: `/api/ai?provider=${encodeURIComponent(provider)}&model=${encodeURIComponent(model)}`, headers: { 'x-ultron-access-key': proxyAccessKey() } };
}
