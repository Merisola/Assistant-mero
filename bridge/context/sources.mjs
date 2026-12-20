import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import ICAL from 'ical.js';
import { parse } from 'csv-parse/sync';

const MAX_FILE = 1024 * 1024;
async function readFile(file) {
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > MAX_FILE) throw new Error('File unavailable or too large');
  return fs.readFile(file, 'utf8');
}
async function markdownFiles(root) {
  const base = await fs.realpath(root);
  const results = [];
  async function walk(dir, depth) {
    if (depth > 8 || results.length >= 500) return;
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (results.length >= 500) break;
      if (entry.name.startsWith('.')) continue;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(file, depth + 1);
      else if (entry.isFile() && /\.md$/i.test(entry.name)) results.push(file);
    }
  }
  await walk(base, 0);
  return { base, results };
}
const object = (properties, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}) });
const text = (description) => ({ type: 'string', description });
const tool = (name, description, parameters, handler) => ({ name, description, parameters, handler });

export function createSources(config) {
  return [
    { id: 'notes', label: 'Markdown notes', configured: Boolean(config.notes), tools: [
      tool('notes_search', 'Search local Markdown notes for text; returns matching excerpts and relative paths.', object({ query: text('Text to search for (1–120 characters).') }, ['query']), async ({ query }) => {
        const { base, results } = await markdownFiles(config.notes);
        const matches = [];
        for (const file of results) {
          const content = await readFile(file);
          const index = content.toLowerCase().indexOf(query.toLowerCase());
          if (index >= 0) matches.push({ path: path.relative(base, file).replaceAll('\\', '/'), excerpt: content.slice(Math.max(0, index - 100), index + 250) });
          if (matches.length === 20) break;
        }
        return { matches };
      }),
      tool('notes_read', 'Read a Markdown note by relative path returned from notes_search.', object({ path: text('Relative Markdown path.') }, ['path']), async (args) => {
        const { base, results } = await markdownFiles(config.notes);
        const file = results.find((f) => path.relative(base, f).replaceAll('\\', '/') === args.path);
        if (!file) throw new Error('Note not found');
        return { path: args.path, content: (await readFile(file)).slice(0, 12000) };
      }),
    ] },
    { id: 'tasks', label: 'Markdown tasks', configured: Boolean(config.tasks), tools: [
      tool('tasks_list', 'List unchecked Markdown checklist tasks, optionally including completed tasks.', object({ include_completed: { type: 'boolean', description: 'Include checked tasks.' } }), async ({ include_completed }) => {
        const content = await readFile(config.tasks);
        const matches = [...content.matchAll(/^\s*[-*+]\s+\[([ xX])\]\s+(.+)$/gm)];
        return { tasks: matches.filter((m) => include_completed || m[1] === ' ').slice(0, 100).map((m) => ({ text: m[2].slice(0, 500), completed: m[1] !== ' ' })), truncated: matches.length > 100 };
      }),
    ] },
    { id: 'calendar', label: 'Google Calendar ICS', configured: Boolean(config.calendar), tools: [
      tool('calendar_events', 'Read calendar events in a UTC date range, including recurring occurrences. Range is inclusive start and exclusive end, at most 31 days.', object({ start: text('Inclusive start date YYYY-MM-DD in UTC.'), end: text('Exclusive end date YYYY-MM-DD in UTC.') }, ['start', 'end']), async ({ start, end }) => {
        const from = Date.parse(`${start}T00:00:00Z`), to = Date.parse(`${end}T00:00:00Z`);
        if (!/^\d{4}-\d\d-\d\d$/.test(start) || !/^\d{4}-\d\d-\d\d$/.test(end) || !Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 31 * 86400000 || new Date(from).toISOString().slice(0, 10) !== start || new Date(to).toISOString().slice(0, 10) !== end) throw new Error('Invalid calendar range (maximum 31 days)');
        const url = new URL(config.calendar);
        if (url.protocol !== 'https:' || url.hostname !== 'calendar.google.com' || url.username || url.password || url.port) throw new Error('Calendar URL must be an HTTPS calendar.google.com URL');
        const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(12000) });
        if (!response.ok) throw new Error(`Calendar returned HTTP ${response.status}`);
        const length = Number(response.headers.get('content-length'));
        if (length > MAX_FILE) throw new Error('Calendar feed too large');
        const reader = response.body.getReader(); let size = 0; const chunks = [];
        for (;;) { const { value, done } = await reader.read(); if (done) break; size += value.length; if (size > MAX_FILE) { await reader.cancel(); throw new Error('Calendar feed too large'); } chunks.push(value); }
        const data = new TextDecoder().decode(Buffer.concat(chunks));
        const root = new ICAL.Component(ICAL.parse(data));
        for (const component of root.getAllSubcomponents('vtimezone')) {
          const zone = new ICAL.Timezone(component);
          if (zone.tzid) ICAL.TimezoneService.register(zone);
        }
        const raw = root.getAllSubcomponents('vevent');
        const events = raw.map((c) => new ICAL.Event(c));
        const masters = events.filter((e) => !e.isRecurrenceException());
        for (const exception of events.filter((e) => e.isRecurrenceException())) {
          const master = masters.find((e) => e.uid === exception.uid);
          if (master) master.relateException(exception);
        }
        const out = [];
        for (const event of masters) {
          if (event.component.getFirstPropertyValue('status') === 'CANCELLED') continue;
          if (event.isRecurring()) {
            const iterator = event.iterator(); let occurrence; let count = 0;
            while ((occurrence = iterator.next()) && count++ < 10000) {
              const details = event.getOccurrenceDetails(occurrence);
              const ms = details.startDate.toJSDate().getTime();
              if (ms >= to) break;
              if (ms >= from && details.item.component.getFirstPropertyValue('status') !== 'CANCELLED') out.push({ title: details.item.summary || '(untitled)', start: details.startDate.toString(), end: details.endDate.toString() });
              if (out.length >= 200) break;
            }
            if (count >= 10000) throw new Error('Calendar recurrence expansion limit reached; narrow feed or use a later recurrence start');
          } else {
            const ms = event.startDate?.toJSDate().getTime();
            if (ms >= from && ms < to) out.push({ title: event.summary || '(untitled)', start: event.startDate.toString(), end: event.endDate?.toString() });
          }
          if (out.length >= 200) break;
        }
        return { events: out.sort((a, b) => a.start.localeCompare(b.start)).slice(0, 200), truncated: out.length >= 200, range: { start, end }, timezone: 'Dates are UTC boundaries; event timestamps retain feed timezone.' };
      }),
    ] },
    { id: 'finances', label: 'CSV finances', configured: Boolean(config.finance), tools: [
      tool('finance_summary', 'Summarize transactions by month and currency. Returns aggregate amounts only, never account numbers or transaction details.', object({ month: text('Month YYYY-MM.') }, ['month']), async ({ month }) => {
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new Error('Month must be YYYY-MM');
        const rows = parse(await readFile(config.finance), { columns: true, skip_empty_lines: true, bom: true, trim: true });
        if (rows.length && !['date', 'amount', 'currency'].every((key) => Object.hasOwn(rows[0], key))) throw new Error('CSV requires date, amount, currency columns');
        const totals = new Map();
        for (const row of rows) {
          if (!row.date.startsWith(month + '-')) continue;
          const amount = Number(row.amount), currency = row.currency.toUpperCase();
          if (!row.amount || !Number.isFinite(amount) || !/^[A-Z]{3}$/.test(currency)) throw new Error('Invalid amount or currency in CSV');
          const t = totals.get(currency) || { currency, income: 0, expenses: 0, count: 0 };
          if (amount >= 0) t.income += amount; else t.expenses += -amount;
          t.count++; totals.set(currency, t);
        }
        return { month, totals: [...totals.values()].map((t) => ({ ...t, income: Number(t.income.toFixed(2)), expenses: Number(t.expenses.toFixed(2)), net: Number((t.income - t.expenses).toFixed(2)) })) };
      }),
    ] },
    { id: 'drafts', label: 'Local Markdown drafts', configured: Boolean(config.drafts), permission: 'draft_notes', tools: [
      tool('notes_create_draft', 'Save a new local Markdown draft only when the user asks to save a note or report. Never overwrites or sends anything. Returns the actual saved path.', object({
        content: { type: 'string', description: 'Complete Markdown draft, at most 12000 characters.', maxLength: 12000 },
      }, ['content']), async ({ content }) => {
        if (typeof content !== 'string' || !content.trim() || content.length > 12000) throw new Error('Draft content must be 1–12000 characters');
        const directory = await fs.realpath(config.drafts);
        if (!(await fs.stat(directory)).isDirectory()) throw new Error('Draft directory unavailable');
        const filename = `ultron-draft-${randomUUID()}.md`;
        const file = path.join(directory, filename);
        await fs.writeFile(file, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        return { path: file, filename };
      }),
    ] },
  ];
}
