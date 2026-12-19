import { useUltron } from '../state/AppContext';

export function TopBar() {
  const { persona, listening, sharing, stopAll } = useUltron();
  return (
    <div className="top">
      <b style={{ fontSize: 18 }}>{persona.name}</b>
      <span className="grow" />
      <span className={`ind${listening ? ' on' : ''}`} title="Microphone">
        <i />
        {listening ? 'Mic on' : 'Mic off'}
      </span>
      <span className={`ind${sharing ? ' on' : ''}`} title="Screen">
        <i />
        {sharing ? 'Screen on' : 'Screen off'}
      </span>
      <button type="button" className="stop" onClick={stopAll}>
        Stop everything
      </button>
    </div>
  );
}
