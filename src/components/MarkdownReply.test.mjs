import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('assistant Markdown renders safely with visible target host', async () => {
  const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent' });
  try {
    const { MarkdownReply } = await vite.ssrLoadModule('/src/components/MarkdownReply.tsx');
    const source = '### Heading\n\n**bold** [trusted](https://evil.example/path) [bad](javascript:alert(1))\n\n<script>alert(1)</script>\n\n| a | b |\n| - | - |\n| 1 | 2 |';
    const html = renderToStaticMarkup(createElement(MarkdownReply, { source, streaming: false }));
    assert.match(html, /<h3>Heading<\/h3>/);
    assert.match(html, /<strong>bold<\/strong>/);
    assert.match(html, /evil\.example/);
    assert.match(html, /<table>/);
    assert.doesNotMatch(html, /<script>/);
    assert.doesNotMatch(html, /href="javascript:/);
  } finally { await vite.close(); }
});
