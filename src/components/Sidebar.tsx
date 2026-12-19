import { useUltron } from '../state/AppContext';
import type { PageId } from '../types';

const NAV: { id: PageId; label: string }[] = [
  { id: 'talk', label: 'Talk' },
  { id: 'persona', label: 'Persona' },
  { id: 'act', label: 'Activity' },
  { id: 'set', label: 'Settings' },
];

export function Sidebar() {
  const { persona, page, setPage } = useUltron();
  return (
    <nav className="side" aria-label="Sections">
      <div className="who">
        <div className="av">{persona.glyph}</div>
        <div>
          <b>{persona.name}</b>
          <small>{persona.role}</small>
        </div>
      </div>
      {NAV.map((n) => (
        <button
          key={n.id}
          type="button"
          className={`nav${page === n.id ? ' sel' : ''}`}
          aria-current={page === n.id ? 'page' : undefined}
          onClick={() => setPage(n.id)}
        >
          {n.label}
        </button>
      ))}
    </nav>
  );
}
