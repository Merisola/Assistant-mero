import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = (server) => new Promise((resolve) => server.close(resolve));

test('browser actions follow SPA routes, popups and forms; visible-text fallback remains guarded', { timeout: 90000 }, async (t) => {
  const fixture = http.createServer((req, res) => {
    if (req.url === '/missing') { res.writeHead(404, { 'Content-Type': 'text/html' }); res.end('<title>Missing</title>Missing'); return; }
    if (req.url.startsWith('/result')) { res.end('<title>Results</title>Submitted'); return; }
    res.setHeader('Content-Type', 'text/html');
    res.end(`<!doctype html><title>Fixture</title>
      <button onclick="history.pushState({}, '', '/spa');document.querySelector('#state').textContent='SPA changed'">SPA</button>
      <a href="/missing" target="_blank">Missing link</a>
      <form action="/result"><input name="q"><button>Submit search</button></form>
      <div id="shadow"></div><div id="state">Initial</div>
      <form><input type="password"><div onclick="void 0">Protected action</div></form>
      <script>const root = document.querySelector('#shadow').attachShadow({mode:'open'}); const control = document.createElement('div'); control.textContent = 'Hidden control'; control.onclick = () => control.textContent = 'Found it'; root.append(control)</script>`);
  });
  const sitePort = await listen(fixture);
  t.after(() => close(fixture));
  const reserve = http.createServer();
  const bridgePort = await listen(reserve);
  await close(reserve);
  const bridge = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
    env: { ...process.env, WEB_BRIDGE_PORT: String(bridgePort), WEB_BRIDGE_TOKEN: 'test-token', WEB_BRIDGE_ALLOWLIST: '127.0.0.1', WEB_BRIDGE_DENYLIST: '', WEB_BRIDGE_CDP: 'false', WEB_BRIDGE_HEADLESS: 'true' },
    stdio: 'ignore',
  });
  t.after(() => bridge.kill());
  const base = `http://127.0.0.1:${bridgePort}`;
  const site = `http://127.0.0.1:${sitePort}`;
  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) {
    try { ready = (await fetch(`${base}/health`)).ok; } catch { await new Promise((resolve) => setTimeout(resolve, 100)); }
  }
  assert.ok(ready, 'bridge started');
  const post = async (path, data) => (await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Action-Token': 'test-token' }, body: JSON.stringify(data) })).json();
  const ref = (snapshot, label) => snapshot.split('\n').find((line) => line.includes(label))?.match(/^\[(e\d+)\]/)?.[1];
  let page = await post('/browse', { url: site });
  assert.equal(page.ok, true, page.error);
  page = await post('/act', { op: 'click', ref: ref(page.snapshot, 'SPA'), expectedUrl: page.url });
  assert.match(page.url, /\/spa$/);
  assert.match(page.text, /SPA changed/);
  const found = await post('/find', { text: 'Hidden control', expectedUrl: page.url });
  assert.equal(found.ok, true, found.error);
  page = await post('/act', { op: 'click', ref: found.ref, expectedUrl: page.url });
  assert.equal(page.ok, true, page.error);
  const protectedResult = await post('/find', { text: 'Protected action', expectedUrl: page.url });
  assert.equal(protectedResult.code, 'BLOCKED');
  page = await post('/act', { op: 'submit', ref: ref(page.snapshot, 'textbox'), expectedUrl: page.url });
  assert.match(page.url, /\/result/);
  assert.equal(page.title, 'Results');
  page = await post('/browse', { url: site });
  page = await post('/act', { op: 'click', ref: ref(page.snapshot, 'Missing link'), expectedUrl: page.url });
  assert.match(page.url, /\/missing$/);
  assert.equal(page.httpStatus, 404);
  assert.match(page.summary, /new tab/);
});
