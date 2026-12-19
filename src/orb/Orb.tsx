import { Orb3D } from './Orb3D';

/** Orb wrapper: CSS ring + 2D orb (Lite/Still) + Three.js canvas (Full). */
export function Orb() {
  return (
    <div className="orbwrap">
      <div className="ring" />
      <div className="orb" />
      <Orb3D />
    </div>
  );
}
