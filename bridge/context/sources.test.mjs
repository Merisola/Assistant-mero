import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSources } from './sources.mjs';

test('local source tools read actual files and finance never returns row details', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ultron-context-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'notes'));
  await fs.writeFile(path.join(dir, 'notes', 'one.md'), 'Project meeting tomorrow');
  await fs.writeFile(path.join(dir, 'tasks.md'), '- [ ] Ship feature\n- [x] Old task\n');
  await fs.writeFile(path.join(dir, 'finance.csv'), 'date,amount,currency,account\n2026-12-02,-12.50,USD,secret-account\n2026-12-03,20,USD,secret-account\n');
  const sources = createSources({ notes: path.join(dir, 'notes'), tasks: path.join(dir, 'tasks.md'), finance: path.join(dir, 'finance.csv') });
  const call = (name, args) => sources.flatMap((source) => source.tools).find((tool) => tool.name === name).handler(args);
  assert.equal((await call('notes_search', { query: 'meeting' })).matches[0].path, 'one.md');
  assert.equal((await call('notes_read', { path: 'one.md' })).content, 'Project meeting tomorrow');
  await assert.rejects(call('notes_read', { path: '../tasks.md' }));
  assert.deepEqual((await call('tasks_list', {})).tasks, [{ text: 'Ship feature', completed: false }]);
  const summary = await call('finance_summary', { month: '2026-12' });
  assert.deepEqual(summary.totals[0], { currency: 'USD', income: 20, expenses: 12.5, count: 2, net: 7.5 });
  assert.ok(!JSON.stringify(summary).includes('secret-account'));
});

test('calendar expands recurring events and validates the feed URL', async () => {
  const originalFetch = globalThis.fetch;
  const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:repeat', 'DTSTART:20261201T100000Z', 'DTEND:20261201T110000Z', 'RRULE:FREQ=DAILY;COUNT=3', 'SUMMARY:Meeting', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  globalThis.fetch = async () => new Response(ics);
  try {
    const sources = createSources({ calendar: 'https://calendar.google.com/calendar/ical/private/basic.ics' });
    const result = await sources[2].tools[0].handler({ start: '2026-12-01', end: '2026-12-05' });
    assert.equal(result.events.length, 3);
    const bad = createSources({ calendar: 'https://example.com/feed' });
    await assert.rejects(bad[2].tools[0].handler({ start: '2026-12-01', end: '2026-12-05' }));
  } finally { globalThis.fetch = originalFetch; }
});
