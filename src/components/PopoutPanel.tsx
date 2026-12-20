import type { FormEvent } from 'react';
import { useUltron } from '../state/AppContext';
import type { ChatItem } from '../types';
import { DomainCard } from './WebDomains';
import { Stage } from './Stage';

function createdAt(id: string): number {
  return parseInt(id.split('_')[1] || '0', 36) || 0;
}

function ApprovalCard({ item }: { item: ChatItem }) {
  const { approve } = useUltron();
  const web = item.approval?.web;
  // Never expose text in a target that appears to be a credential field.
  const sensitive = web && /password|passcode|secret|one.time.code|verification.code|\bpin\b/i.test(web.target);
  return <div className="approval-card">
    {web ? <>
      <strong className="approval-host">{web.host}</strong>
      <p>{web.op === 'click' ? 'Click' : web.op === 'type' ? 'Type into' : 'Submit form containing'} {web.target}</p>
      {web.op === 'type' && <p>Text: <span className="approval-text">{sensitive ? '•••• (hidden)' : web.text}</span></p>}
      <p><b>Approval allows further clicks, typing and form submissions on this site for this task.</b> Safety blocks still apply.</p>
    </> : <><strong>Open {item.approval?.app}?</strong><p>{item.content}</p></>}
    <div className="approval-safe"><button type="button" className="pri" onClick={() => approve(item.id, false)}>Deny</button></div>
    <div className="approval-permit"><button type="button" onClick={() => approve(item.id, true)}>
      {web ? 'Approve actions on this site for this task' : 'Approve opening app'}
    </button></div>
  </div>;
}

export function PopoutPanel({ draft, setDraft }: { draft: string; setDraft: (text: string) => void }) {
  const { messages, domainApprovals, isStreaming, stopAll, togglePip, decisionNotice, send } = useUltron();
  const pending = [
    ...messages.filter((item) => item.approval?.status === 'pending').map((item) => ({ kind: 'action' as const, item, time: createdAt(item.id) })),
    ...domainApprovals.filter((item) => item.status === 'pending' || item.status === 'deciding').map((item) => ({ kind: 'domain' as const, item, time: item.observedAt })),
  ].sort((a, b) => a.time - b.time);
  const current = pending[0];
  const actions = messages.filter((item) => item.tool || (item.actionStatus && item.actionStatus !== 'pending'));
  const running = actions.filter((item) => item.tool?.status === 'running' || item.actionStatus === 'running').reverse();
  const failed = [...actions].reverse().find((item) => item.tool?.status === 'error' || item.tool?.status === 'blocked' || item.actionStatus === 'error' || item.actionStatus === 'blocked');
  const recent = [...actions].reverse().filter((item) => !running.includes(item) && item.id !== failed?.id);
  const runningSlots = failed ? 2 : 3;
  const shown = [...running.slice(0, runningSlots), ...(failed ? [failed] : [])];
  shown.push(...recent.slice(0, 3 - shown.length));
  const paused = isStreaming || pending.length > 0;
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text || paused) return;
    setDraft('');
    send(text);
  };
  return <div className="popout-panel">
    <header className="popout-header">
      <Stage />
      <div className="popout-controls">
        {(isStreaming || pending.length > 0 || running.length > 0) && <button type="button" onClick={stopAll}>Stop everything</button>}
        <button type="button" onClick={togglePip}>Close pop-out</button>
      </div>
      {(isStreaming || pending.length > 0 || running.length > 0) && <p className="popout-stop-note">Stop denies pending approvals; actions already sent may still complete.</p>}
    </header>
    <main className="popout-content">
      {decisionNotice && <p role="status">{decisionNotice}</p>}
      {current && <section className="popout-approvals" aria-label="Pending approvals">
        <h2>Needs your approval <span>1 of {pending.length}</span></h2>
        {current.kind === 'domain' ? <DomainCard key={current.item.id} item={current.item} /> : <ApprovalCard key={current.item.id} item={current.item} />}
      </section>}
      <section className="popout-actions" aria-label="Actions" aria-live="polite">
        <h2>Actions</h2>
        {shown.length === 0 ? <p>No actions yet.</p> : shown.map((item) => {
          const state = item.tool?.status ?? item.actionStatus;
          return <div className="popout-action" key={item.id}>
            <strong>{state === 'ok' ? 'Done' : state?.replace(/^./, (c) => c.toUpperCase())}</strong>
            <p>{item.tool ? `${item.tool.label}: ${item.tool.summary}` : item.content}</p>
          </div>;
        })}
        {running.length > runningSlots && <p>{running.length - runningSlots} more running; see the main page.</p>}
      </section>
    </main>
    <footer className="popout-compose-area">
      <form className="comp popout-compose" onSubmit={submit}>
        <input value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="Type a message" aria-label="Message in pop-out" autoComplete="off" />
        <button type="submit" className="pri" disabled={!draft.trim() || paused}>Send</button>
      </form>
      <p className="popout-compose-note" aria-live="polite">{pending.length ? 'Approval needed — Send is paused, or press Stop.' : isStreaming ? 'Working… Send is paused, or press Stop.' : 'Pop-out and main-page drafts are separate.'}</p>
    </footer>
  </div>;
}
