import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { editDomain, getBridgePrivate, type DomainLists } from '../features/browse';
import { useUltron, type DomainApproval } from '../state/AppContext';

const CHANGED = 'ultron-web-domains-changed';

export function DomainCard({ item }: { item: DomainApproval }) {
  const { decideHost, dismissDomain } = useUltron();
  const [now, setNow] = useState(Date.now());
  const [confirmAlways, setConfirmAlways] = useState(false);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, []);
  const pending = item.status === 'pending' && item.expiresAt > now;
  return <div className="approval-card" aria-live="polite">
    <strong className="approval-host">{item.host}</strong>
    <p>Web access · {item.kind} · {item.count} request{item.count === 1 ? '' : 's'}</p>
    {pending ? <>
      <p>Includes this domain and its subdomains. Expires in {Math.ceil((item.expiresAt - now) / 1000)}s.</p>
      <div className="approval-safe"><button type="button" className="pri" onClick={() => void decideHost(item.id, 'deny')}>Block</button></div>
      <div className="approval-permit">
        <button type="button" onClick={() => void decideHost(item.id, 'allow')}>Allow for session</button>
        {confirmAlways ? <>
          <p>Allow this domain and its subdomains permanently?</p>
          <button type="button" onClick={() => void decideHost(item.id, 'always')}>Confirm always allow</button>
          <button type="button" onClick={() => setConfirmAlways(false)}>Cancel</button>
        </> : <button type="button" onClick={() => setConfirmAlways(true)}>Always allow…</button>}
      </div>
    </> : <>
      <p>{item.status === 'pending' ? 'Expired — no decision was made.' : item.detail || item.status}</p>
      {item.status !== 'deciding' && <button type="button" onClick={() => dismissDomain(item.id)}>Dismiss</button>}
    </>}
  </div>;
}

/** One shared polling owner; only the presentation moves to the pop-out. */
export function WebDomainPrompts() {
  const { domainApprovals, pip } = useUltron();
  if (pip) return null;
  const item = domainApprovals.find((entry) => entry.status === 'pending' || entry.status === 'deciding') ?? domainApprovals[0];
  if (!item) return null;
  const count = domainApprovals.filter((entry) => entry.status === 'pending').length;
  return <div className="web-domain-prompt" role="dialog" aria-label="Web domain approval">
    <strong>Web access {count > 0 ? `· ${count} pending` : ''}</strong>
    <DomainCard key={item.id} item={item} />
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
