import { useLayoutEffect, useRef } from 'react';
import { useUltron } from '../state/AppContext';
import { MarkdownReply } from './MarkdownReply';

export function ChatLog() {
  const { messages, approve, persona } = useUltron();
  const logRef = useRef<HTMLDivElement>(null);
  const follow = useRef(true);

  useLayoutEffect(() => {
    const el = logRef.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  return (
    <div id="log" ref={logRef} aria-live="polite" onScroll={(event) => { const el = event.currentTarget; follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}>
      {messages.map((m) => {
        if (m.tool) {
          const bad = m.tool.status === 'error' || m.tool.status === 'blocked';
          return (
            <div
              key={m.id}
              className={`m ai trace ${m.tool.status}${bad ? ' err' : ''}`}
            >
              <small>
                {persona.name} · {m.tool.label}
              </small>
              <span className="txt">{m.tool.summary}</span>
              {m.tool.shot ? (
                <img
                  className="shot"
                  src={m.tool.shot}
                  alt={`Screenshot from ${m.tool.label} on ${m.tool.kind}`}
                />
              ) : null}
            </div>
          );
        }
        return (
          <div
            key={m.id}
            className={`m ${m.role === 'user' ? 'me' : 'ai'}${m.streaming ? ' streaming' : ''}${
              m.error ? ' err' : ''
            }${m.approval ? ' act' : ''}`}
          >
            <small>{m.role === 'user' ? 'You' : persona.name}</small>
            {m.image ? (
              <img className="shot" src={m.image} alt="Screen snapshot attached to this message" />
            ) : null}
            {m.role === 'assistant' && !m.approval && !m.error
              ? <MarkdownReply source={m.content} streaming={!!m.streaming} />
              : <span className="txt">{m.content}</span>}
            {m.approval && m.approval.status === 'pending' ? (
              <div className="b">
                <button type="button" className="pri" onClick={() => approve(m.id, true)}>
                  {m.approval.web ? 'Approve task on this site' : 'Approve'}
                </button>
                <button type="button" onClick={() => approve(m.id, false)}>
                  Deny
                </button>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
