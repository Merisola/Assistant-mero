import { timingSafeEqual } from 'node:crypto';

const providers = {
  gemini: { key: 'GEMINI_API_KEY', url: model => `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse` },
  openai: { key: 'OPENAI_API_KEY', url: () => 'https://api.openai.com/v1/chat/completions' },
  anthropic: { key: 'ANTHROPIC_API_KEY', url: () => 'https://api.anthropic.com/v1/messages' },
};

const json = (data, status = 200) => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } });

export async function handleAI(request, env = process.env) {
  const access = (env.ULTRON_ACCESS_KEY || '').trim();
  if (!access || !env.UPSTASH_REDIS_REST_URL || !env.UPSTASH_REDIS_REST_TOKEN) return json({ error: 'AI proxy is not configured securely.' }, 503);
  if (request.method === 'GET') return json({ providers: Object.fromEntries(Object.entries(providers).map(([id, p]) => [id, Boolean(env[p.key])])), requireAccessKey: true });
  if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
  const url = new URL(request.url);
  const providerId = url.searchParams.get('provider');
  const provider = Object.hasOwn(providers, providerId) ? providers[providerId] : null;
  const model = url.searchParams.get('model') || '';
  if (!provider || !/^[a-zA-Z0-9._-]{1,128}$/.test(model)) return json({ error: 'Invalid provider or model.' }, 400);
  // The platform overwrites x-vercel-forwarded-for; do not trust client X-Forwarded-For.
  const ip = request.headers.get('x-vercel-forwarded-for')?.split(',')[0].trim();
  if (!ip && env.VERCEL) return json({ error: 'Unable to identify request origin.' }, 503);
  const bucket = `ultron:access:${ip || 'local'}`;
  try {
    const script = "local n=redis.call('INCR',KEYS[1]); if n==1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end; return n";
    const result = await fetch(env.UPSTASH_REDIS_REST_URL, { method: 'POST', headers: { Authorization: `Bearer ${env.UPSTASH_REDIS_REST_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(['EVAL', script, 1, bucket, 600]) });
    const data = await result.json();
    if (!result.ok || typeof data.result !== 'number') throw new Error('Rate limit unavailable');
    if (data.result > 20) return json({ error: 'Too many attempts. Try again later.' }, 429);
  } catch { return json({ error: 'Access limiter unavailable.' }, 503); }
  const supplied = Buffer.from(request.headers.get('x-ultron-access-key') || '');
  const expected = Buffer.from(access);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return json({ error: 'Invalid access key.' }, 401);
  if (!env[provider.key]) return json({ error: 'Provider key is not configured.' }, 503);
  const contentLength = Number(request.headers.get('content-length') || 0);
  if (contentLength > 4000000) return json({ error: 'Request too large.' }, 413);
  const body = await request.text();
  if (Buffer.byteLength(body) > 4000000) return json({ error: 'Request too large.' }, 413);
  try { JSON.parse(body); } catch { return json({ error: 'Invalid JSON.' }, 400); }
  const headers = { 'Content-Type': 'application/json' };
  if (provider === providers.gemini) headers['x-goog-api-key'] = env[provider.key];
  if (provider === providers.openai) headers.Authorization = `Bearer ${env[provider.key]}`;
  if (provider === providers.anthropic) { headers['x-api-key'] = env[provider.key]; headers['anthropic-version'] = '2023-06-01'; }
  try {
    const upstream = await fetch(provider.url(model), { method: 'POST', headers, body, signal: request.signal });
    return new Response(upstream.body, { status: upstream.status, headers: { 'Content-Type': upstream.headers.get('content-type') || 'application/json', 'Cache-Control': 'no-store' } });
  } catch { return json({ error: 'Provider unavailable.' }, 502); }
}
