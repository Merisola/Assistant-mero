import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { createSources } from './sources.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let envFile = {};
try {
  const raw = await fs.readFile(path.join(root, '.env.local'), 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match) envFile[match[1]] = match[2].replace(/^(["'])(.*)\1$/, '$2');
  }
} catch { /* optional */ }
const setting = (key) => (process.env[key] ?? envFile[key] ?? '').trim();
const token = setting('CONTEXT_BRIDGE_TOKEN') || setting('VITE_CONTEXT_BRIDGE_TOKEN') || setting('VITE_ACTION_BRIDGE_TOKEN');
const port = Number(setting('CONTEXT_BRIDGE_PORT') || 8767);
const resolve = (value) => value ? path.resolve(root, value) : '';
const sources = createSources({ notes: resolve(setting('CONTEXT_NOTES_DIR')), tasks: resolve(setting('CONTEXT_TASKS_FILE')), finance: resolve(setting('CONTEXT_FINANCE_CSV')), calendar: setting('CONTEXT_CALENDAR_ICS_URL'), drafts: resolve(setting('CONTEXT_DRAFTS_DIR')) });
const contextFile = path.join(root, 'context', 'user-context.json');
const emptyContext = { version: 1, profile: { name: '', timezone: '', locale: '' }, routines: [], priorities: [], constraints: [], permissions: { withoutAsking: ['read_notes', 'read_tasks', 'read_calendar', 'read_finance'], askFirst: [], never: [] }, instructions: '' };
const validContext = (c) => c && typeof c === 'object' && !Array.isArray(c) && c.version === 1 && c.profile && typeof c.profile === 'object' && ['name', 'timezone', 'locale'].every((k) => typeof c.profile[k] === 'string') && ['routines', 'priorities', 'constraints'].every((k) => Array.isArray(c[k]) && c[k].every((v) => typeof v === 'string')) && c.permissions && ['withoutAsking', 'askFirst', 'never'].every((k) => Array.isArray(c.permissions[k]) && c.permissions[k].every((v) => typeof v === 'string')) && typeof c.instructions === 'string' && JSON.stringify(c).length <= 16000;
async function getContext() {
  try { const c = JSON.parse(await fs.readFile(contextFile, 'utf8')); if (!validContext(c)) throw new Error('Invalid context file'); return c; }
  catch (error) { if (error.code === 'ENOENT') return emptyContext; throw error; }
}
const origins = new Set(['http://localhost:5173', 'http://127.0.0.1:5173', 'http://localhost:4173', 'http://127.0.0.1:4173']);
function respond(res, status, data) { res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); res.end(JSON.stringify(data)); }
async function body(req) {
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > 20000) throw new Error('Request too large'); chunks.push(chunk); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
function validateArgs(schema, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  if (Object.keys(args).some((key) => !Object.hasOwn(schema.properties, key))) return false;
  if ((schema.required || []).some((key) => !Object.hasOwn(args, key))) return false;
  return Object.entries(args).every(([key, value]) => typeof value === schema.properties[key].type && (typeof value !== 'string' || (value.trim().length > 0 && value.length <= (schema.properties[key].maxLength ?? 500))));
}
const server = http.createServer(async (req, res) => {
  try {
    const host = req.headers.host || '';
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host)) return respond(res, 403, { ok: false, error: 'Invalid host' });
    const origin = req.headers.origin;
    if (origin && !origins.has(origin)) return respond(res, 403, { ok: false, error: 'Invalid origin' });
    if (origin) { res.setHeader('Access-Control-Allow-Origin', origin); res.setHeader('Vary', 'Origin'); }
    if (req.method === 'OPTIONS') { res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type, X-Action-Token' }); return res.end(); }
    const supplied = Buffer.from(req.headers['x-action-token'] || ''); const expected = Buffer.from(token);
    if (!token || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return respond(res, 401, { ok: false, error: 'Unauthorized' });
    if (req.url === '/health' && req.method === 'GET') return respond(res, 200, { ok: true, sources: sources.map(({ id, label, configured }) => ({ id, label, configured })) });
    if (req.url === '/tools' && req.method === 'GET') return respond(res, 200, { ok: true, tools: sources.filter((s) => s.configured).flatMap((s) => s.tools.map(({ name, description, parameters }) => ({ name, description, parameters }))) });
    if (req.url === '/context' && req.method === 'GET') return respond(res, 200, { ok: true, context: await getContext() });
    if (req.url === '/context' && req.method === 'PUT') {
      const data = await body(req);
      if (!validContext(data.context)) return respond(res, 400, { ok: false, error: 'Invalid context schema or context exceeds 16000 characters' });
      await fs.mkdir(path.dirname(contextFile), { recursive: true });
      await fs.writeFile(contextFile, JSON.stringify(data.context, null, 2) + '\n', { mode: 0o600 });
      return respond(res, 200, { ok: true, context: data.context });
    }
    if (req.url === '/call' && req.method === 'POST') {
      const data = await body(req);
      const source = sources.find((s) => s.configured && s.tools.some((t) => t.name === data.name));
      const entry = source?.tools.find((t) => t.name === data.name);
      if (!entry || !validateArgs(entry.parameters, data.args)) return respond(res, 400, { ok: false, error: 'Unknown tool or invalid arguments' });
      const context = await getContext();
      const permission = source.permission || `read_${source.id === 'finances' ? 'finance' : source.id}`;
      if (context.permissions.never.includes(permission) || context.permissions.askFirst.includes(permission) || !context.permissions.withoutAsking.includes(permission)) return respond(res, 403, { ok: false, error: 'Source operation is not permitted without asking; approvals are not available yet.' });
      try { const result = await entry.handler(data.args); return respond(res, 200, { ok: true, source: source.id, fetchedAt: new Date().toISOString(), result }); }
      catch (error) { console.error(`Context source ${source.id} failed:`, error.message); return respond(res, 502, { ok: false, error: `Could not access ${source.label}. Check its configuration and data.` }); }
    }
    respond(res, 404, { ok: false, error: 'Not found' });
  } catch { if (!res.headersSent) respond(res, 400, { ok: false, error: 'Invalid request or context file' }); else res.end(); }
});
if (!token) { console.error('Set CONTEXT_BRIDGE_TOKEN or VITE_ACTION_BRIDGE_TOKEN before starting Context Bridge.'); process.exit(1); }
server.listen(port, '127.0.0.1', () => console.log(`Context Bridge listening on 127.0.0.1:${port}`));
