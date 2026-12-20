import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { handleAI } from './aiProxy.mjs';

const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });
const env = { ULTRON_ACCESS_KEY: 'secret', UPSTASH_REDIS_REST_URL: 'https://redis.example', UPSTASH_REDIS_REST_TOKEN: 'redis-secret', GEMINI_API_KEY: 'provider-secret' };
const request = (key = 'secret') => new Request('https://example.com/api/ai?provider=gemini&model=test-model', { method: 'POST', headers: { 'x-ultron-access-key': key }, body: '{}' });

test('fails closed without access key or limiter', async () => {
  assert.equal((await handleAI(request(), {})).status, 503);
  assert.equal((await handleAI(request(), { ...env, UPSTASH_REDIS_REST_TOKEN: '' })).status, 503);
});
test('rejects wrong access key without contacting provider', async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return Response.json({ result: 1 }); };
  assert.equal((await handleAI(request('wrong'), env)).status, 401);
  assert.equal(calls, 1);
});
test('fails closed on limiter failure and rejects excess attempts', async () => {
  globalThis.fetch = async () => { throw new Error('offline'); };
  assert.equal((await handleAI(request(), env)).status, 503);
  globalThis.fetch = async () => Response.json({ result: 21 });
  assert.equal((await handleAI(request(), env)).status, 429);
});
test('streams provider response with server key', async () => {
  let calls = 0;
  globalThis.fetch = async (url, options) => {
    if (++calls === 1) return Response.json({ result: 1 });
    assert.match(url, /^https:\/\/generativelanguage\.googleapis\.com\//);
    assert.equal(options.headers['x-goog-api-key'], 'provider-secret');
    return new Response('data: test\n\n', { headers: { 'content-type': 'text/event-stream' } });
  };
  const result = await handleAI(request(), env);
  assert.equal(await result.text(), 'data: test\n\n');
});
