import { useEffect, useRef } from 'react';
import type * as ThreeNS from 'three';
import { colorForStatus } from '../lib/color';
import { useUltron } from '../state/AppContext';
import type { OrbStatus } from '../types';

/** [amp, freq, speed] per orb state. */
const SHAPE: Record<OrbStatus, [number, number, number]> = {
  idle: [0.12, 1.6, 0.5],
  listening: [0.3, 3, 1.6],
  thinking: [0.2, 2.2, 3.5],
  speaking: [0.26, 2, 2.2],
};

const VERT = `
uniform float uT,uAmp,uFreq;
varying vec3 vN;
varying vec3 vP;
void main(){
  vec3 p=position;
  float d=sin(p.x*uFreq+uT)*sin(p.y*uFreq*1.1+uT*1.3)*sin(p.z*uFreq*.9+uT*.7);
  p+=normal*d*uAmp;
  vP=p;
  vN=normalize(normalMatrix*normal);
  gl_Position=projectionMatrix*modelViewMatrix*vec4(p,1.);
}`;

const FRAG = `
uniform float uT;
uniform vec3 uC1,uC2;
varying vec3 vN;
varying vec3 vP;
void main(){
  vec3 n=normalize(vN);
  float ndv=clamp(dot(n,vec3(0.,0.,1.)),0.,1.);
  float fres=pow(1.-ndv,1.7);
  float swirl=.5+.5*sin(vP.x*3.2+vP.y*2.6-vP.z*2.1+uT*.9);
  vec3 body=mix(uC2*1.5,uC1,.3+.55*swirl);
  body+=uC1*ndv*.55;
  vec3 col=mix(body,uC1*1.2+vec3(.1,.07,.03),fres*.85);
  col+=vec3(1.,.94,.82)*pow(ndv,6.)*.3;
  gl_FragColor=vec4(col,1.);
}`;

/**
 * Liquid 3D orb (Three.js, lazy-loaded so Lite/Still don't pay for it).
 * Only mounted when the visual level is "Full". Falls back to Lite if the
 * module or WebGL is unavailable.
 */
export function Orb3D() {
  const { settings, status, persona, updateSettings, toast, logEvent } = useUltron();
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const statusRef = useRef(status);
  statusRef.current = status;
  const personaRef = useRef(persona);
  personaRef.current = persona;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  useEffect(() => {
    if (settings.perf !== 'full') return;
    const canvas = canvasRef.current;
    if (!canvas) return;

    let cancelled = false;
    let cleanup: (() => void) | undefined;

    const fallbackLite = (msg: string, eventText: string) => {
      toast(msg);
      logEvent(eventText);
      updateSettings({ perf: 'lite' });
    };

    void (async () => {
      let THREE: typeof ThreeNS;
      try {
        THREE = await import('three');
      } catch {
        if (!cancelled) fallbackLite('3D visuals could not load. Switched to Lite.', '3D module failed, switched to Lite');
        return;
      }
      if (cancelled) return;

      let renderer: ThreeNS.WebGLRenderer;
      try {
        renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
      } catch {
        fallbackLite('WebGL is not available. Switched to Lite.', 'WebGL unavailable, switched to Lite');
        return;
      }

      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
      renderer.setSize(160, 160, false);

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 10);
      camera.position.z = 3.6;

      const uniforms = {
        uT: { value: 0 },
        uAmp: { value: 0.12 },
        uFreq: { value: 1.6 },
        uC1: { value: new THREE.Color(colorForStatus(settingsRef.current, statusRef.current)) },
        uC2: { value: new THREE.Color('#222222') },
      };

      const geometry = new THREE.IcosahedronGeometry(1, 3);
      const material = new THREE.ShaderMaterial({
        uniforms,
        vertexShader: VERT,
        fragmentShader: FRAG,
      });
      const mesh = new THREE.Mesh(geometry, material);
      scene.add(mesh);

      let raf = 0;
      let last = performance.now();
      let alive = true;
      const targetColor = new THREE.Color();

      const loop = (t: number) => {
        if (!alive) return;
        raf = requestAnimationFrame(loop);
        if (t - last < 1000 / settingsRef.current.fps - 2) return;
        const dt = Math.min((t - last) / 1000, 0.1);
        last = t;

        const s = SHAPE[statusRef.current];
        const isMero = personaRef.current.id === 'mero';
        const isTester = personaRef.current.id === 'tester';
        const ta = s[0] * (isMero ? 0.6 : 1);
        const tf = s[1] * (isMero ? 1.7 : 1);
        const sp = s[2] * (isMero ? 1.3 : isTester ? 0.85 : 1);
        uniforms.uAmp.value += (ta - uniforms.uAmp.value) * 0.08;
        uniforms.uFreq.value += (tf - uniforms.uFreq.value) * 0.08;
        uniforms.uT.value += dt * sp;

        targetColor.set(colorForStatus(settingsRef.current, statusRef.current));
        uniforms.uC1.value.lerp(targetColor, 0.1);
        uniforms.uC2.value.copy(uniforms.uC1.value).multiplyScalar(0.18);
        mesh.rotation.y += dt * 0.3;
        renderer.render(scene, camera);
      };
      raf = requestAnimationFrame(loop);

      cleanup = () => {
        alive = false;
        cancelAnimationFrame(raf);
        geometry.dispose();
        material.dispose();
        renderer.dispose();
      };
    })();

    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, [settings.perf, toast, logEvent, updateSettings]);

  return <canvas ref={canvasRef} className="gl" aria-hidden="true" />;
}
