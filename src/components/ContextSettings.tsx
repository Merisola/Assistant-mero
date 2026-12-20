import { useEffect, useState } from 'react';
import { cachedContext, contextHealth, loadContext, saveContext, type ContextSource, type UserContext } from '../features/context';
import { hosted } from '../ai/serverProxy';

export function ContextSettings() {
  const [draft, setDraft] = useState(() => JSON.stringify(cachedContext(), null, 2));
  const [status, setStatus] = useState('Checking Context Bridge…');
  const [sources, setSources] = useState<ContextSource[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    void Promise.all([contextHealth(), loadContext()]).then(([health, context]) => {
      if (!active) return;
      setSources(health.sources);
      setDraft(JSON.stringify(context, null, 2));
      setStatus('Online. Rules loaded from the local file.');
    }).catch(() => { if (active) setStatus(hosted ? 'Local bridges only work from localhost.' : 'Bridge offline or unavailable. Showing cached rules; start the bridge to save.'); });
    return () => { active = false; };
  }, []);
  const save = async () => {
    setBusy(true);
    try {
      const parsed: UserContext = JSON.parse(draft);
      const saved = await saveContext(parsed);
      setDraft(JSON.stringify(saved, null, 2));
      setStatus('Saved to context/user-context.json.');
    } catch (error) { setStatus(`Not saved: ${error instanceof Error ? error.message : 'Invalid JSON'}`); }
    finally { setBusy(false); }
  };
  return <div className="card">
    <h3>Context &amp; rules</h3>
    <p className="muted">Rules are sent to your AI provider with each message. The bridge enforces source permissions; asking first blocks operations until approvals are supported. Changes must be saved while the bridge is online.</p>
    <p aria-live="polite">{status}</p>
    {sources.length > 0 && <ul>{sources.map((source) => <li key={source.id}>{source.label}: {source.configured ? 'configured' : 'not configured'}</li>)}</ul>}
    <label htmlFor="user-context">User context JSON</label>
    <textarea id="user-context" value={draft} onChange={(event) => setDraft(event.target.value)} rows={14} style={{ width: '100%', fontFamily: 'monospace' }} />
    <button type="button" onClick={() => void save()} disabled={busy}>Save context</button>
  </div>;
}
