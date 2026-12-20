import { useEffect, useState, type FormEvent } from 'react';
import { useUltron } from '../state/AppContext';

export function Composer() {
  const { send, isStreaming } = useUltron();
  const [text, setText] = useState('');
  useEffect(() => {
    const prefill = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (typeof detail !== 'string') return;
      setText((current) => current ? `${current} ${detail}` : detail);
      document.getElementById('in')?.focus();
    };
    window.addEventListener('ultron-prefill', prefill);
    return () => window.removeEventListener('ultron-prefill', prefill);
  }, []);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const t = text.trim();
    if (!t || isStreaming) return;
    setText('');
    send(t);
  };

  return (
    <form className="comp" onSubmit={submit}>
      <input
        id="in"
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Or type here"
        aria-label="Message"
        autoComplete="off"
      />
      <button type="submit" className="pri" disabled={!text.trim() || isStreaming}>
        Send
      </button>
    </form>
  );
}
