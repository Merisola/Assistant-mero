#!/usr/bin/env node
/**
 * Ultron Web Bridge — local-only Playwright helper for the browsing agent.
 *
 * Runs an HTTP server strictly on 127.0.0.1 (never 0.0.0.0). The web app asks
 * it to browse pages and, after the user approves an action card, to click /
 * type / submit. The browser it controls is isolated from the user's own
 * browser profile and only ever reaches domains on a default-deny allowlist.
 *
 * Endpoints
 *   GET  /health  -> {"ok": true, "service": "ultron-web-bridge", "allowlist": [...]}
 *   POST /browse  -> {url?}                     header: X-Action-Token
 *                    navigates (or refreshes) -> {ok, url, title, snapshot, text, screenshot}
 *   POST /act     -> {op: click|type|submit|back, ref?, text?}
 *                    guarded page action -> same page bundle, or 403 {code: "BLOCKED"}
 *   POST /close   -> closes the Playwright browser
 *
 * Config (.env.local in the repo root; real env vars override):
 *   VITE_ACTION_BRIDGE_TOKEN / ACTION_BRIDGE_TOKEN   shared token (required)
 *   VITE_WEB_BRIDGE_TOKEN / WEB_BRIDGE_TOKEN         optional separate token
 *   WEB_BRIDGE_PORT                                  default 8766
 *   WEB_BRIDGE_ALLOWLIST                             comma-separated domains
 *                                                    (unset = safe defaults, empty = deny all)
 *   WEB_BRIDGE_HEADLESS                              "false" to show the browser
 *   WEB_BRIDGE_BROWSER                               chromium | chrome | msedge
 *
 * Security notes
 *   - Loopback bind only, Host must be loopback, non-allowlisted Origin -> 403.
 *   - X-Action-Token compared in constant time. Body limited to 16 KB.
 *   - Every network request the browser makes (top-level, redirects, iframes,
 *     XHR, subresources) goes through a route handler that aborts any host not
 *     on the allowlist. Only http(s) URLs can be opened.
 *   - The browser context is fresh (no user cookies/logins), downloads are
 *     refused, and JS dialogs are auto-dismissed.
 *   - Hard denylist is enforced here (not in the browser UI): no typing into
 *     password/payment fields, no submitting password/payment forms, no
 *     clicking payments/purchases, account deletion/destructive actions, or
 *     executable downloads. Even an approved card cannot bypass it.
 */

import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const ENV_FILE = path.join(ROOT, '.env.local');

const ALLOWED_ORIGINS = new Set([
  'http://localhost:5173',
  'http://localhost:4173',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:4173',
]);
const ALLOWED_HOSTNAMES = new Set(['127.0.0.1', 'localhost']);
const MAX_BODY_BYTES = 16384;
const MAX_TEXT_CHARS = 4000;
const MAX_INTERACTIVE = 80;
const MAX_HEADINGS = 12;
const MAX_TYPE_CHARS = 500;
const MAX_URL_CHARS = 2048;
const NAV_TIMEOUT_MS = 20000;
const ACTION_TIMEOUT_MS = 10000;
const SCREENSHOT_QUALITY = 65;
const DEFAULT_PORT = 8766;
const DEFAULT_ALLOWLIST = [
  'example.com',
  'wikipedia.org',
  'wikimedia.org',
  'developer.mozilla.org',
  'docs.python.org',
  'nodejs.org',
];

/* ------------------------------------------------------------------ */
/* config                                                              */
/* ------------------------------------------------------------------ */

function readEnvFile(file) {
  const values = {};
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#') || !t.includes('=')) continue;
      const i = t.indexOf('=');
      const key = t.slice(0, i).trim();
      let value = t.slice(i + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      values[key] = value;
    }
  } catch {
    /* missing file is fine */
  }
  return values;
}

const FILE_ENV = readEnvFile(ENV_FILE);

function rawSetting(name) {
  if (Object.prototype.hasOwnProperty.call(process.env, name)) return process.env[name];
  if (Object.prototype.hasOwnProperty.call(FILE_ENV, name)) return FILE_ENV[name];
  return undefined;
}

function setting(name, fallback = '') {
  const v = rawSetting(name);
  return v === undefined ? fallback : String(v).trim();
}

const TOKEN =
  setting('WEB_BRIDGE_TOKEN') ||
  setting('VITE_WEB_BRIDGE_TOKEN') ||
  setting('ACTION_BRIDGE_TOKEN') ||
  setting('VITE_ACTION_BRIDGE_TOKEN');
const RAW_PORT = Number(setting('WEB_BRIDGE_PORT', String(DEFAULT_PORT)));
const PORT = Number.isInteger(RAW_PORT) && RAW_PORT > 0 && RAW_PORT < 65536 ? RAW_PORT : DEFAULT_PORT;
const HEADLESS = setting('WEB_BRIDGE_HEADLESS', 'true').toLowerCase() !== 'false';
const PREFERRED_BROWSER = setting('WEB_BRIDGE_BROWSER').toLowerCase();

function parseAllowlist(raw) {
  const source = raw === undefined ? DEFAULT_ALLOWLIST.join(',') : raw;
  const out = [];
  for (const item of String(source).split(',')) {
    let d = item.trim().toLowerCase();
    if (!d) continue;
    d = d.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').split('/')[0];
    d = d.replace(/^\*\./, '').replace(/^\./, '').replace(/:\d+$/, '');
    if (!d || /\s/.test(d)) continue;
    if (!out.includes(d)) out.push(d);
  }
  return out;
}

const ALLOWLIST = parseAllowlist(rawSetting('WEB_BRIDGE_ALLOWLIST'));

function hostAllowed(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (!host) return false;
  return ALLOWLIST.some((d) => host === d || host.endsWith('.' + d));
}

/* ------------------------------------------------------------------ */
/* hard denylist (server side, enforced before any browser action)     */
/* ------------------------------------------------------------------ */

const PASSWORD_AUTOCOMPLETE = /(?:^|\s)(current-password|new-password|one-time-code)(?:\s|$)/i;
const PASSWORD_HINT = /\b(password|passwd|passcode|pwd)\b/i;
const PAYMENT_AUTOCOMPLETE = /(?:^|\s)(cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year|cc-name|cc-type)(?:\s|$)/i;
const PAYMENT_HINT =
  /\b(cvv|cvc|csc|security code|card number|credit card|debit card|cardholder|expiry date|expiration date|routing number|iban|account number|sort code)\b/i;

const EXEC_EXT =
  /\.(exe|msi|msp|bat|cmd|com|scr|ps1|psm1|vbs|vbe|wsf|wsh|hta|dll|jar|reg|lnk|pif|cpl|msc|apk|dmg|pkg|appimage|deb|rpm|run|sh)(?:[?#].*)?$/i;
const EXECUTABLE_LABEL =
  /\b(download|run|open|install|execute)\b[^.]{0,30}\b(executable|installer|setup|\.?exe|\.?msi|\.?bat|\.?cmd|\.?ps1|\.?vbs|\.?scr|\.?jar)\b|\.(exe|msi|msp|bat|cmd|scr|ps1|vbs|wsf|hta|dll|jar|reg|lnk|pif|cpl|msc|apk|dmg|pkg|appimage|deb|rpm)\b/i;
const DESTRUCTIVE_CLICK =
  /\b(delete|close|deactivate|terminate|remove|cancel)\s+(my\s+|the\s+|this\s+|your\s+)?account\b|\bdelete\s+(all|everything|my\s+data|my\s+files|my\s+history|my\s+posts)\b|\bpermanently\s+delete\b|\bdelete\s+forever\b|\berase\s+(all|everything|my\s+data)\b|\b(wipe|reset)\s+(all|everything|my\s+data)\b/i;
const PAYMENT_CLICK =
  /\b(pay\s+now|pay\s+\$|place\s+(your\s+)?order|buy\s+now|checkout|check\s+out|purchase|subscribe\s+now|confirm\s+(payment|purchase|order|subscription)|complete\s+(purchase|payment|order)|send\s+money|transfer\s+money|wire\s+money|add\s+payment\s+method|manage\s+payment|donate\s+now|start\s+(free\s+)?trial|place\s+bid)\b/i;

const BLOCK_EXEC = 'Executable downloads or launches are blocked (hard denylist).';
const BLOCK_DESTRUCTIVE = 'Account deletion and destructive actions are blocked (hard denylist).';
const BLOCK_PAYMENT = 'Payments and purchases are blocked (hard denylist).';
const BLOCK_PASSWORD_FIELD = 'Password fields are blocked (hard denylist).';
const BLOCK_PAYMENT_FIELD = 'Payment fields are blocked (hard denylist).';
const BLOCK_PASSWORD_FORM = 'Submitting password or login forms is blocked (hard denylist).';
const BLOCK_PAYMENT_FORM = 'Submitting payment forms is blocked (hard denylist).';

function guardClick(info) {
  const label = info.label || '';
  const href = info.href || '';
  const download = info.download || '';
  if (EXEC_EXT.test(href) || EXEC_EXT.test(download) || EXECUTABLE_LABEL.test(label)) return BLOCK_EXEC;
  if (DESTRUCTIVE_CLICK.test(label)) return BLOCK_DESTRUCTIVE;
  if (PAYMENT_CLICK.test(label)) return BLOCK_PAYMENT;
  return null;
}

function guardType(info) {
  const ac = info.autocomplete || '';
  const hint = info.hint || '';
  if (info.type === 'password' || PASSWORD_AUTOCOMPLETE.test(ac) || PASSWORD_HINT.test(hint)) {
    return BLOCK_PASSWORD_FIELD;
  }
  if (PAYMENT_AUTOCOMPLETE.test(ac) || PAYMENT_HINT.test(hint)) return BLOCK_PAYMENT_FIELD;
  if (!info.editable) return null; // caller reports "not a text field"
  if (info.disabled || info.readOnly) return null; // caller reports read-only
  return null;
}

function guardSubmit(info) {
  const label = info.label || '';
  if (EXECUTABLE_LABEL.test(label)) return BLOCK_EXEC;
  if (DESTRUCTIVE_CLICK.test(label)) return BLOCK_DESTRUCTIVE;
  if (PAYMENT_CLICK.test(label)) return BLOCK_PAYMENT;
  if (info.hasPassword) return BLOCK_PASSWORD_FORM;
  if (info.hasPayment) return BLOCK_PAYMENT_FORM;
  return null;
}

/* ------------------------------------------------------------------ */
/* browser session                                                     */
/* ------------------------------------------------------------------ */

let browser = null;
let context = null;
let page = null;
let browserLabel = '';
let queue = Promise.resolve();
let lastBlockedHost = '';

function runExclusive(task) {
  const run = queue.then(task, task);
  queue = run.then(
    () => {},
    () => {},
  );
  return run;
}

function firstLine(err) {
  return String((err && err.message) || err || 'unknown error')
    .split(/\r?\n/)[0]
    .slice(0, 240);
}

async function launchBrowser() {
  const attempts = [];
  if (PREFERRED_BROWSER) {
    attempts.push({
      label: PREFERRED_BROWSER,
      opts: {
        headless: HEADLESS,
        ...(PREFERRED_BROWSER === 'chromium' ? {} : { channel: PREFERRED_BROWSER }),
      },
    });
  } else {
    attempts.push({ label: 'chromium', opts: { headless: HEADLESS } });
    attempts.push({ label: 'chrome', opts: { headless: HEADLESS, channel: 'chrome' } });
    attempts.push({ label: 'msedge', opts: { headless: HEADLESS, channel: 'msedge' } });
  }
  let lastErr = null;
  for (const attempt of attempts) {
    try {
      const b = await chromium.launch(attempt.opts);
      return { browser: b, label: attempt.label };
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    `Could not launch a browser (${firstLine(lastErr)}). Run "cd bridge/web && npx playwright install chromium" or install Chrome.`,
  );
}

function wirePage(p) {
  p.setDefaultTimeout(ACTION_TIMEOUT_MS);
  p.setDefaultNavigationTimeout(NAV_TIMEOUT_MS);
  p.on('dialog', (d) => {
    log(`dismissed ${d.type()} dialog`);
    d.dismiss().catch(() => {});
  });
  p.on('download', (d) => {
    log(`blocked download: ${d.suggestedFilename().slice(0, 80)}`);
    d.cancel().catch(() => {});
  });
  p.on('crash', () => log('page crashed'));
}

async function ensurePage() {
  if (page && !page.isClosed()) return page;
  if (!browser || !browser.isConnected()) {
    const launched = await launchBrowser();
    browser = launched.browser;
    browserLabel = launched.label;
    log(`browser launched (${browserLabel}, headless=${HEADLESS})`);
    browser.on('disconnected', () => {
      browser = null;
      context = null;
      page = null;
    });
    context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      acceptDownloads: false,
      serviceWorkers: 'block',
      locale: 'en-US',
    });
    await context.route('**/*', (route) => {
      const req = route.request();
      let u;
      try {
        u = new URL(req.url());
      } catch {
        route.abort().catch(() => {});
        return;
      }
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        route.continue().catch(() => {});
        return;
      }
      if (hostAllowed(u.hostname)) {
        route.continue().catch(() => {});
        return;
      }
      lastBlockedHost = u.hostname;
      route.abort('blockedbyclient').catch(() => {});
    });
    if (typeof context.routeWebSocket === 'function') {
      await context.routeWebSocket('**/*', (ws) => {
        let host = '';
        try {
          host = new URL(ws.url()).hostname;
        } catch {
          /* ignore */
        }
        if (host && hostAllowed(host)) ws.connectToServer();
        else ws.close().catch(() => {});
      });
    }
    context.on('page', (p) => {
      if (p === page) return;
      wirePage(p);
      page = p;
      log('switched to new tab');
    });
  }
  const p = await context.newPage();
  wirePage(p);
  page = p;
  return p;
}

async function closeBrowser() {
  const b = browser;
  browser = null;
  context = null;
  page = null;
  browserLabel = '';
  if (b) await b.close().catch(() => {});
}

async function settle(p) {
  await p.waitForLoadState('domcontentloaded', { timeout: 6000 }).catch(() => {});
  await p.waitForLoadState('networkidle', { timeout: 2000 }).catch(() => {});
  await p.waitForTimeout(200).catch(() => {});
}

/* ------------------------------------------------------------------ */
/* page snapshot (runs inside the page)                                */
/* ------------------------------------------------------------------ */

function snapshotInPage(args) {
  const doc = document;
  const maxInteractive = args.maxInteractive;
  const maxHeadings = args.maxHeadings;
  const maxText = args.maxText;

  const norm = (s) =>
    String(s == null ? '' : s)
      .replace(/\s+/g, ' ')
      .trim();
  const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

  try {
    doc.querySelectorAll('[data-ultron-ref]').forEach((el) => el.removeAttribute('data-ultron-ref'));
  } catch {
    /* ignore */
  }

  const isVisible = (el) => {
    if (!(el instanceof Element)) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
    if (el.closest('[aria-hidden="true"]')) return false;
    return true;
  };

  const inputType = (el) => (el.getAttribute('type') || 'text').toLowerCase();

  const isSensitiveField = (el) => {
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    if (
      /(^|\s)(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year|cc-name|cc-type)(\s|$)/.test(
        ac,
      )
    ) {
      return true;
    }
    const hint = norm(
      [el.getAttribute('name'), el.id, el.getAttribute('placeholder'), el.getAttribute('aria-label')]
        .filter(Boolean)
        .join(' '),
    ).toLowerCase();
    return /\b(password|passwd|passcode|pwd|cvv|cvc|csc|security code|card number|credit card|debit card|cardholder|routing number|account number|ssn|social security)\b/.test(
      hint,
    );
  };

  const roleFor = (el) => {
    const explicit = norm(el.getAttribute('role')).split(' ')[0];
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') return el.hasAttribute('href') ? 'link' : '';
    if (tag === 'button' || tag === 'summary') return 'button';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'select') return 'combobox';
    if (tag === 'input') {
      const t = inputType(el);
      if (t === 'button' || t === 'submit' || t === 'reset' || t === 'image') return 'button';
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'range') return 'slider';
      if (t === 'file') return 'file-upload';
      if (t === 'password') return 'password-field';
      if (t === 'search') return 'searchbox';
      if (t === 'hidden') return '';
      return 'textbox';
    }
    if (/^h[1-6]$/.test(tag)) return 'heading';
    if (tag === 'nav') return 'navigation';
    if (tag === 'main') return 'main';
    if (el.isContentEditable) return 'textbox';
    return '';
  };

  const accessibleName = (el) => {
    const tag = el.tagName.toLowerCase();
    const aria = norm(el.getAttribute('aria-label'));
    if (aria) return aria;
    const labelledby = el.getAttribute('aria-labelledby');
    if (labelledby) {
      const t = norm(
        labelledby
          .split(/\s+/)
          .map((id) => (doc.getElementById(id) || {}).textContent || '')
          .join(' '),
      );
      if (t) return t;
    }
    if (el.labels && el.labels.length) {
      let t = '';
      for (const lab of el.labels) {
        const clone = lab.cloneNode(true);
        clone.querySelectorAll('select, option, input, textarea').forEach((n) => n.remove());
        t += ' ' + (clone.textContent || '');
      }
      t = norm(t);
      if (t) return t;
    }
    if (tag === 'input' && ['button', 'submit', 'reset'].includes(inputType(el))) {
      return norm(el.value);
    }
    if (tag === 'select') {
      return norm(el.getAttribute('title')) || norm(el.getAttribute('name'));
    }
    const txt = norm(el.innerText || el.textContent);
    if (txt) return txt;
    const imgAlt = el.querySelector ? el.querySelector('img[alt]') : null;
    if (imgAlt) {
      const a = norm(imgAlt.getAttribute('alt'));
      if (a) return a;
    }
    if (tag === 'input' || tag === 'textarea') {
      return norm(el.getAttribute('placeholder')) || norm(el.getAttribute('title'));
    }
    return norm(el.getAttribute('title'));
  };

  const INTERACTIVE_SEL = [
    'a[href]',
    'button',
    'input:not([type="hidden"])',
    'select',
    'textarea',
    'summary',
    '[contenteditable="true"]',
    '[contenteditable=""]',
    '[role="button"]',
    '[role="link"]',
    '[role="textbox"]',
    '[role="searchbox"]',
    '[role="checkbox"]',
    '[role="radio"]',
    '[role="combobox"]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="switch"]',
  ].join(', ');

  const seen = new Set();
  const interactive = [];
  for (const el of doc.querySelectorAll(INTERACTIVE_SEL)) {
    if (seen.has(el)) continue;
    seen.add(el);
    if (!roleFor(el) || !isVisible(el)) continue;
    interactive.push(el);
  }
  const headings = [];
  for (const el of doc.querySelectorAll('h1, h2, h3, [role="heading"]')) {
    if (seen.has(el)) continue;
    if (!isVisible(el)) continue;
    seen.add(el);
    headings.push(el);
  }

  const chosen = [...interactive.slice(0, maxInteractive), ...headings.slice(0, maxHeadings)];
  chosen.sort((a, b) => {
    if (a === b) return 0;
    const pos = a.compareDocumentPosition(b);
    return pos & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
  });

  const lines = [];
  let n = 0;
  for (const el of chosen) {
    n += 1;
    const ref = 'e' + n;
    try {
      el.setAttribute('data-ultron-ref', ref);
    } catch {
      continue;
    }
    const role = roleFor(el);
    const tag = el.tagName.toLowerCase();
    const name = clip(accessibleName(el), 90);
    const bits = [`[${ref}] ${role}${name ? ' ' + JSON.stringify(name) : ''}`];
    const t = tag === 'input' ? inputType(el) : '';
    if (tag === 'a') {
      try {
        const u = new URL(el.href, location.href);
        bits.push('-> ' + clip(u.origin + u.pathname + u.search, 90));
      } catch {
        const href = el.getAttribute('href') || '';
        if (href) bits.push('-> ' + clip(href, 90));
      }
    }
    if (tag === 'input' || tag === 'textarea') {
      if (t === 'checkbox' || t === 'radio') {
        bits.push(el.checked ? '(checked)' : '(unchecked)');
      } else if (t === 'password' || isSensitiveField(el)) {
        bits.push('(typing blocked)');
      } else {
        const val = norm(el.value);
        bits.push(val ? `value=${JSON.stringify(clip(val, 60))}` : '(empty)');
      }
    } else if (el.isContentEditable) {
      const val = norm(el.innerText);
      bits.push(val ? `value=${JSON.stringify(clip(val, 60))}` : '(empty)');
    }
    if (tag === 'select') {
      const opts = [...el.options]
        .slice(0, 8)
        .map((o) => clip(norm(o.textContent) || o.value, 24))
        .filter(Boolean);
      if (opts.length) bits.push('options=[' + opts.join(' | ') + (el.options.length > 8 ? ' | …' : '') + ']');
      if (el.multiple) bits.push('(multi-select)');
    }
    if (tag === 'a' && el.hasAttribute('download')) bits.push('(download link)');
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') bits.push('(disabled)');
    if (el.required) bits.push('(required)');
    lines.push(bits.join(' '));
  }

  let text = '';
  try {
    text = (doc.body ? doc.body.innerText : '')
      .replace(/\r/g, '')
      .split('\n')
      .map((l) => l.replace(/[ \t]+/g, ' ').trim())
      .filter(Boolean)
      .join('\n');
  } catch {
    text = '';
  }
  if (text.length > maxText) text = text.slice(0, maxText) + '\n…[truncated]';

  return {
    url: location.href,
    title: clip(norm(doc.title), 200),
    snapshot: lines.length ? lines.join('\n') : '(no interactive elements found)',
    interactiveCount: n,
    text,
  };
}

async function collectBundle(p) {
  await settle(p);
  let data;
  try {
    data = await p.evaluate(snapshotInPage, {
      maxInteractive: MAX_INTERACTIVE,
      maxHeadings: MAX_HEADINGS,
      maxText: MAX_TEXT_CHARS,
    });
  } catch (err) {
    data = {
      url: p.url(),
      title: '',
      snapshot: '(could not read page: ' + firstLine(err) + ')',
      interactiveCount: 0,
      text: '',
    };
  }
  let screenshot = '';
  try {
    const shot = await p.screenshot({ type: 'jpeg', quality: SCREENSHOT_QUALITY, timeout: 8000 });
    screenshot = 'data:image/jpeg;base64,' + Buffer.from(shot).toString('base64');
  } catch {
    /* screenshot is best-effort */
  }
  return {
    url: typeof data.url === 'string' ? data.url : p.url(),
    title: typeof data.title === 'string' ? data.title : '',
    snapshot: typeof data.snapshot === 'string' ? data.snapshot : '',
    interactiveCount: typeof data.interactiveCount === 'number' ? data.interactiveCount : 0,
    text: typeof data.text === 'string' ? data.text : '',
    screenshot,
  };
}

/* ------------------------------------------------------------------ */
/* URL + response helpers                                              */
/* ------------------------------------------------------------------ */

function validateUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return { error: 'Missing url.' };
  let s = raw.trim();
  if (s.length > MAX_URL_CHARS) return { error: 'URL is too long.' };
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = 'https://' + s;
  let u;
  try {
    u = new URL(s);
  } catch {
    return { error: 'Invalid URL.' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { error: 'Only http(s) URLs can be browsed.', code: 'DOMAIN_NOT_ALLOWED' };
  }
  if (u.username || u.password) return { error: 'URLs with embedded credentials are not allowed.' };
  const host = u.hostname.toLowerCase();
  if (!hostAllowed(host)) {
    return {
      error: `Domain not on the web allowlist: ${host}. Allowed: ${ALLOWLIST.join(', ') || '(none)'}`,
      code: 'DOMAIN_NOT_ALLOWED',
    };
  }
  return { url: u.toString(), host };
}

function allowedOrigin(req) {
  const origin = String(req.headers.origin || '').trim();
  return !origin || ALLOWED_ORIGINS.has(origin);
}

function allowedHost(req) {
  const host = String(req.headers.host || '')
    .trim()
    .toLowerCase();
  if (!host) return false;
  return ALLOWED_HOSTNAMES.has(host.split(':')[0]);
}

function applyCors(req, res) {
  const origin = String(req.headers.origin || '').trim();
  if (ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Action-Token');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Max-Age', '600');
  }
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function tokenOk(provided) {
  if (!TOKEN || typeof provided !== 'string' || !provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(TOKEN, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function readJson(req, res) {
  const declared = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    sendJson(res, 413, { ok: false, error: 'Request body too large' });
    return null;
  }
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of req) {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        sendJson(res, 413, { ok: false, error: 'Request body too large' });
        return null;
      }
      chunks.push(chunk);
    }
  } catch {
    sendJson(res, 400, { ok: false, error: 'Could not read request body' });
    return null;
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    sendJson(res, 400, { ok: false, error: 'Invalid JSON' });
    return null;
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    sendJson(res, 400, { ok: false, error: 'Expected a JSON object' });
    return null;
  }
  return data;
}

function log(msg) {
  process.stdout.write(`[web-bridge] ${msg}\n`);
}

/* ------------------------------------------------------------------ */
/* route handlers                                                      */
/* ------------------------------------------------------------------ */

async function handleBrowse(req, res) {
  const body = await readJson(req, res);
  if (!body) return;
  const result = await runExclusive(async () => {
    lastBlockedHost = '';
    let targetUrl = null;
    if (body.url !== undefined) {
      const checked = validateUrl(body.url);
      if (checked.error) {
        return { status: 403, payload: { ok: false, error: checked.error, code: checked.code || 'BAD_URL' } };
      }
      targetUrl = checked.url;
    }
    let p;
    try {
      p = await ensurePage();
    } catch (err) {
      return { status: 503, payload: { ok: false, error: firstLine(err), code: 'BROWSER_UNAVAILABLE' } };
    }
    if (targetUrl) {
      try {
        await p.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
      } catch (err) {
        if (lastBlockedHost) {
          return {
            status: 403,
            payload: {
              ok: false,
              code: 'DOMAIN_NOT_ALLOWED',
              error: `Navigation was blocked: ${lastBlockedHost} is not on the web allowlist.`,
            },
          };
        }
        return { status: 502, payload: { ok: false, error: `Navigation failed: ${firstLine(err)}` } };
      }
      let finalHost = '';
      try {
        finalHost = new URL(p.url()).hostname;
      } catch {
        /* ignore */
      }
      if (!hostAllowed(finalHost)) {
        return {
          status: 403,
          payload: { ok: false, code: 'DOMAIN_NOT_ALLOWED', error: `Page landed on a non-allowlisted domain: ${finalHost}` },
        };
      }
    } else if (!p.url() || p.url() === 'about:blank') {
      return { status: 400, payload: { ok: false, error: 'No page is open yet. Provide a url to browse.' } };
    }
    const bundle = await collectBundle(p);
    return { status: 200, payload: { ok: true, ...bundle } };
  });
  if (result.payload.ok) log(`browse -> ${result.payload.url} (${result.payload.title || 'untitled'})`);
  sendJson(res, result.status, result.payload);
}

async function handleAct(req, res) {
  const body = await readJson(req, res);
  if (!body) return;
  const op = typeof body.op === 'string' ? body.op.trim().toLowerCase() : '';
  if (!['click', 'type', 'submit', 'back'].includes(op)) {
    sendJson(res, 400, { ok: false, error: 'Unknown op. Use click, type, submit or back.' });
    return;
  }
  let ref = '';
  if (op !== 'back') {
    ref = typeof body.ref === 'string' ? body.ref.trim() : '';
    if (!/^e\d{1,4}$/.test(ref)) {
      sendJson(res, 400, { ok: false, error: 'Invalid ref. Use a ref like "e3" from the latest snapshot.' });
      return;
    }
  }
  let text = '';
  if (op === 'type') {
    if (typeof body.text !== 'string' || body.text.length === 0) {
      sendJson(res, 400, { ok: false, error: 'Missing text to type.' });
      return;
    }
    if (body.text.length > MAX_TYPE_CHARS) {
      sendJson(res, 400, { ok: false, error: `Text is too long (max ${MAX_TYPE_CHARS} characters).` });
      return;
    }
    text = body.text;
  }

  const result = await runExclusive(async () => {
    lastBlockedHost = '';
    if (!page || page.isClosed()) {
      return { status: 409, payload: { ok: false, error: 'No page is open yet. Browse a URL first.' } };
    }
    const p = page;
    const blocked = (reason) => ({
      status: 403,
      payload: { ok: false, code: 'BLOCKED', error: reason },
    });

    if (op === 'back') {
      let went = null;
      try {
        went = await p.goBack({ waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
      } catch (err) {
        return { status: 502, payload: { ok: false, error: `Could not go back: ${firstLine(err)}` } };
      }
      if (!hostAllowed(new URL(p.url()).hostname)) {
        return { status: 403, payload: { ok: false, code: 'DOMAIN_NOT_ALLOWED', error: 'Back landed off the allowlist.' } };
      }
      const bundle = await collectBundle(p);
      return { status: 200, payload: { ok: true, action: 'back', summary: went ? 'went back' : 'no previous page', ...bundle } };
    }

    const loc = p.locator(`[data-ultron-ref="${ref}"]`).first();
    if ((await loc.count()) === 0) {
      return {
        status: 422,
        payload: {
          ok: false,
          error: `Element ${ref} is not on the current page (refs reset after every navigation or action). Call browse_page to refresh the snapshot.`,
        },
      };
    }

    if (op === 'click') {
      const info = await loc.evaluate((el) => {
        const norm = (s) =>
          String(s == null ? '' : s)
            .replace(/\s+/g, ' ')
            .trim();
        const a = el.closest('a[href]');
        const img = el.querySelector ? el.querySelector('img[alt]') : null;
        const tag = el.tagName.toLowerCase();
        return {
          label: norm(
            [
              el.getAttribute('aria-label'),
              el.innerText,
              img ? img.getAttribute('alt') : '',
              tag === 'input' ? el.value : '',
              el.getAttribute('title'),
              el.getAttribute('name'),
              el.id,
            ]
              .filter(Boolean)
              .join(' '),
          ).slice(0, 240),
          href: a ? a.href : '',
          download: a ? a.getAttribute('download') || '' : '',
        };
      });
      const reason = guardClick(info);
      if (reason) {
        log(`blocked click ${ref}: ${reason}`);
        return blocked(reason);
      }
      try {
        await loc.click({ timeout: ACTION_TIMEOUT_MS });
      } catch (err) {
        return { status: 422, payload: { ok: false, error: `Could not click ${ref}: ${firstLine(err)}` } };
      }
      const active = page && !page.isClosed() ? page : p;
      const finalUrl = active.url();
      if (finalUrl && finalUrl !== 'about:blank' && !hostAllowed(new URL(finalUrl).hostname)) {
        return { status: 403, payload: { ok: false, code: 'DOMAIN_NOT_ALLOWED', error: 'Click led to a non-allowlisted domain.' } };
      }
      const bundle = await collectBundle(active);
      return { status: 200, payload: { ok: true, action: 'click', summary: `clicked ${ref}`, ...bundle } };
    }

    if (op === 'type') {
      const info = await loc.evaluate((el) => {
        const norm = (s) =>
          String(s == null ? '' : s)
            .replace(/\s+/g, ' ')
            .trim();
        const tag = el.tagName.toLowerCase();
        const type = tag === 'input' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
        let labels = '';
        try {
          labels = el.labels ? [...el.labels].map((l) => l.innerText || l.textContent || '').join(' ') : '';
        } catch {
          labels = '';
        }
        const editable =
          !!el.isContentEditable ||
          tag === 'textarea' ||
          (tag === 'input' &&
            ['text', 'search', 'email', 'url', 'tel', 'number', 'date', 'datetime-local', 'month', 'week', 'time'].includes(type));
        return {
          tag,
          type,
          editable,
          autocomplete: (el.getAttribute('autocomplete') || '').toLowerCase(),
          hint: norm(
            [el.getAttribute('name'), el.id, el.getAttribute('placeholder'), el.getAttribute('aria-label'), labels]
              .filter(Boolean)
              .join(' '),
          ).slice(0, 240),
          disabled: !!el.disabled || el.getAttribute('aria-readonly') === 'true',
          readOnly: !!el.readOnly,
        };
      });
      const reason = guardType(info);
      if (reason) {
        log(`blocked type ${ref}: ${reason}`);
        return blocked(reason);
      }
      if (!info.editable) {
        return { status: 422, payload: { ok: false, error: `Element ${ref} is not a text field.` } };
      }
      if (info.disabled || info.readOnly) {
        return { status: 422, payload: { ok: false, error: `Element ${ref} is disabled or read-only.` } };
      }
      try {
        await loc.fill(text, { timeout: ACTION_TIMEOUT_MS });
      } catch (err) {
        return { status: 422, payload: { ok: false, error: `Could not type into ${ref}: ${firstLine(err)}` } };
      }
      const bundle = await collectBundle(p);
      return { status: 200, payload: { ok: true, action: 'type', summary: `typed into ${ref}`, ...bundle } };
    }

    // op === 'submit'
    const info = await loc.evaluate((el) => {
      const norm = (s) =>
        String(s == null ? '' : s)
          .replace(/\s+/g, ' ')
          .trim();
      const f = el.form || el.closest('form');
      const fields = f ? [...f.querySelectorAll('input, select, textarea')] : [];
      const hintOf = (i) =>
        norm(
          [i.getAttribute('name'), i.id, i.getAttribute('placeholder'), i.getAttribute('aria-label'), i.getAttribute('autocomplete')]
            .filter(Boolean)
            .join(' '),
        ).toLowerCase();
      const acOf = (i) => (i.getAttribute('autocomplete') || '').toLowerCase();
      const typeOf = (i) => (i.getAttribute('type') || 'text').toLowerCase();
      const hasPassword = fields.some(
        (i) =>
          typeOf(i) === 'password' ||
          /(?:^|\s)(current-password|new-password|one-time-code)(?:\s|$)/.test(acOf(i)) ||
          /\b(password|passwd|passcode|pwd)\b/.test(hintOf(i)),
      );
      const hasPayment = fields.some(
        (i) =>
          /(?:^|\s)cc-[a-z-]+(?:\s|$)/.test(acOf(i)) ||
          /\b(cvv|cvc|csc|security code|card number|credit card|debit card|routing number|iban|account number|sort code)\b/.test(
            hintOf(i),
          ),
      );
      return {
        label: norm(
          [
            el.getAttribute('aria-label'),
            el.innerText,
            el.tagName === 'INPUT' ? el.value : '',
            el.getAttribute('title'),
            el.getAttribute('name'),
            el.id,
          ]
            .filter(Boolean)
            .join(' '),
        ).slice(0, 240),
        hasForm: !!f,
        hasPassword,
        hasPayment,
      };
    });
    const reason = guardSubmit(info);
    if (reason) {
      log(`blocked submit ${ref}: ${reason}`);
      return blocked(reason);
    }
    if (!info.hasForm) {
      return { status: 422, payload: { ok: false, error: `Element ${ref} is not inside a form.` } };
    }
    try {
      await loc.evaluate((el) => {
        const f = el.form || el.closest('form');
        if (!f) return false;
        if (typeof f.requestSubmit === 'function') f.requestSubmit();
        else f.submit();
        return true;
      });
    } catch (err) {
      const msg = firstLine(err);
      if (!/Execution context was destroyed|navigat/i.test(msg)) {
        return { status: 422, payload: { ok: false, error: `Could not submit the form: ${msg}` } };
      }
    }
    await p.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
    const active = page && !page.isClosed() ? page : p;
    const finalUrl = active.url();
    if (finalUrl && finalUrl !== 'about:blank' && !hostAllowed(new URL(finalUrl).hostname)) {
      return { status: 403, payload: { ok: false, code: 'DOMAIN_NOT_ALLOWED', error: 'Form submission led to a non-allowlisted domain.' } };
    }
    const bundle = await collectBundle(active);
    return { status: 200, payload: { ok: true, action: 'submit', summary: `submitted form via ${ref}`, ...bundle } };
  });
  if (result.payload.ok) log(`act ${op} ${ref || ''} -> ${result.payload.url}`);
  else log(`act ${op} ${ref || ''} failed: ${result.payload.error}`);
  sendJson(res, result.status, result.payload);
}

async function handleRequest(req, res) {
  applyCors(req, res);
  if (!allowedHost(req) || !allowedOrigin(req)) {
    sendJson(res, 403, { ok: false, error: 'Forbidden origin or host' });
    return;
  }
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = url.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Content-Length': 0 });
    res.end();
    return;
  }

  if (req.method === 'GET' && pathname === '/health') {
    sendJson(res, 200, {
      ok: true,
      service: 'ultron-web-bridge',
      allowlist: ALLOWLIST,
      browser: browserLabel || 'not launched',
      tokenConfigured: !!TOKEN,
    });
    return;
  }

  if (req.method === 'POST' && ['/browse', '/act', '/close'].includes(pathname)) {
    if (!TOKEN) {
      sendJson(res, 503, {
        ok: false,
        error: 'Web bridge token is not configured. Set VITE_ACTION_BRIDGE_TOKEN (or VITE_WEB_BRIDGE_TOKEN) in .env.local.',
      });
      return;
    }
    if (!tokenOk(req.headers['x-action-token'])) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized' });
      return;
    }
    if (pathname === '/browse') {
      await handleBrowse(req, res);
      return;
    }
    if (pathname === '/act') {
      await handleAct(req, res);
      return;
    }
    const body = await readJson(req, res);
    if (!body) return;
    await runExclusive(closeBrowser);
    log('browser closed');
    sendJson(res, 200, { ok: true });
    return;
  }

  sendJson(res, 404, { ok: false, error: 'Not found' });
}

/* ------------------------------------------------------------------ */
/* startup                                                             */
/* ------------------------------------------------------------------ */

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    log(`error: ${firstLine(err)}`);
    sendJson(res, 500, { ok: false, error: firstLine(err) });
  });
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  log('stopping');
  await closeBrowser();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    process.stderr.write(`[web-bridge] port ${PORT} is already in use. Is the Web Bridge already running?\n`);
  } else {
    process.stderr.write(`[web-bridge] server error: ${firstLine(err)}\n`);
  }
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  const allow = ALLOWLIST.length ? ALLOWLIST.join(', ') : '(empty — all browsing will be refused)';
  process.stdout.write(
    [
      'Ultron Web Bridge',
      `  listening : http://127.0.0.1:${PORT} (loopback only)`,
      `  token     : ${TOKEN ? 'loaded' : 'MISSING — set VITE_ACTION_BRIDGE_TOKEN (or VITE_WEB_BRIDGE_TOKEN) in .env.local'}`,
      `  allowlist : ${allow}`,
      `  browser   : ${PREFERRED_BROWSER || 'chromium -> chrome -> msedge fallback'}, headless=${HEADLESS}`,
      '',
    ].join('\n'),
  );
});

process.on('SIGINT', () => {
  void shutdown();
});
process.on('SIGTERM', () => {
  void shutdown();
});
