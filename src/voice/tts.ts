export interface SpeakOptions {
  pitch: number;
  rate: number;
  onStart?: () => void;
  onEnd?: () => void;
}

export function speechSynthesisAvailable(): boolean {
  return (
    typeof window !== 'undefined' &&
    'speechSynthesis' in window &&
    typeof SpeechSynthesisUtterance !== 'undefined'
  );
}

// Keep a reference so the utterance isn't garbage-collected mid-speech.
let current: SpeechSynthesisUtterance | null = null;

/** Speaks text with the browser's real speech synthesis. Returns false if unavailable/empty. */
export function speak(text: string, opts: SpeakOptions): boolean {
  if (!speechSynthesisAvailable()) return false;
  const synth = window.speechSynthesis;
  const clean = text
    .replace(/```[\s\S]*?```/g, ' code block ')
    .replace(/[*_`#>]/g, '')
    .trim();
  if (!clean) return false;

  try {
    synth.cancel();
    const u = new SpeechSynthesisUtterance(clean);
    current = u;
    u.lang = navigator.language || 'en-US';
    u.pitch = Math.min(2, Math.max(0, opts.pitch));
    u.rate = Math.min(2, Math.max(0.5, opts.rate));

    const voices = synth.getVoices();
    const lang = (u.lang || 'en').toLowerCase().slice(0, 2);
    const voice =
      voices.find((v) => v.lang.toLowerCase() === u.lang.toLowerCase()) ||
      voices.find((v) => v.lang.toLowerCase().startsWith(lang));
    if (voice) u.voice = voice;

    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (current === u) current = null;
      opts.onEnd?.();
    };
    u.onstart = () => opts.onStart?.();
    u.onend = finish;
    u.onerror = finish;
    synth.speak(u);
    return true;
  } catch {
    return false;
  }
}

/** Cancels any current or queued speech. */
export function stopSpeaking(): void {
  current = null;
  if (!speechSynthesisAvailable()) return;
  try {
    window.speechSynthesis.cancel();
  } catch {
    /* ignore */
  }
}
