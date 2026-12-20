import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import { toString } from 'mdast-util-to-string';
import type { Root, RootContent, Heading } from 'mdast';

const parser = unified().use(remarkParse).use(remarkGfm);
export const parseMarkdown = (text: string): Root => parser.parse(text);
export function safeUrl(value: string): string {
  try { const url = new URL(value); return ['http:', 'https:', 'mailto:'].includes(url.protocol) ? url.href : ''; } catch { return ''; }
}
export function displayHost(value: string): string {
  try { const url = new URL(value); return url.protocol === 'mailto:' ? url.pathname : url.host; } catch { return ''; }
}
export type CopyFormat = 'markdown' | 'plain' | 'slack' | 'jira';
export function formatMarkdown(text: string, format: CopyFormat): string {
  if (format === 'markdown') return text;
  const tree = parseMarkdown(text);
  function render(node: RootContent | Root | import('mdast').PhrasingContent): string {
    if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'code') {
      if (node.type === 'code' && format !== 'plain') return `\`\`\`\n${node.value}\n\`\`\``;
      if (node.type === 'inlineCode' && format !== 'plain') return `\`${node.value}\``;
      return node.value;
    }
    if (node.type === 'html') return '';
    if (node.type === 'link') {
      const label = toString(node); const url = safeUrl(node.url);
      if (!url) return label;
      return format === 'slack' ? `<${url}|${label}>` : format === 'jira' ? `[${label}|${url}]` : `${label} (${url})`;
    }
    if (node.type === 'image') return node.alt || '';
    if ('children' in node) {
      const children = node.children.map((child) => render(child as RootContent));
      if (node.type === 'root' || node.type === 'blockquote') return children.join('\n\n');
      if (node.type === 'list') return children.map((child, i) => `${node.ordered ? `${(node.start || 1) + i}.` : '-'} ${child}`).join('\n');
      if (node.type === 'listItem') return children.join('\n');
      if (node.type === 'table') return children.join('\n');
      if (node.type === 'tableRow') return children.join(' | ');
      const value = children.join('');
      if (node.type === 'heading' && format === 'jira') return `h${node.depth}. ${value}`;
      if (node.type === 'heading' && format === 'slack') return `*${value}*`;
      if (node.type === 'strong' && format !== 'plain') return `*${value}*`;
      if (node.type === 'emphasis' && format !== 'plain') return `_${value}_`;
      return value;
    }
    return node.type === 'break' ? '\n' : '';
  }
  return render(tree).trim();
}

export interface QaSection { title: string; content: string; kind: 'verified' | 'suspected' | 'next'; }
export function splitQaReport(text: string): { intro: string; sections: QaSection[] } | null {
  const nodes = parseMarkdown(text).children;
  const headings = nodes.flatMap((node, index) => {
    if (node.type !== 'heading') return [];
    const title = toString(node as Heading).trim().replace(/[:：]+$/, '');
    const kind: QaSection['kind'] | null = /^verified findings?$/i.test(title) ? 'verified' : /^(suspected findings?(\s*\/\s*risks?)?|risks?)$/i.test(title) ? 'suspected' : /^(next steps?|recommended next steps?)$/i.test(title) ? 'next' : null;
    return kind && node.position?.start.offset !== undefined ? [{ node, index, title, kind }] : [];
  });
  if (headings.length < 2) return null;
  return { intro: text.slice(0, headings[0].node.position!.start.offset), sections: headings.map((h, i) => ({ title: h.title, kind: h.kind, content: text.slice(h.node.position!.end.offset!, headings[i + 1]?.node.position?.start.offset ?? text.length).trim() })) };
}
export function splitFindings(text: string): string[] {
  const tree = parseMarkdown(text);
  if (tree.children.length !== 1 || tree.children[0].type !== 'list') return [text];
  return tree.children[0].children.map((node) => text.slice(node.position!.start.offset!, node.position!.end.offset!));
}
