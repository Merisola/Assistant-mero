import { useMemo, useState, type ComponentProps } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { displayHost, formatMarkdown, safeUrl, splitFindings, splitQaReport, type CopyFormat, type QaSection } from '../features/markdown';

async function copyText(text: string) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  const area = document.createElement('textarea');
  area.value = text; area.style.position = 'fixed'; area.style.opacity = '0';
  document.body.appendChild(area); area.select();
  try { if (!document.execCommand('copy')) throw new Error('Clipboard unavailable'); } finally { area.remove(); }
}
function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [status, setStatus] = useState('');
  const copy = () => {
    setStatus('Copying…');
    void copyText(text).then(() => setStatus('Copied')).catch(() => setStatus('Copy failed'));
    window.setTimeout(() => setStatus(''), 2500);
  };
  return <button type="button" className="md-copy" onClick={copy} aria-label={`${label}${status ? `: ${status}` : ''}`}><span aria-live="polite">{status || label}</span></button>;
}
function MessageCopy({ source }: { source: string }) {
  const [format, setFormat] = useState<CopyFormat>('markdown');
  return <div className="md-toolbar"><CopyButton text={formatMarkdown(source, format)} label="Copy reply" />
    <label><span className="sr-only">Copy format</span><select value={format} onChange={(e) => setFormat(e.target.value as CopyFormat)} aria-label="Copy format">
      <option value="markdown">Markdown</option><option value="plain">Plain text</option><option value="slack">Slack</option><option value="jira">Jira</option>
    </select></label>
  </div>;
}
function MarkdownBody({ source, streaming = false }: { source: string; streaming?: boolean }) {
  const components: ComponentProps<typeof Markdown>['components'] = {
    a: ({ href, children }) => {
      const url = safeUrl(href || '');
      return url ? <a href={url} title={url} target="_blank" rel="noopener noreferrer">{children} <span className="md-link-host">({displayHost(url)})</span></a> : <>{children}</>;
    },
    img: ({ src, alt }) => {
      const url = safeUrl(typeof src === 'string' ? src : '');
      return url && /^https?:/i.test(url) ? <a href={url} title={url} target="_blank" rel="noopener noreferrer">{alt || 'Image'} <span className="md-link-host">({displayHost(url)})</span></a> : <>{alt}</>;
    },
    pre: ({ children, node }) => {
      const start = node?.position?.start.offset; const end = node?.position?.end.offset;
      const raw = start !== undefined && end !== undefined ? source.slice(start, end) : '';
      const code = raw.replace(/^\s*(`{3,}|~{3,})[^\n]*\n/, '').replace(/\n\s*(`{3,}|~{3,})\s*$/, '');
      return <div className="md-block">{!streaming && raw && <CopyButton text={code} label="Copy code" />}<pre>{children}</pre></div>;
    },
    table: ({ children, node }) => {
      const start = node?.position?.start.offset; const end = node?.position?.end.offset;
      const raw = start !== undefined && end !== undefined ? source.slice(start, end) : '';
      return <div className="md-block">{!streaming && raw && <CopyButton text={raw} label="Copy table" />}<div className="md-table-scroll"><table>{children}</table></div></div>;
    },
    input: ({ checked }) => <input type="checkbox" checked={checked} disabled readOnly />,
  };
  return <div className="markdown-body"><Markdown remarkPlugins={[remarkGfm]} skipHtml urlTransform={safeUrl} components={components}>{source}</Markdown></div>;
}
function Finding({ source }: { source: string }) {
  const severity = source.match(/\bP[0-2]\b/i)?.[0].toUpperCase();
  const status = source.match(/\bstatus\s*:\s*(unverified|blocked|failed|fail|passed|pass)\b/i)?.[1];
  const candidate = source.match(/https?:\/\/[^\s<>\])]+/i)?.[0].replace(/[.,;!?]+$/, '');
  const url = candidate && safeUrl(candidate);
  return <div className="qa-finding">
    {(severity || status) && <div className="qa-badges">{severity && <span>{severity}</span>}{status && <span>{status}</span>}</div>}
    <MarkdownBody source={source} />
    <div className="qa-actions"><CopyButton text={source} label="Copy bug draft" />
      <button type="button" onClick={() => window.dispatchEvent(new CustomEvent('ultron-prefill', { detail: `Re-run this check using the existing safety and approval rules: ${formatMarkdown(source, 'plain')}` }))}>Re-run check…</button>
      {url && <a href={url} target="_blank" rel="noopener noreferrer" title={url}>Open target ({displayHost(url)})</a>}
    </div>
  </div>;
}
function ReportSection({ section, open, onToggle }: { section: QaSection; open: boolean; onToggle: (open: boolean) => void }) {
  const findings = splitFindings(section.content);
  return <details className="qa-section" open={open} onToggle={(event) => onToggle(event.currentTarget.open)}>
    <summary>{section.title}{findings.length > 1 ? ` (${findings.length})` : ''}</summary>
    <div className="qa-section-body"><CopyButton text={section.content} label="Copy section" />
      {findings.map((finding, i) => <Finding key={i} source={finding} />)}
    </div>
  </details>;
}
export function MarkdownReply({ source, streaming }: { source: string; streaming: boolean }) {
  const report = useMemo(() => streaming ? null : splitQaReport(source), [source, streaming]);
  const long = source.length > 2500;
  const [overrides, setOverrides] = useState<Record<number, boolean>>({});
  return <div className="reply-content">
    {!streaming && <MessageCopy source={source} />}
    {!report ? <MarkdownBody source={source} streaming={streaming} /> : <>
      {report.intro.trim() && <MarkdownBody source={report.intro} />}
      <div className="qa-actions"><button type="button" onClick={() => setOverrides(Object.fromEntries(report.sections.map((_, i) => [i, true])))}>Expand all</button><button type="button" onClick={() => setOverrides(Object.fromEntries(report.sections.map((_, i) => [i, false])))}>Collapse all</button></div>
      {report.sections.map((section, index) => <ReportSection key={`${section.kind}-${index}`} section={section} open={overrides[index] ?? (!long || section.kind === 'verified')} onToggle={(open) => setOverrides((old) => old[index] === open ? old : { ...old, [index]: open })} />)}
    </>}
  </div>;
}
