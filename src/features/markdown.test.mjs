import { test } from 'node:test';
import assert from 'node:assert/strict';
import { safeUrl, displayHost, splitQaReport, splitFindings, formatMarkdown } from './markdown.ts';

test('links only allow explicit safe schemes and expose actual host', () => {
  assert.equal(safeUrl('javascript:alert(1)'), '');
  assert.equal(safeUrl('//evil.example'), '');
  assert.equal(safeUrl('data:text/html,hello'), '');
  assert.equal(safeUrl('https://example.com/path'), 'https://example.com/path');
  assert.equal(displayHost('https://evil.example/path'), 'evil.example');
  assert.equal(displayHost('mailto:a@example.com'), 'a@example.com');
});
test('QA sections and findings preserve Markdown and ignore unrelated reports', () => {
  const source = '# Report\n\n### Verified Findings\n\n- **P1:** a\n- P2: b\n\n### Suspected Findings / Risks\n\n- unverified\n\n### Next Steps\n\nCheck it';
  const report = splitQaReport(source);
  assert.equal(report.sections.length, 3);
  assert.equal(report.sections[0].kind, 'verified');
  assert.equal(splitFindings(report.sections[0].content).length, 2);
  assert.equal(splitQaReport('### Next Steps\nhello'), null);
});
test('copy formats use Markdown AST and strip unsafe HTML', () => {
  const text = '# Heading\n\n**bold** [label](https://example.com)\n\n- One\n- Two\n\n```js\nconst x = 1;\n```\n\n<script>alert(1)</script>';
  assert.equal(formatMarkdown(text, 'markdown'), text);
  const plain = formatMarkdown(text, 'plain');
  assert.match(plain, /Heading/);
  assert.match(plain, /label \(https:\/\/example.com\/\)/);
  assert.doesNotMatch(plain, /<script>/);
  assert.match(formatMarkdown(text, 'slack'), /\*Heading\*/);
  assert.match(formatMarkdown(text, 'jira'), /h1\. Heading/);
});
