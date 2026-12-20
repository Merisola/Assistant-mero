import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('domain decisions are first-write-wins and expiry is distinct', { timeout: 35000 }, async (t) => {
  const reserve = http.createServer();
  await new Promise((resolve) => reserve.listen(0, '127.0.0.1', resolve));
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  const bridge = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
    env: { ...process.env, WEB_BRIDGE_PORT: String(port), WEB_BRIDGE_TOKEN: 'test-token', WEB_BRIDGE_ALLOWLIST: '', WEB_BRIDGE_DENYLIST: '', WEB_BRIDGE_CDP: 'false' },
    stdio: 'ignore',
  });
  t.after(() => bridge.kill());
  const base = `http://127.0.0.1:${port}`;
  const headers = { 'Content-Type': 'application/json', 'X-Action-Token': 'test-token' };
  const post = async (path, body) => (await fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) })).json();
  const pending = async () => (await (await fetch(base + '/pending', { headers })).json()).pending;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/health')).ok) break; } catch { /* starting */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const waitForPending = async () => {
    for (let i = 0; i < 100; i++) {
      const items = await pending();
      if (items.length) return items[0];
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('No approval request appeared');
  };
  const browse = post('/browse', { url: 'http://first.invalid/' });
  const first = await waitForPending();
  assert.equal((await post('/decide', { id: first.id, decision: 'deny' })).ok, true);
  assert.equal((await post('/decide', { id: first.id, decision: 'allow' })).code, 'ALREADY_DECIDED');
  assert.equal((await browse).code, 'DOMAIN_NOT_ALLOWED');
  const expiryBrowse = post('/browse', { url: 'http://second.invalid/' });
  const second = await waitForPending();
  assert.equal((await expiryBrowse).code, 'APPROVAL_TIMEOUT');
  assert.equal((await post('/decide', { id: second.id, decision: 'allow' })).code, 'EXPIRED');
});
