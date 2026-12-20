import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('bridge rejects unauthorized requests, invalid hosts and origins', async (t) => {
  const reserve = http.createServer();
  await new Promise((resolve) => reserve.listen(0, '127.0.0.1', resolve));
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  const bridge = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
    env: { ...process.env, CONTEXT_BRIDGE_PORT: String(port), CONTEXT_BRIDGE_TOKEN: 'test-token', CONTEXT_NOTES_DIR: '', CONTEXT_TASKS_FILE: '', CONTEXT_FINANCE_CSV: '', CONTEXT_CALENDAR_ICS_URL: '' }, stdio: 'ignore',
  });
  t.after(() => bridge.kill());
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { try { await fetch(base + '/health'); break; } catch { await new Promise((resolve) => setTimeout(resolve, 50)); } }
  assert.equal((await fetch(base + '/health')).status, 401);
  assert.equal((await fetch(base + '/health', { headers: { 'X-Action-Token': 'test-token', Origin: 'https://evil.example' } })).status, 403);
  const hostStatus = await new Promise((resolve, reject) => {
    const request = http.get(base + '/health', { headers: { 'X-Action-Token': 'test-token', Host: 'evil.example' } }, (res) => { res.resume(); resolve(res.statusCode); });
    request.on('error', reject);
  });
  assert.equal(hostStatus, 403);
  const health = await (await fetch(base + '/health', { headers: { 'X-Action-Token': 'test-token' } })).json();
  assert.equal(health.sources.length, 4);
  const invalid = await fetch(base + '/call', { method: 'POST', headers: { 'X-Action-Token': 'test-token', 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'bogus', args: {} }) });
  assert.equal(invalid.status, 400);
});
