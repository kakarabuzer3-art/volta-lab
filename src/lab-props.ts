import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

// Two optional bench items that live in the equipment tray: a bench digital multimeter and a resistive load box.
// This file only draws them. Their numbers come from the real engine Snapshot (passed in by main.ts); nothing is invented here.

export interface LabProps {
  readonly meter: THREE.Group;
  readonly loadBox: THREE.Group;
  /** Redraw the meter LCD. Pass null for "no reading" (unit removed): the display shows dashes. */
  readonly setReading: (r: { volts: number; amps: number; watts: number } | null) => void;
  readonly dispose: () => void;
}

const LCD_W = 512, LCD_H = 256;

function fmt(v: number, unit: string): string {
  const a = Math.abs(v);
  const s = a >= 100 ? v.toFixed(1) : a >= 10 ? v.toFixed(2) : v.toFixed(3);
  return `${s} ${unit}`;
}

export function buildLabProps(benchTopY: number): LabProps {
  const disposables: { dispose: () => void }[] = [];
  const std = (color: string, rough = 0.55, metal = 0.2): THREE.MeshStandardMaterial => { const m = new THREE.MeshStandardMaterial({ color, roughness: rough, metalness: metal }); disposables.push(m); return m; };
  const geo = <T extends THREE.BufferGeometry>(g: T): T => { disposables.push(g); return g; };

  // ---- Digital multimeter ----
  const meter = new THREE.Group();
  const body = new THREE.Mesh(geo(new RoundedBoxGeometry(1.5, 0.62, 0.95, 3, 0.06)), std('#2e3a44', 0.5, 0.25));
  body.position.y = 0.31; body.castShadow = true; body.receiveShadow = true;
  const canvas = document.createElement('canvas'); canvas.width = LCD_W; canvas.height = LCD_H;
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D;
  const tex = new THREE.CanvasTexture(canvas); tex.colorSpace = THREE.SRGBColorSpace; disposables.push(tex);
  const lcdMat = new THREE.MeshBasicMaterial({ map: tex, toneMapped: false }); disposables.push(lcdMat);
  const lcd = new THREE.Mesh(geo(new THREE.PlaneGeometry(1.2, 0.6)), lcdMat);
  lcd.position.set(0, 0.34, 0.482); lcd.rotation.x = -0.12;
  const bezel = new THREE.Mesh(geo(new THREE.BoxGeometry(1.28, 0.68, 0.02)), std('#11171c', 0.6, 0.1));
  bezel.position.set(0, 0.34, 0.472); bezel.rotation.x = -0.12;
  const knobMat = std('#c9d1d8', 0.35, 0.6);
  for (const x of [-0.45, 0, 0.45]) { const k = new THREE.Mesh(geo(new THREE.CylinderGeometry(0.07, 0.07, 0.05, 20)), knobMat); k.rotation.x = Math.PI / 2; k.position.set(x, 0.07, 0.48); meter.add(k); }
  const feet = geo(new THREE.CylinderGeometry(0.05, 0.05, 0.02, 12));
  for (const [x, z] of [[-0.6, -0.35], [0.6, -0.35], [-0.6, 0.35], [0.6, 0.35]]) { const f = new THREE.Mesh(feet, std('#0d1013', 0.9, 0)); f.position.set(x, 0.01, z); meter.add(f); }
  meter.add(body, bezel, lcd);
  meter.position.set(-3.2, benchTopY, -0.9);
  meter.rotation.y = 0.18;

  function draw(r: { volts: number; amps: number; watts: number } | null): void {
    ctx.fillStyle = '#0b1a12'; ctx.fillRect(0, 0, LCD_W, LCD_H);
    ctx.fillStyle = '#7dffb0'; ctx.font = 'bold 54px monospace'; ctx.textBaseline = 'middle';
    const rows = r ? [fmt(r.volts, 'V'), fmt(r.amps, 'A'), fmt(r.watts, 'W')] : ['--- V', '--- A', '--- W'];
    rows.forEach((t, i) => ctx.fillText(t, 24, 50 + i * 78));
    ctx.fillStyle = '#3f9a63'; ctx.font = '22px monospace'; ctx.fillText(r ? 'LIVE' : 'NO UNIT', 400, 28);
    tex.needsUpdate = true;
  }
  draw(null);

  // ---- Resistive load box ----
  const loadBox = new THREE.Group();
  const lb = new THREE.Mesh(geo(new RoundedBoxGeometry(1.3, 0.7, 1.0, 3, 0.05)), std('#5a2b22', 0.6, 0.3));
  lb.position.y = 0.35; lb.castShadow = true; lb.receiveShadow = true;
  const finGeo = geo(new THREE.BoxGeometry(1.2, 0.04, 0.9)), finMat = std('#2b2f33', 0.5, 0.6);
  for (let i = 0; i < 4; i++) { const fin = new THREE.Mesh(finGeo, finMat); fin.position.y = 0.72 + i * 0.07; fin.castShadow = true; loadBox.add(fin); }
  const lab = document.createElement('canvas'); lab.width = 256; lab.height = 96;
  const lc = lab.getContext('2d') as CanvasRenderingContext2D;
  lc.fillStyle = '#e9e3d2'; lc.fillRect(0, 0, 256, 96); lc.fillStyle = '#222'; lc.font = 'bold 34px sans-serif'; lc.textAlign = 'center'; lc.fillText('LOAD 100 Ω', 128, 42); lc.font = '20px sans-serif'; lc.fillText('resistive, illustrative', 128, 74);
  const lt = new THREE.CanvasTexture(lab); lt.colorSpace = THREE.SRGBColorSpace; disposables.push(lt);
  const plate = new THREE.Mesh(geo(new THREE.PlaneGeometry(0.9, 0.34)), new THREE.MeshBasicMaterial({ map: lt, toneMapped: false })); disposables.push(plate.material as THREE.Material);
  plate.position.set(0, 0.36, 0.502);
  loadBox.add(lb, plate);
  const feetL = geo(new THREE.CylinderGeometry(0.05, 0.05, 0.02, 12));
  for (const [x, z] of [[-0.55, -0.4], [0.55, -0.4], [-0.55, 0.4], [0.55, 0.4]]) { const f = new THREE.Mesh(feetL, std('#0d1013', 0.9, 0)); f.position.set(x, 0.01, z); loadBox.add(f); }
  loadBox.position.set(3.2, benchTopY, -0.9);
  loadBox.rotation.y = -0.15;

  meter.visible = false; loadBox.visible = false; // both start in the tray
  return { meter, loadBox, setReading: draw, dispose: () => { for (const d of disposables) d.dispose(); } };
}
