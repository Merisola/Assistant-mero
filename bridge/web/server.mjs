#!/usr/bin/env node
/**
 * Ultron Web Bridge — local-only Playwright helper for the browsing agent.
 *
 * Runs an HTTP server strictly on 127.0.0.1 (never 0.0.0.0). The web app asks
 * it to browse pages and, after the user approves an action card, to click /
 * type / submit. It only ever reaches domains on a default-deny allowlist.
 *
 * Two browser modes:
 *   - Default (launch): Playwright starts an isolated browser with a fresh
 *     context (no user cookies/logins, downloads refused, service workers
 *     blocked). Every request goes through context.route allowlist checks.
 *   - CDP mode (WEB_BRIDGE_CDP=true): attaches to a real Chrome the user
 *     started with --remote-debugging-port on a DEDICATED --user-data-dir
 *     (see bridge/launch_cdp.cmd; Chrome 136+ refuses remote debugging on the
 *     default profile). Logins in that dedicated profile persist. Only tabs
 *     this bridge opens get page-scoped allowlist routes; the user's own tabs
 *     in that profile are left alone. The hard denylist and approval cards
 *     still apply, and the URL host is checked after every navigation/action.
 *
 * Endpoints
 *   GET  /health  -> {"ok": true, "service": "ultron-web-bridge", "allowlist": [...],
 *                    "browser": "...", "cdp": {"enabled", "endpoint", "attached"}}
 *   POST /browse  -> {url?, refresh?}           header: X-Action-Token
 *                    navigates or reads the current page -> page bundle
 *   POST /act     -> {op: click|type|submit|back, ref?, text?}
 *                    guarded page action -> same page bundle, or 403 {code: "BLOCKED"}
 *   POST /close   -> closes the Playwright browser, or detaches in CDP mode
 *
 * Config (.env.local in the repo root; real env vars override):
 *   VITE_ACTION_BRIDGE_TOKEN / ACTION_BRIDGE_TOKEN   shared token (required)
 *   VITE_WEB_BRIDGE_TOKEN / WEB_BRIDGE_TOKEN         optional separate token
 *   WEB_BRIDGE_PORT                                  default 8766
 *   WEB_BRIDGE_ALLOWLIST                             comma-separated domains
 *                                                    (unset = safe defaults, empty = deny all)
 *   WEB_BRIDGE_HEADLESS                              "false" to show the browser
 *   WEB_BRIDGE_BROWSER                               chromium | chrome | msedge
 *   WEB_BRIDGE_CDP                                   "true" = attach over CDP instead of launching
 *   WEB_BRIDGE_CDP_ENDPOINT                          default http://127.0.0.1:9222 (loopback only)
 *
 * Security notes
 *   - Loopback bind only, Host must be loopback, non-allowlisted Origin -> 403.
 *   - X-Action-Token compared in constant time. Body limited to 16 KB.
 *   - Every network request the browser makes (top-level, redirects, iframes,
 *     XHR, subresources) goes through an allowlist check; non-allowlisted
 *     hosts are aborted. Only http(s) URLs can be opened.
 *   - Launch mode: fresh context, downloads refused, JS dialogs auto-dismissed.
 *   - CDP mode: dedicated profile only (Chrome 136+ requirement), allowlist
 *     routes are page-scoped to bridge-managed tabs, URL host checked after
 *     every navigation/action, dialogs dismissed, downloads cancelled. Service
 *     workers in the profile are not blocked, so the dedicated profile must
 *     not hold sensitive unrelated logins.
 *   - Hard denylist is enforced here (not in the browser UI): no typing into
 *     password/payment fields, no submitting password/payment forms, no
 *     clicking payments/purchases, account deletion/destructive actions, or
 *     executable downloads. Even an approved card cannot bypass it.
 */

import http from 'node:http';
import { timingSafeEqual, randomUUID } from 'node:crypto';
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
const NAV_TIMEOUT_MS = 60000;
const APPROVAL_TIMEOUT_MS = 20000;
const SUBRESOURCE_APPROVAL_TIMEOUT_MS = 5000;
const ACTION_TIMEOUT_MS = 60000;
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
const CDP_MODE = ['1', 'true', 'yes', 'on'].includes(setting('WEB_BRIDGE_CDP').toLowerCase());
const CDP_ENDPOINT_RAW = setting('WEB_BRIDGE_CDP_ENDPOINT', 'http://127.0.0.1:9222');
const CDP_ENDPOINT = loopbackHttpOrigin(CDP_ENDPOINT_RAW);
const CDP_LAUNCH_HINT = 'bridge\\launch_cdp.cmd';

/** Loopback-only http(s) origin for the CDP endpoint; '' when invalid. */
function loopbackHttpOrigin(raw) {
  try {
    const u = new URL(String(raw || '').trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    const host = u.hostname.toLowerCase();
    if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(host)) return '';
    return u.origin;
  } catch {
    return '';
  }
}

function parseAllowlist(raw) {
  const source = raw === undefined ? DEFAULT_ALLOWLIST.join(',') : raw;
  const out = [];
  for (const item of String(source).split(',')) {
    const d = normalizeHost(item);
    if (!d) continue;
    if (!out.includes(d)) out.push(d);
  }
  return out;
}

function normalizeHost(raw) {
  if (typeof raw !== 'string' || /\s/.test(raw) || !raw.trim()) return '';
  try {
    const value = raw.trim().replace(/^\*\./, '').replace(/^\./, '');
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return '';
    return u.hostname.toLowerCase().replace(/\.+$/, '');
  } catch { return ''; }
}

const BASE_ALLOWLIST = parseAllowlist(rawSetting('WEB_BRIDGE_ALLOWLIST'));
const ALLOWLIST_FILE = path.join(__dirname, 'allowlist.local.json');
const DENYLIST_FILE = path.join(__dirname, 'denylist.local.json');
const DENYLIST = parseAllowlist(rawSetting('WEB_BRIDGE_DENYLIST') ?? '');
try {
  const saved = JSON.parse(fs.readFileSync(DENYLIST_FILE, 'utf8'));
  if (Array.isArray(saved)) DENYLIST.push(...parseAllowlist(saved.filter((x) => typeof x === 'string').join(',')));
} catch { /* no local denylist */ }
let extraAllowlist = [];
try {
  const saved = JSON.parse(fs.readFileSync(ALLOWLIST_FILE, 'utf8'));
  if (Array.isArray(saved)) extraAllowlist = parseAllowlist(saved.filter((x) => typeof x === 'string').join(','));
} catch { /* no saved user approvals */ }
const sessionAllowed = new Set();
const sessionDenied = new Set();
const pendingHosts = new Map();
const pendingIds = new Map();
// Retain recent outcomes so a second decision cannot be mistaken for expiry.
const hostDecisions = new Map();
function effectiveAllowlist() { return [...new Set([...BASE_ALLOWLIST, ...extraAllowlist, ...sessionAllowed])]; }
function saveExtra(host, add) {
  const next = add ? [...new Set([...extraAllowlist, host])] : extraAllowlist.filter((h) => h !== host);
  fs.writeFileSync(ALLOWLIST_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8');
  extraAllowlist = next;
  if (add) sessionDenied.delete(host);
  else sessionAllowed.delete(host);
  return extraAllowlist;
}

function hostAllowed(hostname) {
  const host = normalizeHost(hostname);
  if (!host || hostDenied(host)) return false;
  return effectiveAllowlist().some((d) => host === d || host.endsWith('.' + d));
}

function hostDenied(hostname) {
  const host = normalizeHost(hostname);
  return !!host && DENYLIST.some((d) => host === d || host.endsWith('.' + d));
}

function ensureHostAllowed(hostname, kind = 'request') {
  const host = normalizeHost(hostname);
  if (!host) return Promise.resolve('denied');
  // Explicit denies take precedence over base, saved and session approvals.
  if (hostDenied(host)) return Promise.resolve('denied');
  if (hostAllowed(host)) return Promise.resolve('allowed');
  if (sessionDenied.has(host)) return Promise.resolve('denied');
  let pending = pendingHosts.get(host);
  if (pending) {
    pending.count++;
    // A navigation joining a subresource prompt still gets its full window.
    if (kind === 'navigation' && pending.expiresAt < Date.now() + APPROVAL_TIMEOUT_MS) {
      pending.kind = 'navigation';
      pending.expiresAt = Date.now() + APPROVAL_TIMEOUT_MS;
      clearTimeout(pending.timer);
      pending.timer = setTimeout(() => pending.finish('timeout'), APPROVAL_TIMEOUT_MS);
    }
    return waitForHostDecision(pending, kind);
  }
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  const timeout = kind === 'navigation' ? APPROVAL_TIMEOUT_MS : SUBRESOURCE_APPROVAL_TIMEOUT_MS;
  pending = { id: randomUUID(), host, kind, count: 1, expiresAt: Date.now() + timeout, promise, resolve };
  const finish = (decision) => {
    if (!pendingIds.has(pending.id)) return;
    clearTimeout(pending.timer);
    pendingHosts.delete(host);
    pendingIds.delete(pending.id);
    hostDecisions.set(pending.id, decision);
    if (hostDecisions.size > 500) hostDecisions.delete(hostDecisions.keys().next().value);
    resolve(decision);
  };
  pending.finish = finish;
  pending.timer = setTimeout(() => finish('timeout'), timeout);
  pendingHosts.set(host, pending);
  pendingIds.set(pending.id, pending);
  return waitForHostDecision(pending, kind);
}

function waitForHostDecision(pending, kind) {
  if (kind === 'navigation') return pending.promise;
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), SUBRESOURCE_APPROVAL_TIMEOUT_MS);
    pending.promise.then((decision) => { clearTimeout(timer); resolve(decision); });
  });
}

/* ------------------------------------------------------------------ */
/* hard denylist (server side, enforced before any browser action)     */
/* ------------------------------------------------------------------ */

const PASSWORD_AUTOCOMPLETE = /(?:^|\s)(current-password|new-password|one-time-code)(?:\s|$)/i;
const PASSWORD_HINT = /\b(password|passwd|passcode|pwd)\b/i;
const PAYMENT_AUTOCOMPLETE = /(?:^|\s)cc-[a-z-]+(?:\s|$)/i;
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
let cdpAttached = false;
let queue = Promise.resolve();
let lastBlockedHost = '';
let lastApprovalTimedOut = false;
/** Pages this bridge created/adopted in CDP mode (the user's own tabs are left alone). */
const managedPages = new Set();
let pendingManagedPage = false;

function resetSession() {
  browser = null;
  context = null;
  page = null;
  browserLabel = '';
  cdpAttached = false;
  managedPages.clear();
  pendingManagedPage = false;
}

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

// Bounded, host-only diagnostics avoid exposing URLs, query strings or credentials.
const pageRequests = new WeakMap();
const hostLedgers = new WeakMap();
const pageIds = new WeakMap();
const snapshotStates = new WeakMap();
const documentResponses = new WeakMap();
const navigationAliases = new WeakMap();

function navigationKey(raw) {
  try {
    const url = new URL(raw);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    return url.origin + pathname + url.search;
  } catch { return ''; }
}
const requestLedgers = new WeakMap();
const HOST_LEDGER_LIMIT = 24;
const HOST_LEDGER_AGE_MS = 10 * 60 * 1000;
function recordHost(p, host, kind, outcome, ledger = hostLedgers.get(p)) {
  host = normalizeHost(host);
  if (!host || !ledger || ledger !== hostLedgers.get(p)) return;
  const now = Date.now();
  for (const [key, entries] of ledger) {
    for (const [result, entry] of entries) if (now - entry.lastSeen > HOST_LEDGER_AGE_MS) entries.delete(result);
    if (!entries.size) ledger.delete(key);
  }
  let entries = ledger.get(host);
  if (!entries) {
    if (ledger.size >= HOST_LEDGER_LIMIT) ledger.delete(ledger.keys().next().value);
    entries = new Map();
  } else ledger.delete(host);
  ledger.set(host, entries);
  const entry = entries.get(outcome);
  entries.set(outcome, { kind, count: (entry?.count || 0) + 1, lastSeen: now });
}
function hostHistory(p) {
  const now = Date.now();
  return [...(hostLedgers.get(p) || [])].flatMap(([host, entries]) =>
    [...entries].filter(([, entry]) => now - entry.lastSeen <= HOST_LEDGER_AGE_MS)
      .map(([outcome, entry]) => ({ host, kind: entry.kind, outcome, count: entry.count, lastSeenMs: now - entry.lastSeen })));
}
// Live requests are kept separately from the bounded failure ledger. Parked
// requests must not be mistaken for network activity that can drain unaided.
const liveRequests = new WeakMap();
function recordRequest(p, kind, host, type, reason) {
  const entries = pageRequests.get(p);
  if (!entries || !host) return;
  const existing = entries.find((e) => e.kind === kind && e.host === host && e.type === type && e.reason === reason);
  if (existing) existing.count++;
  else {
    if (entries.length >= 50) entries.shift();
    entries.push({ kind, host, type, reason, count: 1 });
  }
}

/** Allowlist route handler shared by launch mode (context) and CDP mode (page). */
async function guardRoute(route) {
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
  let requests, owner;
  try { owner = req.frame().page(); requests = liveRequests.get(owner); } catch { /* frame may be unavailable */ }
  const parked = !hostDenied(u.hostname) && !hostAllowed(u.hostname) && !sessionDenied.has(normalizeHost(u.hostname));
  if (parked && requests) requests.set(req, { host: normalizeHost(u.hostname), parked: true });
  let decision;
  try {
    decision = await ensureHostAllowed(u.hostname, req.isNavigationRequest() ? 'navigation' : req.resourceType());
  } finally {
    if (parked && requests?.has(req)) requests.set(req, { host: normalizeHost(u.hostname), parked: false });
  }
  if (owner) recordHost(owner, u.hostname, req.isNavigationRequest() ? 'navigation' : req.resourceType(), decision, requestLedgers.get(req));
  if (decision === 'allowed') {
    await route.continue().catch(() => {});
    return;
  }
  lastBlockedHost = u.hostname;
  lastApprovalTimedOut = decision === 'timeout';
  try { recordRequest(req.frame().page(), 'blocked', u.hostname, req.resourceType(), decision); } catch { /* frame may be unavailable */ }
  await route.abort('blockedbyclient').catch(() => {});
}

async function guardWebSocket(ws, owner) {
  let host = '';
  try {
    host = new URL(ws.url()).hostname;
  } catch {
    /* ignore */
  }
  const ledger = owner && hostLedgers.get(owner);
  const decision = host ? await ensureHostAllowed(host, 'websocket') : 'denied';
  if (owner && ledger) recordHost(owner, host, 'websocket', decision, ledger);
  if (decision === 'allowed') ws.connectToServer();
  else ws.close().catch(() => {});
}

/* ---------- CDP attach (WEB_BRIDGE_CDP=true) ---------- */

/** Quick probe: is Chrome listening on the CDP endpoint right now? */
async function cdpReachable() {
  if (!CDP_ENDPOINT) return false;
  try {
    const res = await fetch(`${CDP_ENDPOINT}/json/version`, { signal: AbortSignal.timeout(800) });
    return res.ok;
  } catch {
    return false;
  }
}

async function cdpWebSocketUrl() {
  if (!CDP_ENDPOINT) {
    throw new Error(
      `WEB_BRIDGE_CDP_ENDPOINT must be a loopback http URL (got "${CDP_ENDPOINT_RAW}").`,
    );
  }
  let res;
  try {
    res = await fetch(`${CDP_ENDPOINT}/json/version`, { signal: AbortSignal.timeout(4000) });
  } catch {
    throw new Error(
      `Chrome isn't listening for remote debugging at ${CDP_ENDPOINT}. Start it with "${CDP_LAUNCH_HINT}" (dedicated profile) and try again.`,
    );
  }
  if (!res.ok) {
    throw new Error(`Chrome's debugging endpoint returned HTTP ${res.status} at ${CDP_ENDPOINT}.`);
  }
  const data = await res.json().catch(() => null);
  if (!data || typeof data.webSocketDebuggerUrl !== 'string' || !data.webSocketDebuggerUrl) {
    throw new Error(`Chrome's debugging endpoint at ${CDP_ENDPOINT} did not return a webSocketDebuggerUrl.`);
  }
  return data.webSocketDebuggerUrl;
}

async function attachOverCdp() {
  const wsUrl = await cdpWebSocketUrl();
  const b = await chromium.connectOverCDP(wsUrl, { noDefaults: true, timeout: 10000 });
  // The default context is the dedicated Chrome profile (with whatever logins
  // the user made there). noDefaults keeps Playwright from overriding its
  // download/font/color settings.
  const ctx = b.contexts()[0];
  if (!ctx) {
    await b.close().catch(() => {});
    throw new Error('Connected to Chrome over CDP, but it exposed no default browser context.');
  }
  let label = 'chrome (cdp)';
  try {
    const ver = typeof b.version === 'function' ? b.version() : '';
    if (ver) label = `chrome ${String(ver).split('.')[0]} (cdp)`;
  } catch {
    /* version is cosmetic */
  }
  return { browser: b, context: ctx, label };
}

function wirePage(p) {
  pageIds.set(p, randomUUID());
  pageRequests.set(p, []);
  hostLedgers.set(p, new Map());
  const requests = new Map();
  liveRequests.set(p, requests);
  p.on('request', (req) => {
    requestLedgers.set(req, hostLedgers.get(p));
    try {
      const u = new URL(req.url());
      if (u.protocol === 'http:' || u.protocol === 'https:') requests.set(req, { host: normalizeHost(u.hostname), parked: false });
    } catch { /* invalid URL */ }
  });
  p.on('requestfinished', (req) => requests.delete(req));
  p.on('requestfailed', (req) => {
    requests.delete(req);
    try {
      const host = new URL(req.url()).hostname;
      const reason = (req.failure()?.errorText || '').match(/(?:net::)?ERR_[A-Z_]+/)?.[0] || 'request failed';
      recordRequest(p, 'failed', host, req.resourceType(), reason);
      recordHost(p, host, req.resourceType(), 'failed', requestLedgers.get(req));
    } catch { /* invalid URL */ }
  });
  p.on('response', (response) => {
    const request = response.request();
    if (request.isNavigationRequest() && request.frame() === p.mainFrame()) {
      documentResponses.set(p, { url: navigationKey(response.url()), status: response.status() });
    }
    if (response.status() < 400) return;
    try {
      const req = response.request();
      const host = new URL(response.url()).hostname;
      recordRequest(p, 'http', host, req.resourceType(), `HTTP ${response.status()}`);
      recordHost(p, host, req.resourceType(), 'http', requestLedgers.get(req));
    } catch { /* invalid URL */ }
  });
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

/** Wires a page created/adopted in CDP mode: page-scoped guards + auto-dismiss. */
function adoptCdpPage(p) {
  if (managedPages.has(p)) return p;
  managedPages.add(p);
  wirePage(p);
  // Page-scoped guards: the user's other tabs in this Chrome profile keep working.
  try {
    p.route('**/*', guardRoute).catch((err) => log(`page route guard skipped: ${firstLine(err)}`));
  } catch (err) {
    log(`page route guard skipped: ${firstLine(err)}`);
  }
  if (typeof p.routeWebSocket === 'function') {
    try {
      p.routeWebSocket('**/*', (ws) => guardWebSocket(ws, p)).catch(() => {});
    } catch {
      /* best effort — host checks still run after every navigation/action */
    }
  }
  p.on('close', () => {
    managedPages.delete(p);
    if (page === p) page = null;
  });
  return p;
}

/** Adopts popups opened by a bridge-managed page (e.g. target=_blank links). */
async function syncPopupPages() {
  if (!CDP_MODE || !context) return;
  for (const p of context.pages()) {
    if (managedPages.has(p) || p.isClosed()) continue;
    try {
      const opener = await p.opener();
      if (opener && managedPages.has(opener)) {
        adoptCdpPage(p);
        page = p;
        log('switched to bridge-opened tab');
      }
    } catch {
      /* ignore */
    }
  }
}

async function ensurePage() {
  if (page && !page.isClosed()) return page;

  if (CDP_MODE) {
    if (!browser || !browser.isConnected()) {
      const attached = await attachOverCdp();
      browser = attached.browser;
      context = attached.context;
      browserLabel = attached.label;
      cdpAttached = true;
      log(`attached over CDP to ${CDP_ENDPOINT} (${browserLabel})`);
      const b = browser;
      b.on('disconnected', () => {
        if (browser !== b) return;
        log('disconnected from Chrome over CDP');
        resetSession();
      });
      // Follow only tabs this bridge opens (newPage under our flag, or popups
      // opened by a page we manage). The user's own new tabs are left alone.
      context.on('page', (p) => {
        if (pendingManagedPage) {
          adoptCdpPage(p);
          page = p;
          return;
        }
        void p
          .opener()
          .then((opener) => {
            if (opener && managedPages.has(opener)) {
              adoptCdpPage(p);
              page = p;
              log('switched to bridge-opened tab');
            }
          })
          .catch(() => {});
      });
    }
    pendingManagedPage = true;
    try {
      const p = await context.newPage();
      adoptCdpPage(p);
      page = p;
      return p;
    } finally {
      pendingManagedPage = false;
    }
  }

  if (!browser || !browser.isConnected()) {
    const launched = await launchBrowser();
    browser = launched.browser;
    browserLabel = launched.label;
    log(`browser launched (${browserLabel}, headless=${HEADLESS})`);
    const b = browser;
    b.on('disconnected', () => {
      if (browser !== b) return;
      resetSession();
    });
    context = await b.newContext({
      viewport: { width: 1280, height: 800 },
      acceptDownloads: false,
      serviceWorkers: 'block',
      locale: 'en-US',
    });
    await context.route('**/*', guardRoute);
    if (typeof context.routeWebSocket === 'function') {
      await context.routeWebSocket('**/*', (ws) => guardWebSocket(ws, context?.pages().length === 1 ? context.pages()[0] : null));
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
  const wasCdp = cdpAttached;
  resetSession();
  if (!b) return;
  try {
    // For a CDP connection, close() clears Playwright-created contexts and
    // disconnects; the user's Chrome (and its dedicated profile) stays open.
    await b.close();
  } catch {
    /* already gone */
  }
  if (wasCdp) log('detached from Chrome (browser left running)');
}

async function settle(p, opts = {}) {
  const started = Date.now();
  if (opts.cdpHistory) {
    // Over CDP, history traversals (goBack) don't deliver Playwright lifecycle
    // events to the client, so poll the page's own readyState instead.
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      try {
        if ((await p.evaluate(() => document.readyState)) === 'complete') break;
      } catch {
        /* mid-navigation */
      }
      await p.waitForTimeout(120).catch(() => {});
    }
  } else {
    await p.waitForLoadState('domcontentloaded', { timeout: 6000 }).catch(() => {});
  }
  // A quiet DOM is only a heuristic: an asynchronous API may still be pending.
  // Do not wait for networkidle, which never arrives on many live applications.
  const reason = await p.evaluate(() => new Promise((resolve) => {
    let quiet;
    const started = Date.now();
    const observer = new MutationObserver(() => {
      clearTimeout(quiet);
      quiet = setTimeout(done, Math.max(700, 2000 - (Date.now() - started)));
    });
    const cap = setTimeout(() => done('cap'), 8000);
    function done(reason = 'quiet') { clearTimeout(quiet); clearTimeout(cap); observer.disconnect(); resolve(reason); }
    observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    quiet = setTimeout(done, 2000);
  })).catch(() => 'cap');
  return { reason, elapsedMs: Date.now() - started };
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
      /(^|\s)(current-password|new-password|one-time-code|cc-[a-z-]+)(\s|$)/.test(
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

  const selectorCounts = INTERACTIVE_SEL.split(', ').map((selector) => {
    const matches = [...doc.querySelectorAll(selector)];
    return { selector, matched: matches.length, visible: matches.filter((el) => roleFor(el) && isVisible(el)).length };
  });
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

  const dialogs = [...doc.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]')].filter(isVisible);
  const dialog = dialogs.at(-1) || null;
  const priority = (el) => {
    if (dialog?.contains(el)) return 0;
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth ? 1 : 2;
  };
  const ordered = [...interactive].sort((a, b) => priority(a) - priority(b));
  const chosenInteractive = ordered.slice(0, maxInteractive);
  const chosen = [...chosenInteractive, ...headings.sort((a, b) => priority(a) - priority(b)).slice(0, maxHeadings)];
  const refs = new Map();
  const fingerprint = (el) => JSON.stringify([el.tagName, el.getAttribute('role'), el.getAttribute('type'), el.getAttribute('name'), el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('href'), el.getAttribute('autocomplete'), el.innerText?.slice(0, 200), !!dialog?.contains(el), el.closest('a[href]')?.getAttribute('href'), el.closest('form')?.getAttribute('action')]);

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
    if (dialog) bits.push(dialog.contains(el) ? '(in dialog)' : '(behind dialog)');
    refs.set(ref, { el, fingerprint: fingerprint(el) });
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

  window.__ultronSnapshotRefs = refs;
  window.__ultronObserver?.disconnect();
  window.__ultronMutations = 0;
  window.__ultronObserver = new MutationObserver((entries) => {
    for (const entry of entries) {
      if (entry.type === 'attributes' && entry.attributeName === 'data-ultron-ref') continue;
      if (entry.type !== 'childList') { window.__ultronMutations++; continue; }
      for (const node of [...entry.addedNodes, ...entry.removedNodes]) {
        window.__ultronMutations += 1 + (node.nodeType === Node.ELEMENT_NODE ? Math.min(50, node.querySelectorAll('*').length) : 0);
      }
    }
  });
  window.__ultronObserver.observe(doc, { subtree: true, childList: true, attributes: true, characterData: true });

  return {
    url: location.href,
    title: clip(norm(doc.title), 200),
    snapshot: (lines.length ? lines.join('\n') : '(no interactive elements found)') + `\nShowing ${chosenInteractive.length} of ${interactive.length} interactive elements.`,
    interactiveCount: n,
    interactiveFound: interactive.length,
    interactiveShown: chosenInteractive.length,
    dialogCount: dialogs.length,
    // Normalized content density is a heuristic, not a page-readiness guarantee.
    contentRatio: Math.min(1, (text.trim().length + interactive.length * 40) / 200),
    selectorCounts,
    text,
  };
}

async function collectBundle(p, opts = {}) {
  const settling = await settle(p, opts);
  const active = () => [...(liveRequests.get(p) || [])].filter(([req, r]) =>
    !r.parked && hostAllowed(r.host) && req.resourceType() !== 'eventsource');
  // Never wait for prompts or streaming connections. Cap this independent of
  // DOM quietness; the content-based retry below is the primary fallback.
  if (active().length) {
    const deadline = Date.now() + 3000;
    while (active().length && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, Math.min(150, deadline - Date.now())));
    }
    if (active().length) settling.reason = 'cap';
  }
  const snapshot = async () => {
    try {
      return await p.evaluate(snapshotInPage, {
        maxInteractive: MAX_INTERACTIVE,
        maxHeadings: MAX_HEADINGS,
        maxText: MAX_TEXT_CHARS,
      });
    } catch (err) {
      return { url: p.url(), title: '', snapshot: '(could not read page: ' + firstLine(err) + ')', interactiveCount: 0, text: '', contentRatio: 0 };
    }
  };
  let data = await snapshot();
  let autoRetried = false;
  if (active().length && data.contentRatio < 0.2 && !data.snapshot.startsWith('(could not read page:')) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    data = await snapshot();
    autoRetried = true;
  }
  const live = [...(liveRequests.get(p)?.values() || [])];
  const waitingOnHosts = [...new Set(live.filter((r) => r.parked && pendingHosts.has(r.host)).map((r) => r.host))];
  let screenshot = '';
  let screenshotError = '';
  // Background CDP tabs may throttle animation frames, so never wait forever.
  let paintTimer;
  await Promise.race([
    p.evaluate(() => new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(resolve));
    })).catch(() => {}),
    new Promise((resolve) => { paintTimer = setTimeout(resolve, 500); }),
  ]);
  clearTimeout(paintTimer);
  try {
    let shot;
    let retried = false;
    try {
      shot = await p.screenshot({ type: 'jpeg', quality: SCREENSHOT_QUALITY, timeout: 8000 });
    } catch (err) {
      if (!CDP_MODE || !managedPages.has(p)) throw err;
      await p.bringToFront();
      retried = true;
      shot = await p.screenshot({ type: 'jpeg', quality: SCREENSHOT_QUALITY, timeout: 8000 });
    }
    if (!retried && CDP_MODE && managedPages.has(p) && shot.length < 1000) {
      await p.bringToFront();
      shot = await p.screenshot({ type: 'jpeg', quality: SCREENSHOT_QUALITY, timeout: 8000 });
    }
    screenshot = 'data:image/jpeg;base64,' + Buffer.from(shot).toString('base64');
  } catch (err) {
    screenshotError = firstLine(err);
  }
  // A popup's first response can precede its Playwright page event. Navigation
  // timing supplies a same-document fallback without issuing another request.
  const timing = await p.evaluate(() => {
    const entry = performance.getEntriesByType('navigation')[0];
    return entry ? { url: entry.name, status: entry.responseStatus } : null;
  }).catch(() => null);
  const response = documentResponses.get(p);
  const status = response?.url === navigationKey(p.url()) ? response.status
    : timing?.status > 0 && navigationKey(timing.url) === navigationKey(p.url()) ? timing.status : null;
  const navSeq = `${pageIds.get(p)}:${await p.evaluate(() => performance.timeOrigin).catch(() => 0)}`;
  const snapshotText = typeof data.snapshot === 'string' ? data.snapshot : '';
  const snapshotId = randomUUID();
  snapshotStates.set(p, { at: Date.now(), navSeq, snapshot: snapshotText, snapshotId });
  return {
    url: typeof data.url === 'string' ? data.url : p.url(),
    title: typeof data.title === 'string' ? data.title : '',
    navSeq,
    snapshotId,
    httpStatus: status,
    softNotFound: /^(?:404(?:\s*[-:|]\s*|\s+))?(?:(?:page\s+)?not found|this page could not be found)[.!]?$/i.test(String(data.title || '').trim()) || /^404\s*[-:|]?\s*(?:(?:page\s+)?not found|this page could not be found)[.!]?$/i.test(String(data.text || '').trim()),
    snapshot: snapshotText,
    interactiveCount: typeof data.interactiveCount === 'number' ? data.interactiveCount : 0,
    interactiveFound: data.interactiveFound ?? 0,
    interactiveShown: data.interactiveShown ?? 0,
    diagnostics: {
      requests: [...(pageRequests.get(p) || [])],
      hosts: hostHistory(p),
      selectors: Array.isArray(data.selectorCounts) ? data.selectorCounts : [],
      dialogs: data.dialogCount ?? 0,
      interactiveFound: data.interactiveFound ?? 0,
      interactiveShown: data.interactiveShown ?? 0,
      pendingHosts: [...pendingHosts.values()].map(({ host, kind, count }) => ({ host, kind, count })),
      settled: waitingOnHosts.length ? 'pending-hosts' : settling.reason,
      settleElapsedMs: settling.elapsedMs,
      inFlight: live.filter((r) => !r.parked).length,
      waitingOnHosts,
      autoRetried,
      ...(screenshotError ? { screenshotError } : {}),
    },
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
    lastApprovalTimedOut = false;
    let targetUrl = null;
    if (body.url !== undefined) {
      const checked = validateUrl(body.url);
      if (checked.error) {
        return { status: 403, payload: { ok: false, error: checked.error, code: checked.code || 'BAD_URL' } };
      }
      const decision = await ensureHostAllowed(checked.host, 'navigation');
      if (decision !== 'allowed') return { status: 403, payload: { ok: false, code: decision === 'timeout' ? 'APPROVAL_TIMEOUT' : 'DOMAIN_NOT_ALLOWED', error: decision === 'timeout' ? `Approval timed out for ${checked.host}.` : `Access to ${checked.host} was denied.` } };
      targetUrl = checked.url;
    }
    let p;
    try {
      p = await ensurePage();
    } catch (err) {
      return {
        status: 503,
        payload: {
          ok: false,
          error: firstLine(err),
          code: CDP_MODE ? 'CDP_UNAVAILABLE' : 'BROWSER_UNAVAILABLE',
        },
      };
    }
    if (!targetUrl && body.refresh === true && p.url() && p.url() !== 'about:blank') {
      const checked = validateUrl(p.url());
      if (checked.error) return { status: 403, payload: { ok: false, error: checked.error, code: checked.code || 'BAD_URL' } };
      const decision = await ensureHostAllowed(checked.host, 'navigation');
      if (decision !== 'allowed') return { status: 403, payload: { ok: false, code: decision === 'timeout' ? 'APPROVAL_TIMEOUT' : 'DOMAIN_NOT_ALLOWED', error: `Access to ${checked.host} was not approved.` } };
      targetUrl = checked.url;
    }
    const currentKey = navigationKey(p.url());
    const targetKey = navigationKey(targetUrl);
    const aliases = navigationAliases.get(p);
    const samePage = targetKey && (targetKey === currentKey || (aliases?.get(targetKey) === currentKey && currentKey));
    if (targetUrl && (!samePage || body.refresh === true)) {
      pageRequests.set(p, []);
      hostLedgers.set(p, new Map());
      try {
        await p.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
      } catch (err) {
        if (lastBlockedHost) {
          return {
            status: 403,
            payload: {
              ok: false,
              code: lastApprovalTimedOut ? 'APPROVAL_TIMEOUT' : 'DOMAIN_NOT_ALLOWED',
              error: lastApprovalTimedOut ? `Approval timed out for ${lastBlockedHost}.` : `Navigation was blocked: ${lastBlockedHost}.`,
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
      if ((await ensureHostAllowed(finalHost, 'navigation')) !== 'allowed') {
        return {
          status: 403,
          payload: { ok: false, code: 'DOMAIN_NOT_ALLOWED', error: `Page landed on a non-allowlisted domain: ${finalHost}` },
        };
      }
      const finalKey = navigationKey(p.url());
      if (finalKey) {
        const known = aliases || new Map();
        known.set(targetKey, finalKey);
        known.set(finalKey, finalKey);
        navigationAliases.set(p, known);
      }
    } else if (!p.url() || p.url() === 'about:blank') {
      return { status: 400, payload: { ok: false, code: 'NO_PAGE', error: 'No page is open yet. Provide a url to browse.' } };
    }
    const bundle = await collectBundle(p);
    return { status: 200, payload: { ok: true, ...bundle } };
  });
  if (result.payload.ok) log(`browse -> ${result.payload.url} (${result.payload.title || 'untitled'})`);
  sendJson(res, result.status, result.payload);
}

// Find a unique visible text match without clicking it. The returned ref still
// goes through the normal approval and server-side click guard.
async function handleFind(req, res) {
  const body = await readJson(req, res);
  if (!body) return;
  const text = typeof body.text === 'string' ? body.text.trim() : '';
  if (!text || text.length > 120) return sendJson(res, 400, { ok: false, error: 'Provide visible text (1–120 characters).' });
  const result = await runExclusive(async () => {
    if (!page || page.isClosed()) return { status: 409, payload: { ok: false, error: 'No page is open.' } };
    const p = page;
    if (typeof body.expectedUrl !== 'string' || p.url() !== body.expectedUrl) return { status: 409, payload: { ok: false, error: 'The page changed. Read it again before finding a control.' } };
    const matches = p.getByText(text, { exact: true });
    const count = await matches.count();
    if (count > 100) return { status: 422, payload: { ok: false, error: 'Too many matches; use more specific text.' } };
    const visible = [];
    for (let i = 0; i < count; i++) {
      const match = matches.nth(i);
      if (await match.isVisible() && await match.evaluate((el) => Number(getComputedStyle(el).opacity) > 0 && !el.closest('[aria-hidden="true"]'))) visible.push(match);
    }
    if (visible.length !== 1) return { status: 422, payload: { ok: false, error: visible.length ? 'Text is ambiguous; use more specific text.' : 'Visible text was not found. The page or snapshot may be incomplete.' } };
    const protectedForm = await visible[0].evaluate((el) => {
      let node = el;
      while (node) {
        if (node.tagName === 'FORM' && [...node.querySelectorAll('input,select,textarea')].some((field) => /password|passwd|passcode|\bpwd\b|one-time-code|cc-|cvv|cvc|card.number|credit.card|debit.card|routing.number|account.number|iban|sort.code/i.test([field.getAttribute('type'), field.getAttribute('autocomplete'), field.getAttribute('name'), field.id, field.getAttribute('placeholder'), field.getAttribute('aria-label')].join(' ')))) return true;
        node = node.parentElement || node.getRootNode()?.host;
      }
      return false;
    });
    if (protectedForm) return { status: 403, payload: { ok: false, code: 'BLOCKED', error: 'Text fallback cannot target controls inside password or payment forms.' } };
    await p.locator('[data-ultron-ref="e9999"]').evaluateAll((els) => els.forEach((el) => el.removeAttribute('data-ultron-ref')));
    await visible[0].evaluate((el) => {
      el.setAttribute('data-ultron-ref', 'e9999');
      const dialog = [...document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]')].filter((d) => { const r = d.getBoundingClientRect(); const s = getComputedStyle(d); return r.width >= 1 && r.height >= 1 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0; }).at(-1);
      const fingerprint = JSON.stringify([el.tagName, el.getAttribute('role'), el.getAttribute('type'), el.getAttribute('name'), el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('href'), el.getAttribute('autocomplete'), el.innerText?.slice(0, 200), !!dialog?.contains(el), el.closest('a[href]')?.getAttribute('href'), el.closest('form')?.getAttribute('action')]);
      window.__ultronSnapshotRefs?.set('e9999', { el, fingerprint });
    });
    return { status: 200, payload: { ok: true, ref: 'e9999', text, url: p.url() } };
  });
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
    lastApprovalTimedOut = false;
    if (!page || page.isClosed()) {
      return { status: 409, payload: { ok: false, error: 'No page is open yet. Browse a URL first.' } };
    }
    const p = page;
    if (op !== 'back' && typeof body.expectedNav !== 'string' && typeof body.expectedUrl === 'string' && p.url() !== body.expectedUrl) {
      return { status: 409, payload: { ok: false, error: 'The page changed since the last snapshot. Read the current page and request approval again if needed.' } };
    }
    const blocked = (reason) => ({
      status: 403,
      payload: { ok: false, code: 'BLOCKED', error: reason },
    });

    if (op === 'back') {
      const beforeUrl = p.url();
      let went = null;
      try {
        // In CDP mode a history traversal resolves at "commit" and then never
        // emits Playwright lifecycle events; settle() polls readyState instead.
        went = await p.goBack(
          CDP_MODE
            ? { waitUntil: 'commit', timeout: NAV_TIMEOUT_MS }
            : { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS },
        );
      } catch (err) {
        return { status: 502, payload: { ok: false, code: lastApprovalTimedOut ? 'APPROVAL_TIMEOUT' : undefined, error: lastApprovalTimedOut ? `Approval timed out for ${lastBlockedHost}.` : `Could not go back: ${firstLine(err)}` } };
      }
      const afterUrl = p.url();
      const moved = !!went || afterUrl !== beforeUrl;
      let finalHost = '';
      try {
        finalHost = new URL(afterUrl).hostname;
      } catch {
        /* ignore */
      }
      if ((await ensureHostAllowed(finalHost, 'navigation')) !== 'allowed') {
        return { status: 403, payload: { ok: false, code: 'DOMAIN_NOT_ALLOWED', error: 'Back landed off the allowlist.' } };
      }
      const bundle = await collectBundle(p, { cdpHistory: CDP_MODE });
      return { status: 200, payload: { ok: true, action: 'back', summary: moved ? 'went back' : 'no previous page', ...bundle } };
    }

    if (typeof body.expectedNav === 'string') {
      const state = snapshotStates.get(p);
      const currentNav = `${pageIds.get(p)}:${await p.evaluate(() => performance.timeOrigin).catch(() => 0)}`;
      if (!state || body.expectedNav !== currentNav || state.navSeq !== currentNav || body.expectedSnapshot !== state.snapshotId) {
        return { status: 409, payload: { ok: false, code: 'STALE_PAGE', error: 'The page or snapshot changed. Read the current page and request approval again.' } };
      }
      const saved = await p.evaluateHandle((id) => window.__ultronSnapshotRefs?.get(id)?.el || null, ref);
      const element = saved.asElement();
      const originalFingerprint = await p.evaluate((id) => window.__ultronSnapshotRefs?.get(id)?.fingerprint || '', ref);
      const mutationCount = await p.evaluate(() => window.__ultronMutations || 0);
      const needsRefresh = Date.now() - state.at > 2000 || mutationCount >= 10 || (typeof body.expectedUrl === 'string' && body.expectedUrl !== p.url());
      if (!element || !originalFingerprint) {
        await saved.dispose();
        return { status: 409, payload: { ok: false, code: 'STALE_PAGE', error: 'The approved control is no longer available. Read the page again.' } };
      }
      if (needsRefresh) {
        const fresh = await collectBundle(p);
        let newRef = await element.evaluate((el) => el.isConnected ? el.getAttribute('data-ultron-ref') : null).catch(() => null);
        if (!newRef && ref === 'e9999') {
          newRef = await element.evaluate((el) => {
            if (!el.isConnected) return null;
            const dialog = [...document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]')].filter((d) => { const r = d.getBoundingClientRect(); const s = getComputedStyle(d); return r.width >= 1 && r.height >= 1 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0; }).at(-1);
            const fingerprint = JSON.stringify([el.tagName, el.getAttribute('role'), el.getAttribute('type'), el.getAttribute('name'), el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('href'), el.getAttribute('autocomplete'), el.innerText?.slice(0, 200), !!dialog?.contains(el), el.closest('a[href]')?.getAttribute('href'), el.closest('form')?.getAttribute('action')]);
            el.setAttribute('data-ultron-ref', 'e9999');
            window.__ultronSnapshotRefs?.set('e9999', { el, fingerprint });
            return 'e9999';
          }).catch(() => null);
        }
        const newFingerprint = newRef ? await p.evaluate((id) => window.__ultronSnapshotRefs?.get(id)?.fingerprint || '', newRef) : '';
        const lines = (snapshot) => new Set(snapshot.split('\n').map((line) => line.replace(/^\[e\d+\]\s*/, '').replace(/ value="[^"]*"| \(empty\)/g, '')).filter(Boolean));
        const before = lines(state.snapshot), after = lines(fresh.snapshot);
        const overlap = [...before].filter((line) => after.has(line)).length;
        const substantial = Math.max(before.size, after.size) > 0 && overlap / Math.max(before.size, after.size) < 0.7;
        await saved.dispose();
        if (fresh.navSeq !== currentNav || !newRef || newFingerprint !== originalFingerprint || substantial) {
          return { status: 409, payload: { ok: false, code: 'STALE_PAGE', error: 'The page or approved control changed. Review the refreshed snapshot and request approval again.', freshPage: fresh } };
        }
        ref = newRef;
      } else {
        const valid = await element.evaluate((el, { id, expected }) => {
          const dialog = [...document.querySelectorAll('dialog[open], [role="dialog"], [role="alertdialog"], [aria-modal="true"]')].filter((d) => { const r = d.getBoundingClientRect(); const s = getComputedStyle(d); return r.width >= 1 && r.height >= 1 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0; }).at(-1);
          return el.isConnected && el.getAttribute('data-ultron-ref') === id && expected === JSON.stringify([el.tagName, el.getAttribute('role'), el.getAttribute('type'), el.getAttribute('name'), el.getAttribute('aria-label'), el.getAttribute('placeholder'), el.getAttribute('href'), el.getAttribute('autocomplete'), el.innerText?.slice(0, 200), !!dialog?.contains(el), el.closest('a[href]')?.getAttribute('href'), el.closest('form')?.getAttribute('action')]);
        }, { id: ref, expected: originalFingerprint }).catch(() => false);
        await saved.dispose();
        if (!valid) return { status: 409, payload: { ok: false, code: 'STALE_PAGE', error: 'The approved control changed. Read the page again.' } };
      }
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
      const beforeUrl = p.url();
      const info = await loc.evaluate((el) => {
        const norm = (s) =>
          String(s == null ? '' : s)
            .replace(/\s+/g, ' ')
            .trim();
        const ancestors = []; let node = el;
        while (node && ancestors.length < 20) { ancestors.push(node); node = node.parentElement || node.getRootNode()?.host; }
        const a = ancestors.find((item) => item.matches('a[href]'));
        const sensitiveForm = ancestors.some((item) => item.tagName === 'FORM' && [...item.querySelectorAll('input,select,textarea')].some((field) => /password|passwd|passcode|\bpwd\b|one-time-code|cc-|cvv|cvc|card.number|credit.card|debit.card|routing.number|account.number|iban|sort.code/i.test([field.getAttribute('type'), field.getAttribute('autocomplete'), field.getAttribute('name'), field.id, field.getAttribute('placeholder'), field.getAttribute('aria-label')].join(' '))));
        const img = el.querySelector ? el.querySelector('img[alt]') : null;
        const tag = el.tagName.toLowerCase();
        return {
          label: norm(
            [
              ...ancestors.slice(0, 8).flatMap((item) => [item.getAttribute('aria-label'), item.getAttribute('title')]),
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
          sensitiveForm,
        };
      });
      const reason = guardClick(info);
      if (reason) {
        log(`blocked click ${ref}: ${reason}`);
        return blocked(reason);
      }
      if (ref === 'e9999' && info.sensitiveForm) return blocked('Text fallback cannot click controls inside password or payment forms.');
      const popupPromise = p.waitForEvent('popup', { timeout: 1200 }).catch(() => null);
      try {
        await loc.click({ timeout: ACTION_TIMEOUT_MS });
      } catch (err) {
        return { status: 422, payload: { ok: false, code: lastApprovalTimedOut ? 'APPROVAL_TIMEOUT' : undefined, error: lastApprovalTimedOut ? `Approval timed out for ${lastBlockedHost}.` : `Could not click ${ref}: ${firstLine(err)}` } };
      }
      const popup = await popupPromise;
      if (popup && !popup.isClosed()) {
        if (CDP_MODE && !managedPages.has(popup)) adoptCdpPage(popup);
        page = popup;
        await popup.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
      }
      await syncPopupPages();
      let active = page && !page.isClosed() ? page : p;
      const finalUrl = active.url();
      if (finalUrl && finalUrl !== 'about:blank' && !hostAllowed(new URL(finalUrl).hostname)) {
        return { status: 403, payload: { ok: false, code: 'DOMAIN_NOT_ALLOWED', error: 'Click led to a non-allowlisted domain.' } };
      }
      let bundle = await collectBundle(active);
      await syncPopupPages();
      if (page && !page.isClosed() && page !== active) {
        active = page;
        if (active.url() !== 'about:blank' && !hostAllowed(new URL(active.url()).hostname)) return { status: 403, payload: { ok: false, code: 'DOMAIN_NOT_ALLOWED', error: 'Click led to a non-allowlisted domain.' } };
        bundle = await collectBundle(active);
      }
      if (bundle.url && bundle.url !== 'about:blank' && !hostAllowed(new URL(bundle.url).hostname)) return { status: 403, payload: { ok: false, code: 'DOMAIN_NOT_ALLOWED', error: 'Click led to a non-allowlisted domain.' } };
      return { status: 200, payload: { ok: true, action: 'click', summary: `clicked ${ref}${active !== p ? '; opened a new tab' : bundle.url !== beforeUrl ? '; URL changed' : '; no URL change detected'}`, ...bundle } };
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
      const readValue = () => loc.evaluate((el) => el.isContentEditable ? el.innerText : el.value);
      const submitState = () => loc.evaluate((el) => {
        const form = el.form || el.closest('form');
        if (!form) return null;
        return [...form.querySelectorAll('button:not([type]), button[type="submit"], input[type="submit"]')].map((button) => !button.disabled && button.getAttribute('aria-disabled') !== 'true');
      }).catch(() => null);
      const beforeSubmit = await submitState();
      let method = 'fill';
      let fillError = '';
      try { await loc.fill(text, { timeout: ACTION_TIMEOUT_MS }); } catch (err) { fillError = firstLine(err); }
      await p.waitForTimeout(250);
      let actual = await readValue().catch(() => null);
      if (actual !== text) {
        if (info.tag === 'input' && !['text', 'search', 'email', 'url', 'tel'].includes(info.type)) {
          return { status: 422, payload: { ok: false, error: `Could not verify the value in ${ref}${fillError ? `: ${fillError}` : '.'} Keyboard fallback is not supported for this field type.` } };
        }
        try {
          await loc.click({ timeout: ACTION_TIMEOUT_MS });
          const focusSafe = () => loc.evaluate((el) => {
            const root = el.getRootNode();
            const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
            const hint = [el.getAttribute('type'), el.getAttribute('name'), el.id, el.getAttribute('placeholder'), el.getAttribute('aria-label'), ac].join(' ');
            return root.activeElement === el && !/password|passwd|passcode|\bpwd\b|one-time-code|(?:^|\s)cc-[a-z-]+|cvv|cvc|security.code|card.number|credit.card|debit.card|routing.number|account.number|iban|sort.code/i.test(hint);
          }).catch(() => false);
          if (!await focusSafe()) return blocked('Keyboard fallback refused: the approved field is not focused or is protected.');
          await p.keyboard.press('ControlOrMeta+A');
          if (!await focusSafe()) return blocked('Keyboard fallback stopped because focus changed.');
          await p.keyboard.press('Backspace');
          for (const character of text) {
            if (!await focusSafe()) return blocked('Keyboard fallback stopped because focus changed.');
            await p.keyboard.type(character);
          }
          await p.waitForTimeout(250);
          actual = await readValue();
          method = 'keystrokes';
        } catch (err) {
          return { status: 422, payload: { ok: false, error: `Could not type into ${ref}: ${firstLine(err)}` } };
        }
      }
      if (actual !== text) return { status: 422, payload: { ok: false, error: `Could not verify the entered value in ${ref}; the field may transform or reject input.` } };
      const afterSubmit = await submitState();
      const bundle = await collectBundle(p);
      log(`typed into ${ref} using ${method}`);
      return { status: 200, payload: { ok: true, action: 'type', summary: `typed into ${ref} using ${method}; DOM value verified (application state not independently verified)`, typingMethod: method, submitState: { before: beforeSubmit, after: afterSubmit }, ...bundle } };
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
    const beforeUrl = p.url();
    const popupPromise = p.waitForEvent('popup', { timeout: 1200 }).catch(() => null);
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
    const popup = await popupPromise;
    if (popup && !popup.isClosed()) {
      if (CDP_MODE && !managedPages.has(popup)) adoptCdpPage(popup);
      page = popup;
      await popup.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
    }
    await p.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
    await syncPopupPages();
    let active = page && !page.isClosed() ? page : p;
    const finalUrl = active.url();
    if (finalUrl && finalUrl !== 'about:blank' && !hostAllowed(new URL(finalUrl).hostname)) {
      return { status: 403, payload: { ok: false, code: 'DOMAIN_NOT_ALLOWED', error: 'Form submission led to a non-allowlisted domain.' } };
    }
    let bundle = await collectBundle(active);
    await syncPopupPages();
    if (page && !page.isClosed() && page !== active) {
      active = page;
      if (active.url() !== 'about:blank' && !hostAllowed(new URL(active.url()).hostname)) return { status: 403, payload: { ok: false, code: 'DOMAIN_NOT_ALLOWED', error: 'Form submission led to a non-allowlisted domain.' } };
      bundle = await collectBundle(active);
    }
    if (bundle.url && bundle.url !== 'about:blank' && !hostAllowed(new URL(bundle.url).hostname)) return { status: 403, payload: { ok: false, code: 'DOMAIN_NOT_ALLOWED', error: 'Form submission led to a non-allowlisted domain.' } };
    return { status: 200, payload: { ok: true, action: 'submit', summary: `submitted form via ${ref}${active !== p ? '; opened a new tab' : bundle.url !== beforeUrl ? '; URL changed' : '; no URL change detected'}`, ...bundle } };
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
    const attached = cdpAttached && !!browser && browser.isConnected();
    const available = attached || (CDP_MODE ? await cdpReachable() : false);
    sendJson(res, 200, {
      ok: true,
      service: 'ultron-web-bridge',
      allowlist: effectiveAllowlist(),
      baseAllowlist: BASE_ALLOWLIST,
      browser: browserLabel || 'not launched',
      tokenConfigured: !!TOKEN,
      cdp: {
        enabled: CDP_MODE,
        endpoint: CDP_ENDPOINT || CDP_ENDPOINT_RAW,
        attached,
        available,
      },
    });
    return;
  }

  if ((req.method === 'GET' && ['/pending', '/managed', '/allowlist'].includes(pathname)) ||
      (req.method === 'POST' && ['/browse', '/find', '/act', '/close', '/decide', '/allowlist'].includes(pathname))) {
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
    if (pathname === '/pending') {
      sendJson(res, 200, { ok: true, pending: [...pendingIds.values()].map(({ id, host, kind, count, expiresAt }) => ({ id, host, kind, count, expiresAt })) });
      return;
    }
    if (pathname === '/managed') {
      sendJson(res, 200, { ok: true, pages: [...managedPages].filter((p) => !p.isClosed()).map((p) => { try { const u = new URL(p.url()); return { host: u.hostname }; } catch { return { host: '' }; } }) });
      return;
    }
    if (pathname === '/allowlist' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, base: BASE_ALLOWLIST, extra: extraAllowlist, session: [...sessionAllowed] });
      return;
    }
    if (pathname === '/allowlist') {
      const body = await readJson(req, res);
      if (!body) return;
      const host = normalizeHost(body.host);
      if (!host || !['add', 'remove'].includes(body.op)) { sendJson(res, 400, { ok: false, error: 'Invalid host or operation.' }); return; }
      try {
        saveExtra(host, body.op === 'add');
        if (body.op === 'add' && pendingHosts.has(host)) pendingHosts.get(host).finish('allowed');
        sendJson(res, 200, { ok: true, extra: extraAllowlist });
      } catch { sendJson(res, 500, { ok: false, error: 'Could not save allowlist.' }); }
      return;
    }
    if (pathname === '/decide') {
      const body = await readJson(req, res);
      if (!body) return;
      const pending = pendingIds.get(body.id);
      if (!pending || Date.now() >= pending.expiresAt) {
        if (pending) pending.finish('timeout');
        const outcome = hostDecisions.get(body.id);
        const expired = !outcome || outcome === 'timeout';
        sendJson(res, 409, { ok: false, code: expired ? 'EXPIRED' : 'ALREADY_DECIDED', error: expired ? 'Approval expired.' : 'Approval already decided.' }); return;
      }
      if (!['allow', 'always', 'deny'].includes(body.decision)) { sendJson(res, 400, { ok: false, error: 'Invalid decision.' }); return; }
      try {
        if (body.decision === 'always') saveExtra(pending.host, true);
        else if (body.decision === 'allow') sessionAllowed.add(pending.host);
        else sessionDenied.add(pending.host);
        pending.finish(body.decision === 'deny' ? 'denied' : 'allowed');
        sendJson(res, 200, { ok: true, extra: extraAllowlist });
      } catch { sendJson(res, 500, { ok: false, error: 'Could not save allowlist.' }); }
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
    if (pathname === '/find') {
      await handleFind(req, res);
      return;
    }
    const body = await readJson(req, res);
    if (!body) return;
    await runExclusive(closeBrowser);
    if (!CDP_MODE) log('browser closed');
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
  for (const pending of pendingIds.values()) pending.finish('denied');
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
  const allow = effectiveAllowlist().join(', ') || '(empty — domains require approval)';
  const modeLine = CDP_MODE
    ? `  cdp       : attach ${CDP_ENDPOINT || `(invalid endpoint "${CDP_ENDPOINT_RAW}")`} — start Chrome with "${CDP_LAUNCH_HINT}" (dedicated profile)`
    : `  browser   : ${PREFERRED_BROWSER || 'chromium -> chrome -> msedge fallback'}, headless=${HEADLESS}`;
  if (CDP_MODE && !CDP_ENDPOINT) {
    process.stderr.write(
      `[web-bridge] WEB_BRIDGE_CDP_ENDPOINT must be a loopback http URL (got "${CDP_ENDPOINT_RAW}"); CDP attach will fail.\n`,
    );
  }
  process.stdout.write(
    [
      'Ultron Web Bridge',
      `  listening : http://127.0.0.1:${PORT} (loopback only)`,
      `  token     : ${TOKEN ? 'loaded' : 'MISSING — set VITE_ACTION_BRIDGE_TOKEN (or VITE_WEB_BRIDGE_TOKEN) in .env.local'}`,
      `  allowlist : ${allow}`,
      modeLine,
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
