import { PERSONAS, sampleReply } from '../config/personas';
import { useUltron } from '../state/AppContext';
import type { PersonaId } from '../types';

const ORDER: PersonaId[] = ['dani', 'mero', 'tester'];

export function PersonaPage() {
  const { page, settings, updateSettings, persona, setPersona } = useUltron();
  return (
    <section className={`page${page === 'persona' ? ' show' : ''}`} id="persona" aria-label="Persona">
      <div className="pwrap">
        <h2 style={{ fontSize: 24 }}>Who do you want beside you?</h2>
        <p className="muted">Switch any time. The orb, tab name and icon change with them.</p>
        <div className="pick">
          {ORDER.map((id) => {
            const p = PERSONAS[id];
            return (
              <button
                key={id}
                type="button"
                className={`opt${persona.id === id ? ' sel' : ''}`}
                onClick={() => setPersona(id)}
              >
                <b>{p.name}</b>
                <span>{p.description}</span>
              </button>
            );
          })}
        </div>
        <div className="card">
          <h3>How they talk</h3>
          <div className="sl">
            <span>Serious</span>
            <input
              type="range"
              value={settings.play}
              onChange={(e) => updateSettings({ play: Number(e.target.value) })}
              aria-label="Serious to playful"
            />
            <span>Playful</span>
          </div>
          <div className="sl">
            <span>Gentle</span>
            <input
              type="range"
              value={settings.blunt}
              onChange={(e) => updateSettings({ blunt: Number(e.target.value) })}
              aria-label="Gentle to blunt"
            />
            <span>Blunt</span>
          </div>
          <div className="sample">
            <small>{persona.name} · style preview</small>
            {sampleReply(persona.id, settings.play, settings.blunt)}
          </div>
        </div>
      </div>
    </section>
  );
}
