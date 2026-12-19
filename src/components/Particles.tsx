import { useEffect, useRef } from 'react';
import { accentOf } from '../lib/color';
import { useUltron } from '../state/AppContext';

interface Particle {
  x: number;
  y: number;
  v: number;
  r: number;
}

/** Drifting particles background (Full visual level + Particles background only). */
export function Particles() {
  const { settings } = useUltron();
  const active = settings.bg === 'particles' && settings.perf === 'full';
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const fpsRef = useRef(settings.fps);
  fpsRef.current = settings.fps;
  const accentRef = useRef(accentOf(settings));
  accentRef.current = accentOf(settings);

  useEffect(() => {
    if (!active) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const pts: Particle[] = Array.from({ length: 50 }, () => ({
      x: Math.random(),
      y: Math.random(),
      v: Math.random() * 0.0004 + 0.0001,
      r: Math.random() * 2 + 1,
    }));

    let raf = 0;
    let last = 0;
    let alive = true;

    const loop = (t: number) => {
      if (!alive) return;
      raf = requestAnimationFrame(loop);
      if (t - last < 1000 / fpsRef.current - 2) return;
      const dt = Math.min((t - last) / 1000, 0.1);
      last = t;

      if (canvas.width !== canvas.clientWidth || canvas.height !== canvas.clientHeight) {
        canvas.width = canvas.clientWidth;
        canvas.height = canvas.clientHeight;
      }
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = accentRef.current;
      for (const p of pts) {
        p.y -= p.v * dt * 60;
        if (p.y < 0) {
          p.y = 1;
          p.x = Math.random();
        }
        ctx.globalAlpha = 0.5;
        ctx.beginPath();
        ctx.arc(p.x * canvas.width, p.y * canvas.height, p.r, 0, Math.PI * 2);
        ctx.fill();
      }
    };
    raf = requestAnimationFrame(loop);

    return () => {
      alive = false;
      cancelAnimationFrame(raf);
    };
  }, [active]);

  if (!active) return null;
  return <canvas ref={canvasRef} aria-hidden="true" />;
}
