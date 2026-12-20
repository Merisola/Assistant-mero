import { createPortal } from 'react-dom';
import { useState } from 'react';
import { useUltron } from '../state/AppContext';
import { ChatLog } from './ChatLog';
import { Composer } from './Composer';
import { Stage } from './Stage';
import { PopoutPanel } from './PopoutPanel';

/** Renders the stage inline, or portals it into the pop-out window when open. */
function StageHost() {
  const { pip } = useUltron();
  // Independent from the main-page composer, but retained across pop-out close/reopen.
  const [draft, setDraft] = useState('');
  if (pip) return createPortal(<PopoutPanel draft={draft} setDraft={setDraft} />, pip.root);
  return <Stage />;
}

export function TalkPage() {
  const { page, persona, send } = useUltron();
  return (
    <section className={`page${page === 'talk' ? ' show' : ''}`} id="talk" aria-label="Talk">
      <StageHost />
      <div className="starts">
        {persona.starters.map((s) => (
          <button key={typeof s === 'string' ? s : s.label} type="button" onClick={() => send(typeof s === 'string' ? s : s.prompt)}>
            {typeof s === 'string' ? s : s.label}
          </button>
        ))}
      </div>
      <ChatLog />
      <Composer />
    </section>
  );
}
