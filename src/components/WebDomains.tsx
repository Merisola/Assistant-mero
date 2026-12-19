import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { decideDomain, editDomain, getBridgePrivate, type DomainLists, type PendingHost } from '../features/browse';

const CHANGED = 'ultron-web-domains-changed';

/** Always mounted, including when the user is not on the talk page. */
export function WebDomainPrompts() {
  const [pending, setPending] = useState<PendingHost[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const seen = useRef(new Set<string>());
  useEffect(() => {
    let active = true;
    const poll = async () => {
      const result = await getBridgePrivate<{ pending: PendingHost[] }>('/pending');
      if (!active) return;
      if (!result.ok) { setPending([]); return; }
      const now = Date.now();
      const items = result.pending.filter((item) => item.expiresAt > now);
      if (items.some((item) => !seen.current.has(item.id))) {
        document.title = 'Web access needs approval — Ultron';
      }
      seen.current = new Set(items.map((item) => item.id));
      if (!items.length && document.title === 'Web access needs approval — Ultron') document.title = 'Ultron';
      setPending(items);
    };
    void poll();
    const id = window.setInterval(() => void poll(), 1000);
    return () => { active = false; window.clearInterval(id); };
  }, []);
  const current = pending[0];
  useEffect(() => {
    if (!current) return;
    const timer = window.setTimeout(() => setPending((items) => items.filter((item) => item.id !== current.id)), Math.max(0, current.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [current]);
  const decide = async (decision: 'allow' | 'always' | 'deny') => {
    if (!current || busy) return;
    setBusy(true);
    const result = await decideDomain(current.id, decision);
    setPending((items) => items.filter((item) => item.id !== current.id));
    setError(!result.ok && result.code !== 'EXPIRED' ? result.error : '');
    if (result.ok) window.dispatchEvent(new Event(CHANGED));
    setBusy(false);
  };
  if (!current && !error) return null;
  return <div className="web-domain-prompt" role="dialog" aria-label="Web domain approval" aria-live="polite">
    {current ? <>
      <strong>Allow web access?</strong>
      <p><b>{current.host}</b> — {current.kind}, {current.count} request{current.count === 1 ? '' : 's'}.</p>
      <p>Approval applies to this domain and its subdomains. Requests expire if unanswered.</p>
      <div className="web-domain-buttons">
        <button type="button" className="pri" disabled={busy} onClick={() => void decide('allow')}>Allow for session</button>
        <button type="button" disabled={busy} onClick={() => void decide('always')}>Always allow</button>
        <button type="button" disabled={busy} onClick={() => void decide('deny')}>Block</button>
      </div>
    </> : <><p>{error}</p><button type="button" onClick={() => setError('')}>Dismiss</button></>}
  </div>;
}

export function WebDomainSettings() {
  const [lists, setLists] = useState<DomainLists | null>(null);
  const [managed, setManaged] = useState<string[]>([]);
  const [host, setHost] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const refresh = useCallback(async () => {
    const [result, pages] = await Promise.all([
      getBridgePrivate<DomainLists>('/allowlist'),
      getBridgePrivate<{ pages: { host: string }[] }>('/managed'),
    ]);
    setManaged(pages.ok ? pages.pages.map((page) => page.host).filter(Boolean) : []);
    if (result.ok) { setLists(result); setError(''); }
    else { setLists(null); setError(result.error); }
  }, []);
  useEffect(() => {
    void refresh();
    const onChange = () => void refresh();
    window.addEventListener(CHANGED, onChange);
    const id = window.setInterval(onChange, 10000);
    return () => { window.removeEventListener(CHANGED, onChange); window.clearInterval(id); };
  }, [refresh]);
  const edit = async (value: string, op: 'add' | 'remove') => {
    setBusy(true);
    const result = await editDomain(value, op);
    if (!result.ok) setError(result.error);
    else { setHost(''); await refresh(); window.dispatchEvent(new Event(CHANGED)); }
    setBusy(false);
  };
  const submit = (event: FormEvent) => { event.preventDefault(); if (host.trim()) void edit(host, 'add'); };
  return <div className="card">
    <h3>Web browsing domains</h3>
    <p>Domains include their subdomains. Changes take effect immediately. Configured domains come from .env.local.</p>
    <p>Bridge-managed tabs: {managed.join(', ') || 'none reported'}. Tabs you open yourself are not necessarily managed.</p>
    {error && <p className="muted" role="status">{error}</p>}
    {lists && <>
      <p>Configured: {lists.base.join(', ') || 'none'}</p>
      <p>Session: {lists.session.join(', ') || 'none'}</p>
      <div className="chips">{lists.extra.map((item) => <span className="chip" key={item}>{item}<button type="button" disabled={busy} aria-label={`Remove ${item}`} onClick={() => void edit(item, 'remove')}>×</button></span>)}</div>
    </>}
    <form className="memadd" onSubmit={submit}>
      <input value={host} onChange={(event) => setHost(event.target.value)} placeholder="example.com" aria-label="Domain to allow" />
      <button type="submit" disabled={busy || !host.trim()}>Add</button>
    </form>
  </div>;
}
