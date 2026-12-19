import { useUltron } from '../state/AppContext';

export function ActivityPage() {
  const { page, events } = useUltron();
  return (
    <section className={`page${page === 'act' ? ' show' : ''}`} id="act" aria-label="Activity">
      <div className="pwrap">
        <h2 style={{ fontSize: 24 }}>Activity</h2>
        <p className="muted">Everything turned on, approved or denied.</p>
        <div id="evs">
          {events.map((e) => (
            <div className="ev" key={e.id}>
              {e.time} {e.text}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
