export interface SttCallbacks {
  /** Live combined transcript (final + interim) while listening. */
  onUpdate(text: string): void;
  /** Fired once when the session ends naturally or after stop(). Not fired after abort(). */
  onDone(text: string): void;
  onError(message: string): void;
}

export interface SttSession {
  /** Finish gracefully: deliver whatever was heard through onDone. */
  stop(): void;
  /** Cancel immediately: no onDone callback. */
  abort(): void;
}

export function speechRecognitionAvailable(): boolean {
  return typeof window !== 'undefined' && !!(window.SpeechRecognition || window.webkitSpeechRecognition);
}

/**
 * Starts a real microphone recognition session using the browser's Web Speech
 * API (Chrome/Edge desktop). Returns null if unsupported or start failed.
 */
export function startRecognition(cb: SttCallbacks): SttSession | null {
  if (typeof window === 'undefined') return null;
  const Ctor = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!Ctor) return null;

  let rec: SpeechRecognitionLike;
  try {
    rec = new Ctor();
  } catch {
    return null;
  }

  rec.lang = navigator.language || 'en-US';
  rec.continuous = true;
  rec.interimResults = true;
  rec.maxAlternatives = 1;

  let latestText = '';
  let stopped = false;
  let aborted = false;
  let ended = false;
  let finished = false;
  let hardStopTimer: number | undefined;
  let forceTimer: number | undefined;

  const finish = () => {
    if (finished) return;
    finished = true;
    window.clearTimeout(hardStopTimer);
    window.clearTimeout(forceTimer);
    if (aborted) return;
    cb.onDone(latestText);
  };

  const markEnded = () => {
    if (ended) return;
    ended = true;
    finish();
  };

  rec.onresult = (e) => {
    if (finished) return;
    let final = '';
    let interim = '';
    for (let i = 0; i < e.results.length; i++) {
      const r = e.results[i];
      const t = r[0]?.transcript ?? '';
      if (r.isFinal) final += t + ' ';
      else interim += t;
    }
    latestText = (final + interim).replace(/\s+/g, ' ').trim();
    if (!aborted) cb.onUpdate(latestText);
  };

  rec.onerror = (e) => {
    if (aborted) return;
    switch (e.error) {
      case 'not-allowed':
      case 'service-not-allowed':
        cb.onError('Microphone permission was denied. Allow mic access in your browser to talk.');
        break;
      case 'audio-capture':
        cb.onError('No microphone was found.');
        break;
      case 'network':
        cb.onError('Speech recognition needs a network connection.');
        break;
      case 'language-not-supported':
        cb.onError('Speech recognition does not support your language.');
        break;
      default:
        // no-speech / aborted etc. — not worth alarming the user about
        break;
    }
  };

  rec.onend = () => {
    markEnded();
  };

  try {
    rec.start();
  } catch {
    return null;
  }

  return {
    stop() {
      if (stopped || finished) return;
      stopped = true;
      try {
        rec.stop();
      } catch {
        /* ignore */
      }
      // Some engines don't end promptly after stop(); nudge them along.
      hardStopTimer = window.setTimeout(() => {
        if (ended) return;
        try {
          rec.abort();
        } catch {
          /* ignore */
        }
      }, 1200);
      forceTimer = window.setTimeout(() => {
        markEnded();
      }, 2600);
    },
    abort() {
      aborted = true;
      finished = true;
      window.clearTimeout(hardStopTimer);
      window.clearTimeout(forceTimer);
      try {
        rec.abort();
      } catch {
        /* ignore */
      }
    },
  };
}
