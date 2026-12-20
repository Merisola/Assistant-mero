import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = (server) => new Promise((resolve) => server.close(resolve));

test('dialog priority, typing fallback, protected fields and real popup windows', { timeout: 120000 }, async (t) => {
  const site = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    if (req.url === '/popup') return res.end('<title>Popup window</title><input aria-label="Popup input">');
    if (req.url === '/stable') return res.end('<title>Stable</title><button onclick="this.textContent=\'clicked\'">Stable target</button><script>setTimeout(() => history.pushState({}, "", "#later"), 3500)</script>');
    if (req.url === '/stale') return res.end(`<title>Stale</title><button onclick="this.textContent='clicked'">Stable target</button><div id="content">${Array.from({ length: 10 }, (_, i) => `<button>Old ${i}</button>`).join('')}</div><script>setTimeout(() => { history.pushState({}, '', '#new-screen'); document.querySelector('#content').innerHTML = '${Array.from({ length: 10 }, (_, i) => `<button>New ${i}</button>`).join('')}'; }, 3500)</script>`);
    res.end(`<!doctype html><title>Modal fixture</title>
      <button onclick="document.querySelector('dialog').showModal(); history.pushState({},'', '#modal')">Open modal</button>
      <button onclick="window.open('/popup','test-popup','width=400,height=300')">Open popup</button>
      ${Array.from({ length: 90 }, (_, i) => `<button>Background ${i}</button>`).join('')}
      <dialog><form><input aria-label="Modal entry"><input aria-label="Code" autocomplete="one-time-code"><input aria-label="Card" autocomplete="cc-given-name"><button id="submit" disabled>Submit</button><button type="button" onclick="document.querySelector('dialog').close()">Close modal</button></form></dialog>
      <script>let keyed = false; const input = document.querySelector('[aria-label="Modal entry"]'); input.addEventListener('keydown', () => keyed = true); input.addEventListener('input', () => { if (!keyed) input.value = ''; document.querySelector('#submit').disabled = !input.value; });</script>`);
  });
  const sitePort = await listen(site);
  t.after(() => close(site));
  const reserve = http.createServer();
  const port = await listen(reserve);
  await close(reserve);
  const bridge = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
    env: { ...process.env, WEB_BRIDGE_PORT: String(port), WEB_BRIDGE_TOKEN: 'test-token', WEB_BRIDGE_ALLOWLIST: '127.0.0.1', WEB_BRIDGE_DENYLIST: '', WEB_BRIDGE_CDP: 'false', WEB_BRIDGE_HEADLESS: 'true' }, stdio: 'ignore',
  });
  t.after(() => bridge.kill());
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 100 && !ready; i++) {
    try { ready = (await fetch(`${base}/health`)).ok; } catch { await new Promise((resolve) => setTimeout(resolve, 100)); }
  }
  assert.ok(ready);
  const post = async (path, body) => (await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Action-Token': 'test-token' }, body: JSON.stringify(body) })).json();
  const ref = (page, label) => page.snapshot.split('\n').find((line) => line.includes(label))?.match(/^\[(e\d+)\]/)?.[1];
  const act = (page, op, label, text) => post('/act', { op, ref: ref(page, label), text, expectedUrl: page.url, expectedNav: page.navSeq, expectedSnapshot: page.snapshotId });
  let page = await post('/browse', { url: `http://127.0.0.1:${sitePort}` });
  assert.equal(page.ok, true, page.error);
  assert.ok(page.interactiveFound > page.interactiveShown);
  page = await act(page, 'click', 'Open modal');
  assert.equal(page.ok, true, page.error);
  assert.match(page.url, /#modal$/);
  assert.match(page.snapshot.split('\n')[0], /in dialog/);
  assert.match(page.snapshot, /Modal entry.*\(in dialog\)/);
  assert.match(page.snapshot, /Background 0.*\(behind dialog\)/);
  assert.equal(page.interactiveShown, 80);
  assert.ok(page.interactiveFound > 80);
  const code = await act(page, 'type', 'Code', '123456');
  assert.equal(code.code, 'BLOCKED');
  const card = await act(page, 'type', 'Card', 'test');
  assert.equal(card.code, 'BLOCKED');
  page = await act(page, 'type', 'Modal entry', 'hello');
  assert.equal(page.ok, true, page.error);
  assert.equal(page.typingMethod, 'keystrokes');
  assert.equal(page.submitState.before[0], false);
  assert.equal(page.submitState.after[0], true);
  page = await act(page, 'click', 'Close modal');
  assert.equal(page.ok, true, page.error);
  page = await act(page, 'click', 'Open popup');
  assert.equal(page.ok, true, page.error);
  assert.equal(page.title, 'Popup window');
  assert.match(page.summary, /new tab/);
  page = await act(page, 'type', 'Popup input', 'popup text');
  assert.equal(page.ok, true, page.error);
  page = await post('/browse', { url: `http://127.0.0.1:${sitePort}/stable` });
  await new Promise((resolve) => setTimeout(resolve, 2200));
  page = await act(page, 'click', 'Stable target');
  assert.equal(page.ok, true, page.error);
  assert.match(page.url, /#later$/);
  page = await post('/browse', { url: `http://127.0.0.1:${sitePort}/stale` });
  await new Promise((resolve) => setTimeout(resolve, 2200));
  const stale = await act(page, 'click', 'Stable target');
  assert.equal(stale.code, 'STALE_PAGE');
  assert.match(stale.freshPage.snapshot, /New 0/);
  assert.match(stale.freshPage.snapshot, /Stable target/);
});
