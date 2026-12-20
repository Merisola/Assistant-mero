import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('bridge rejects unauthorized requests, invalid hosts and origins', async (t) => {
  const reserve = http.createServer();
  await new Promise((resolve) => reserve.listen(0, '127.0.0.1', resolve));
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  const bridge = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
    env: { ...process.env, CONTEXT_BRIDGE_PORT: String(port), CONTEXT_BRIDGE_TOKEN: 'test-token', CONTEXT_NOTES_DIR: '', CONTEXT_TASKS_FILE: '', CONTEXT_FINANCE_CSV: '', CONTEXT_CALENDAR_ICS_URL: '', CONTEXT_DRAFTS_DIR: '' }, stdio: 'ignore',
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
  assert.equal(health.sources.length, 5);
  const invalid = await fetch(base + '/call', { method: 'POST', headers: { 'X-Action-Token': 'test-token', 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'bogus', args: {} }) });
  assert.equal(invalid.status, 400);
});

test('drafts require explicit permission and save new files only in the configured directory', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ultron-draft-test-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const bridgeDir = path.join(dir, 'bridge', 'context');
  const contextDir = path.join(dir, 'context');
  const draftsDir = path.join(dir, 'drafts');
  await Promise.all([fs.mkdir(bridgeDir, { recursive: true }), fs.mkdir(contextDir), fs.mkdir(draftsDir)]);
  const sourceUrl = pathToFileURL(fileURLToPath(new URL('./sources.mjs', import.meta.url))).href;
  const source = (await fs.readFile(fileURLToPath(new URL('./server.mjs', import.meta.url)), 'utf8')).replace("'./sources.mjs'", JSON.stringify(sourceUrl));
  const serverPath = path.join(bridgeDir, 'server.mjs');
  await fs.writeFile(serverPath, source);
  const context = { version: 1, profile: { name: '', timezone: '', locale: '' }, routines: [], priorities: [], constraints: [], permissions: { withoutAsking: [], askFirst: [], never: [] }, instructions: '' };
  const writeContext = () => fs.writeFile(path.join(contextDir, 'user-context.json'), JSON.stringify(context));
  await writeContext();
  const reserve = http.createServer();
  await new Promise((resolve) => reserve.listen(0, '127.0.0.1', resolve));
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  const bridge = spawn(process.execPath, [serverPath], { env: { ...process.env, CONTEXT_BRIDGE_PORT: String(port), CONTEXT_BRIDGE_TOKEN: 'test-token', CONTEXT_NOTES_DIR: '', CONTEXT_TASKS_FILE: '', CONTEXT_FINANCE_CSV: '', CONTEXT_CALENDAR_ICS_URL: '', CONTEXT_DRAFTS_DIR: draftsDir }, stdio: 'ignore' });
  t.after(() => bridge.kill());
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) { try { await fetch(base + '/health'); break; } catch { await new Promise((resolve) => setTimeout(resolve, 50)); } }
  const call = (args) => fetch(base + '/call', { method: 'POST', headers: { 'X-Action-Token': 'test-token', 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'notes_create_draft', args }) });
  assert.equal((await call({ content: 'denied' })).status, 403);
  context.permissions.withoutAsking.push('draft_notes');
  context.permissions.askFirst.push('draft_notes');
  await writeContext();
  assert.equal((await call({ content: 'still denied' })).status, 403);
  context.permissions.askFirst.length = 0;
  context.permissions.never.push('draft_notes');
  await writeContext();
  assert.equal((await call({ content: 'never' })).status, 403);
  context.permissions.never.length = 0;
  await writeContext();
  assert.equal((await call({ content: 'x', path: '../escape.md' })).status, 400);
  assert.equal((await call({ content: 'x'.repeat(12001) })).status, 400);
  const content = '# Report\n' + 'evidence '.repeat(100);
  const first = await (await call({ content })).json();
  const second = await (await call({ content: 'Second draft' })).json();
  assert.equal(first.ok, true);
  assert.equal(path.dirname(first.result.path), draftsDir);
  assert.notEqual(first.result.path, second.result.path);
  assert.equal(await fs.readFile(first.result.path, 'utf8'), content);
  assert.equal(await fs.readFile(second.result.path, 'utf8'), 'Second draft');
});
