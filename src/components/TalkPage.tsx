import { createPortal } from 'react-dom';
import { useUltron } from '../state/AppContext';
import { ChatLog } from './ChatLog';
import { Composer } from './Composer';
import { Stage } from './Stage';

/** Renders the stage inline, or portals it into the pop-out window when open. */
function StageHost() {
  const { pip } = useUltron();
  if (pip) return createPortal(<Stage />, pip.root);
  return <Stage />;
}

export function TalkPage() {
  const { page, persona, send } = useUltron();
  return (
    <section className={`page${page === 'talk' ? ' show' : ''}`} id="talk" aria-label="Talk">
      <StageHost />
      <div className="starts">
        {persona.starters.map((s) => (
          <button key={s} type="button" onClick={() => send(s)}>
            {s}
          </button>
        ))}
      </div>
      <ChatLog />
      <Composer />
    </section>
  );
}
