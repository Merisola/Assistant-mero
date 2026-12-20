import { STATUS_LABEL } from '../config/presets';
import { Orb } from '../orb/Orb';
import { useUltron } from '../state/AppContext';

/** Orb + state title + push-to-talk controls. Rendered inline or portaled into the pop-out. */
export function Stage() {
  const {
    status,
    interim,
    settings,
    startMic,
    togglePip,
    toggleFocus,
    stageRef,
    pip,
    messages,
    domainApprovals,
  } = useUltron();
  const label = STATUS_LABEL[status];
  const waiting = messages.some((m) => m.approval?.status === 'pending') || domainApprovals.some((d) => d.status === 'pending');
  const keyLabel = settings.ptt === 'Space' ? 'Space' : 'V';

  return (
    <div className={`stage ${status}${waiting ? ' waiting' : ''}`} id="stage" ref={stageRef}>
      <Orb />
      <h1>{waiting ? 'Waiting for you' : label.title}</h1>
      <p>{status === 'listening' && interim ? interim : label.sub}</p>
      <div className="hold">
        <span>
          Hold <kbd>{keyLabel}</kbd> to talk
        </span>
        <button
          type="button"
          onMouseDown={(e) => {
            e.preventDefault();
            startMic();
          }}
          onTouchStart={(e) => {
            e.preventDefault();
            startMic();
          }}
        >
          Hold to talk
        </button>
      </div>
      <div className="tools">
        <button type="button" onClick={togglePip}>
          {pip ? 'Close pop-out' : 'Pop out'}
        </button>
        <button type="button" onClick={toggleFocus}>
          Focus scene
        </button>
      </div>
    </div>
  );
}
