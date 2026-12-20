import { test } from 'node:test';
import assert from 'node:assert/strict';
import { needsAspioGuide, readAspioGuide } from './aspioGuide.ts';

test('Vera guide-first actions and explicit opt-out', () => {
  assert.equal(needsAspioGuide('tester', 'Read my Aspio QA guide, then test https://app.aspio.io.'), true);
  assert.equal(needsAspioGuide('tester', 'Test https://business.aspio.io'), true);
  assert.equal(needsAspioGuide('tester', 'Proceed without the guide and test https://app.aspio.io'), false);
  assert.equal(needsAspioGuide('mero', 'Test https://app.aspio.io'), false);
});

test('offline or invalid guide fails closed before work starts', async () => {
  let called = false;
  await assert.rejects(readAspioGuide(false, async () => { called = true; return { result: {} }; }));
  assert.equal(called, false);
  await assert.rejects(readAspioGuide(true, async () => { throw new Error('bridge offline'); }));
  await assert.rejects(readAspioGuide(true, async () => ({ result: { content: '' } })));
  assert.equal(await readAspioGuide(true, async () => ({ result: { content: 'reference' } })), 'reference');
});
