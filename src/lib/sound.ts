let ctx: AudioContext | null = null;

/** Tiny WebAudio blip for state changes. No-op when disabled or unsupported. */
export function blip(freq: number, enabled: boolean): void {
  if (!freq || !enabled) return;
  try {
    ctx = ctx || new AudioContext();
    if (ctx.state === 'suspended') void ctx.resume();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = freq;
    gain.gain.value = 0.04;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.08);
  } catch {
    /* audio is optional */
  }
}
