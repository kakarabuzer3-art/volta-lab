import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';

import {
  ConnectionCoordinator, Engine, MAX_SETPOINT_V, outputStageDescription, displayPresentation, displayState, acInputSupplyLoad, capacitiveLoad, dcModuleLoad, dcMotorLoad, inductiveLoad, resistiveLoad, rlcLoad,
} from './sim/index.ts';
import type { Load, Snapshot } from './sim/index.ts';
import { initLoadLab } from './loadlab-ui.ts';
import { buildLabRoom } from './lab-room.ts';
import { initLabDock } from './lab-dock.ts';
import { buildLabProps } from './lab-props.ts';
import { History } from './history.ts';

// All electrical behaviour (battery, DC-DC / inverter conversion, loads, protection, energy ledger)
// is computed by ONE deterministic engine in ./sim/. This file only draws its Snapshot and routes input.
// (Legacy ./electrical.ts is kept as the earlier Thevenin reference model and is no longer used here.)
type SourceMode = 'AC' | 'DC';
const MAX_VOLTAGE = MAX_SETPOINT_V;
let engine = new Engine();
const CURRENT_LIMIT_A = engine.config.converter.outCurrentLimitA;
const TRIP_DELAY_S = engine.config.tripDelayS;
const SPARK_REF_VOLTAGE = 220; // spark size at this setting is the original look; higher voltage grows it
const SPARK_MAX = 192;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = $('sceneCanvas') as HTMLCanvasElement;
const sceneWrap = $('sceneWrap');

// -----------------------------------------------------------------------------
// Volta Lab Industrial Edition. The 3D model is an enclosed consumer/workshop-
// style power unit. Telemetry and sparks are intentionally labelled simulation.
// This is not a validated electrical, arc, or human-shock model; the spark is purely visual.
// -----------------------------------------------------------------------------
const scene = new THREE.Scene();
scene.background = new THREE.Color('#1c2b35'); // the lab room (buildLabRoom) fills the view; this only shows past its edges
scene.fog = new THREE.FogExp2('#1c2b35', 0.0035);

const BASE_FOV = 34;
const camera = new THREE.PerspectiveCamera(BASE_FOV, 1, 0.1, 100);
const defaultCamera = new THREE.Vector3(0.2, 0.45, 7.5);
const defaultTarget = new THREE.Vector3(0, -0.12, 0);
const detailCamera = new THREE.Vector3(-0.1, 0.22, 5.75);
const detailTarget = new THREE.Vector3(-0.1, -0.05, 0);
camera.position.copy(defaultCamera);
camera.lookAt(defaultTarget);
/** Rendering resolution: up to 2x on desktop; capped at 1.5x on touch-first devices, where fill rate (GPU and battery) is the limit. */
function renderPixelRatio() { return Math.min(window.devicePixelRatio || 1, window.matchMedia('(pointer: coarse)').matches ? 1.5 : 2); }
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: false, powerPreference: 'high-performance' });
renderer.setPixelRatio(renderPixelRatio());
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.08;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
const maxAnisotropy = renderer.capabilities.getMaxAnisotropy();

// Every canvas texture on the machine (screen, labels, floor grid) goes through
// here: mipmaps + max anisotropy keep small text crisp at oblique viewing angles.
function sharpen(texture: THREE.CanvasTexture) {
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.generateMipmaps = true;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.anisotropy = maxAnisotropy;
  return texture;
}

// prefers-reduced-motion is honoured in the scene too (CSS alone cannot stop WebGL animation): no camera inertia, no pulsing
// lights or tip rings, instant (not eased) switch/lever movement and a steady, non-flickering fault flash with no drifting particles.
const reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
let reduceMotion = reducedMotionQuery.matches;
canvas.dataset.reducedMotion = String(reduceMotion);

const controls = new OrbitControls(camera, canvas);
controls.enableDamping = !reduceMotion;
controls.dampingFactor = 0.065;
controls.target.copy(defaultTarget);
controls.minDistance = 5.2;
controls.maxDistance = 45; // full zoom-out: the whole (large) lab floor fits in view
controls.maxPolarAngle = Math.PI * 0.82;
controls.update();

// ---- Camera modes -------------------------------------------------------------------------------------------
// ONE source of truth (`cameraMode`) decides which OrbitControls permissions exist. `pointerLock` is a separate,
// temporary lock used while a cable tip / dial is being dragged. applyCameraControls() is the ONLY function that
// writes controls.enabled / enableRotate / enableZoom / enablePan, so ending a drag can never re-enable something
// the selected mode forbids.
type CameraMode = 'free' | 'locked' | 'zoom-only' | 'rotate-only';
const CAMERA_CYCLE: readonly CameraMode[] = ['free', 'locked', 'zoom-only', 'rotate-only'];
const CAMERA_LABEL: Record<CameraMode, string> = { free: 'VIEW FREE', locked: 'VIEW LOCKED', 'zoom-only': 'ZOOM ONLY', 'rotate-only': 'ROTATE ONLY' };
let cameraMode: CameraMode = 'free';
let pointerLock = false;
function applyCameraControls() {
  controls.enabled = !pointerLock;
  controls.enableRotate = cameraMode === 'free' || cameraMode === 'rotate-only';
  controls.enableZoom = cameraMode === 'free' || cameraMode === 'zoom-only';
  controls.enablePan = cameraMode === 'free';
  canvas.dataset.cameraMode = cameraMode;
}
/** Drop any damping/inertia that is still pending WITHOUT moving the camera (flags alone do not stop it). */
function stopCameraMomentum() {
  const p = camera.position.clone(), t = controls.target.clone();
  controls.enableDamping = false;
  controls.update(); // flushes the pending rotate/zoom/pan deltas to zero
  camera.position.copy(p); controls.target.copy(t);
  controls.enableDamping = !reduceMotion;
  controls.update(); // re-derives orientation from the restored position; deltas are zero, so nothing moves
}
function setCameraMode(mode: CameraMode) {
  cameraMode = mode;
  stopCameraMomentum();
  applyCameraControls();
}

scene.add(new THREE.HemisphereLight('#d6e0ed', '#111318', 1.75));
const keyLight = new THREE.DirectionalLight('#f2f6ff', 3.2);
keyLight.position.set(4.2, 5.5, 6);
keyLight.castShadow = true;
keyLight.shadow.mapSize.set(2048, 2048); // 4x the texels of the old 1024 map = crisper contact shadows
keyLight.shadow.camera.left = -4.6; keyLight.shadow.camera.right = 4.6;
keyLight.shadow.camera.top = 4.6; keyLight.shadow.camera.bottom = -4.6;
keyLight.shadow.camera.near = 1; keyLight.shadow.camera.far = 18;
keyLight.shadow.bias = -0.0004;
keyLight.shadow.normalBias = 0.02;
scene.add(keyLight);
scene.add(keyLight.target);
const KEY_OFFSET = new THREE.Vector3(4.2, 5.5, 6);
/** The shadow-casting light travels with the machine so its shadow stays sharp wherever it stands. */
/** The shadow-casting light (and its shadow box) covers every unit in the lab, so all of them are lit the same way. */
function updateKeyRig() {
  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
  for (const u of units) { const p = u.machine.position; minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z); }
  const cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2, h = Math.max(maxX - minX, maxZ - minZ) / 2 + 4.6;
  keyLight.position.set(cx + KEY_OFFSET.x, KEY_OFFSET.y, cz + KEY_OFFSET.z); keyLight.target.position.set(cx, 0, cz); keyLight.target.updateMatrixWorld();
  const c = keyLight.shadow.camera;
  if (c.right !== h) { c.left = -h; c.right = h; c.top = h; c.bottom = -h; c.far = 18 + h; c.updateProjectionMatrix(); }
}
/** The three accent lights that give the unit its look (cool rim, warm side, front fill) stand at the same place relative to EVERY unit. */
const UNIT_LIGHTS: Array<{ color: string; intensity: number; dist: number; off: [number, number, number] }> = [
  { color: '#4688bd', intensity: 13, dist: 8, off: [2.6, 1.7, -1.6] },
  { color: '#d78452', intensity: 10, dist: 6, off: [-2.9, 1.2, 1.2] },
  { color: '#9ab7cc', intensity: 22, dist: 9, off: [0, 1, 5.3] },
];
function placeUnitLights(lights: THREE.PointLight[], x: number, z: number) { lights.forEach((l, i) => l.position.set(x + UNIT_LIGHTS[i].off[0], UNIT_LIGHTS[i].off[1], z + UNIT_LIGHTS[i].off[2])); }
function followMachineWithLight() { placeUnitLights([rimLight, warmLight, frontFill], machine.position.x, machine.position.z); updateKeyRig(); }
let rimLight = new THREE.PointLight('#4688bd', 18, 8, 2);
rimLight.position.set(2.6, 1.7, -1.6);
scene.add(rimLight);
let warmLight = new THREE.PointLight('#d78452', 10, 6, 2);
warmLight.position.set(-2.9, 1.2, 1.2);
scene.add(warmLight);
let frontFill = new THREE.PointLight('#9ab7cc', 22, 9, 2);
frontFill.position.set(0, 1, 5.3);
scene.add(frontFill);

const mat = (color: string, metalness = 0.3, roughness = 0.45, emissive?: string, emissiveIntensity = 0.2) =>
  new THREE.MeshStandardMaterial({ color, metalness, roughness, ...(emissive ? { emissive, emissiveIntensity } : {}) });
const caseMat = mat('#171a1e', 0.68, 0.36);
const frontMat = mat('#0c0f12', 0.55, 0.32);
const insetMat = mat('#080b0e', 0.4, 0.34);
const darkSteel = mat('#222830', 0.82, 0.28);
const edgeSteel = mat('#606974', 0.9, 0.22);
const screwMat = mat('#9aa3ad', 0.92, 0.2);
const rubberMat = mat('#08090b', 0.05, 0.84);
const ventMat = mat('#030507', 0.25, 0.72);
const screenGlow = mat('#9bfde1', 0.15, 0.2, '#2ee6be', 0.7);
const redCableMat = mat('#ac202b', 0.1, 0.72, '#35060a', 0.08);
const blackCableMat = mat('#20242a', 0.13, 0.68);
const brassMat = mat('#c4a46d', 0.85, 0.24);
const copperTipMat = mat('#d9ad83', 0.8, 0.22, '#57371f', 0.12);

// Industrial ground slab. The machine's four rubber feet end at y = -1.18, so the slab's TOP face sits exactly there:
// the feet touch it (no gap, no sinking) and it receives the existing key-light shadow map for the foot contact shadows.
// It is wider and deeper than the machine + both cable lengths, perfectly flat, and only ~6 cm thick (not a podium).
const GROUND_TOP_Y = -1.18;
const GROUND_W = 11.4, GROUND_D = 7.6, GROUND_R = 0.55, GROUND_T = 0.06, GROUND_CZ = 0.45;
function roundedRectShape(w: number, d: number, r: number, inset = 0): THREE.Shape {
  const x = w / 2 - inset, y = d / 2 - inset, rr = Math.max(0.01, r - inset);
  const sh = new THREE.Shape();
  sh.moveTo(-x + rr, -y);
  sh.lineTo(x - rr, -y); sh.absarc(x - rr, -y + rr, rr, -Math.PI / 2, 0, false);
  sh.lineTo(x, y - rr); sh.absarc(x - rr, y - rr, rr, 0, Math.PI / 2, false);
  sh.lineTo(-x + rr, y); sh.absarc(-x + rr, y - rr, rr, Math.PI / 2, Math.PI, false);
  sh.lineTo(-x, -y + rr); sh.absarc(-x + rr, -y + rr, rr, Math.PI, Math.PI * 1.5, false);
  return sh;
}
const groundGeometry = new THREE.ExtrudeGeometry(roundedRectShape(GROUND_W, GROUND_D, GROUND_R), { depth: GROUND_T, bevelEnabled: true, bevelThickness: 0.012, bevelSize: 0.012, bevelSegments: 2, curveSegments: 20 });
const ground = new THREE.Mesh(groundGeometry, mat('#46535e', 0.12, 0.7));
// Extrusion runs along +z of the shape plane; rotate so the shape lies flat (x/z) and the extrusion points up.
ground.rotation.x = -Math.PI / 2;
ground.position.set(0, GROUND_TOP_Y - GROUND_T - 0.012, GROUND_CZ);
ground.receiveShadow = true;
scene.add(ground);
// Restrained perimeter detail: a thin edge highlight and a dim inset safety line, both lying flat on the top face.
function groundOutline(inset: number, color: string, opacity: number): THREE.LineLoop {
  const pts = roundedRectShape(GROUND_W, GROUND_D, GROUND_R, inset).getPoints(24).map((v) => new THREE.Vector3(v.x, GROUND_TOP_Y + 0.002, -v.y + GROUND_CZ));
  return new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(pts), new THREE.LineBasicMaterial({ color, transparent: true, opacity }));
}
scene.add(groundOutline(0.02, '#566677', 0.7), groundOutline(0.3, '#6b5a2c', 0.4));
// The laboratory room: floor, walls, window, shelves, safety board, lamps and the bench cabinet under the slab (the slab is the bench top).
scene.add(buildLabRoom({ benchTopY: GROUND_TOP_Y, benchWidth: GROUND_W, benchDepth: GROUND_D, benchCenterZ: GROUND_CZ, maxAnisotropy, clear: true }));

let machine = new THREE.Group();
scene.add(machine);

function addBox(parent: THREE.Object3D, size: [number, number, number], position: [number, number, number], material: THREE.Material, bevel = false) {
  const geometry = bevel
    ? new RoundedBoxGeometry(size[0], size[1], size[2], 4, Math.min(size[0], size[1], size[2]) * 0.12)
    : new THREE.BoxGeometry(size[0], size[1], size[2]);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.set(...position);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  parent.add(mesh);
  return mesh;
}
function addFrontBolt(x: number, y: number) {
  const head = new THREE.Mesh(new THREE.CylinderGeometry(0.034, 0.034, 0.025, 18), screwMat);
  head.rotation.x = Math.PI / 2;
  head.position.set(x, y, 0.767);
  head.castShadow = true;
  machine.add(head);
  const slot = new THREE.Mesh(new THREE.BoxGeometry(0.029, 0.006, 0.004), ventMat);
  slot.position.set(x, y, 0.782);
  machine.add(slot);
}

// Rugged rectangular industrial casing: deliberately closed, no exposed rotor.
addBox(machine, [3.62, 0.18, 1.58], [0, -0.93, 0], darkSteel, true); // base rail
addBox(machine, [3.33, 0.16, 1.42], [0, -1.035, 0], caseMat, true); // lower chassis
const shell = addBox(machine, [3.36, 1.78, 1.38], [0, -0.055, 0], caseMat, true);
shell.castShadow = true;
addBox(machine, [3.18, 1.57, 0.07], [0, -0.055, 0.708], frontMat, true); // recessed front fascia
addBox(machine, [3.08, 0.035, 0.035], [0, 0.747, 0.754], edgeSteel, true); // upper fascia edge
addBox(machine, [3.08, 0.028, 0.035], [0, -0.855, 0.754], darkSteel, true); // lower fascia edge

// Side cover seams and rows of ventilation louvers on the visible right side.
for (const side of [-1, 1]) {
  addBox(machine, [0.035, 1.38, 0.055], [side * 1.675, -0.055, 0.08], darkSteel, true);
  for (let i = 0; i < 8; i++) {
    const y = 0.46 - i * 0.145;
    const louver = new THREE.Mesh(new THREE.BoxGeometry(0.045, 0.043, 0.68), edgeSteel);
    louver.position.set(side * 1.696, y, -0.02);
    louver.castShadow = true;
    machine.add(louver);
    const shadowSlot = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.02, 0.62), ventMat);
    shadowSlot.position.set(side * 1.699, y - 0.025, -0.02);
    machine.add(shadowSlot);
  }
}

// Top carry handles and mounting brackets.
for (const x of [-0.55, 0.55]) {
  addBox(machine, [0.26, 0.1, 0.25], [x, 0.87, -0.1], darkSteel, true);
  const post = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 0.18, 18), edgeSteel);
  post.position.set(x, 0.995, -0.1);
  post.castShadow = true;
  machine.add(post);
}
const handle = new THREE.Mesh(new THREE.TorusGeometry(0.55, 0.045, 10, 40, Math.PI), edgeSteel);
handle.position.set(0, 1.055, -0.1);
handle.castShadow = true;
machine.add(handle);

// Four rubber mounting feet and restrained metallic hardware.
for (const x of [-1.42, 1.42]) {
  for (const z of [-0.53, 0.53]) {
    const foot = new THREE.Mesh(new THREE.CylinderGeometry(0.105, 0.12, 0.16, 20), rubberMat);
    foot.position.set(x, -1.10, z);
    foot.castShadow = true;
    machine.add(foot);
    const footWasher = new THREE.Mesh(new THREE.CylinderGeometry(0.09, 0.09, 0.025, 20), edgeSteel);
    footWasher.position.set(x, -1.02, z);
    machine.add(footWasher);
  }
}
for (const x of [-1.49, 1.49]) for (const y of [-0.76, 0.65]) addFrontBolt(x, y);

// Printed product label rendered as a canvas texture.
// Drawn at 3x the old resolution (1800x240 instead of 600x80) with larger type,
// then mip-mapped + anisotropic, so the printed text stays sharp.
const MONO = "'DM Mono', ui-monospace, Menlo, Consolas, monospace";
function makeLabelTexture(title: string, subtitle: string, aspect = 7.5) {
  // Canvas aspect must equal the plane aspect, otherwise the text is squashed (blurry/distorted).
  const c = document.createElement('canvas'); c.width = Math.round(240 * aspect); c.height = 240;
  const ctx = c.getContext('2d')!;
  ctx.clearRect(0, 0, c.width, c.height);
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#c3cdd5'; ctx.font = '600 84px Arial, Helvetica, sans-serif'; ctx.fillText(title, 18, 102);
  ctx.fillStyle = '#74838f'; ctx.font = `500 54px ${MONO}`; ctx.fillText(subtitle, 22, 188);
  return sharpen(new THREE.CanvasTexture(c));
}
const brandLabel = new THREE.Mesh(
  new THREE.PlaneGeometry(1.5, 0.2),
  new THREE.MeshBasicMaterial({ map: makeLabelTexture('VOLTA LAB  /  V-415', 'INDUSTRIAL POWER UNIT'), transparent: true, toneMapped: false }),
);
brandLabel.position.set(-0.64, 0.655, 0.755);
machine.add(brandLabel);

// Inset digital display mounted on the casing. Drawn on a 720x190 logical grid but
// rasterised at 2x (1440x380) and sampled with mipmaps + anisotropy so the digits
// stay sharp. The bezel and glass are larger than before so values are readable
// at the default camera distance.
const DISPLAY_W = 720, DISPLAY_H = 190, DISPLAY_SCALE = 2;
let displayCanvas = document.createElement('canvas');
displayCanvas.width = DISPLAY_W * DISPLAY_SCALE; displayCanvas.height = DISPLAY_H * DISPLAY_SCALE;
let displayContext = displayCanvas.getContext('2d')!;
let displayTexture = sharpen(new THREE.CanvasTexture(displayCanvas));
const displayFrame = addBox(machine, [1.98, 0.58, 0.11], [-0.5, 0.27, 0.761], darkSteel, true);
const displayInner = addBox(machine, [1.9, 0.51, 0.035], [-0.5, 0.27, 0.827], insetMat, true);
const DISPLAY_PLANE_W = 1.84;
const displayPlane = new THREE.Mesh(
  new THREE.PlaneGeometry(DISPLAY_PLANE_W, DISPLAY_PLANE_W * DISPLAY_H / DISPLAY_W),
  new THREE.MeshBasicMaterial({ map: displayTexture, toneMapped: false }),
);
displayPlane.position.set(-0.5, 0.27, 0.849);
machine.add(displayPlane);

// Very faint diagonal glass sheen above the screen (kept subtle so it never reduces contrast).
const sheenCanvas = document.createElement('canvas'); sheenCanvas.width = 256; sheenCanvas.height = 64;
{
  const sctx = sheenCanvas.getContext('2d')!;
  const g = sctx.createLinearGradient(0, 0, 256, 64);
  g.addColorStop(0, 'rgba(255,255,255,0.10)'); g.addColorStop(0.38, 'rgba(255,255,255,0.02)');
  g.addColorStop(0.4, 'rgba(255,255,255,0)'); g.addColorStop(1, 'rgba(255,255,255,0)');
  sctx.fillStyle = g; sctx.fillRect(0, 0, 256, 64);
}
const displaySheen = new THREE.Mesh(
  new THREE.PlaneGeometry(DISPLAY_PLANE_W, DISPLAY_PLANE_W * DISPLAY_H / DISPLAY_W),
  new THREE.MeshBasicMaterial({ map: sharpen(new THREE.CanvasTexture(sheenCanvas)), transparent: true, depthWrite: false, toneMapped: false }),
);
displaySheen.position.set(-0.5, 0.27, 0.8505);
machine.add(displaySheen);

let lastDisplayKey = '';
// Fonts load asynchronously: repaint once they are ready so the screen never keeps fallback glyphs.
document.fonts?.ready.then(() => { lastDisplayKey = ''; for (const u of units) u.lastDisplayKey = ''; });
function paintMachineDisplay(snap: Snapshot) {
  const o = snap.output;
  const pres = displayPresentation(snap); // single source of truth for lit / tone / chip (see ./sim/status.ts)
  const mode = pres.mode;
  const state = pres.state;
  const ac = o.kind === 'ac';
  const lit = pres.lit;
  const status = pres.chip;
  canvas.dataset.displayLit = String(lit); canvas.dataset.displayState = state; // diagnostic attributes for the browser check (the LCD is a canvas texture)
  const freqText = ac ? o.freqHz.toFixed(1) : 'DC';
  const peakText = o.vPeakV === null ? 'n/a' : o.vPeakV.toFixed(1);
  const socText = `${(snap.battery.socFrac * 100).toFixed(0)}%`;
  // Only re-upload the texture when something visible actually changed.
  const key = [mode, state, lit, status, pres.faultLines?.join('/') ?? '', o.voltage.toFixed(1), o.currentA.toFixed(2), Math.round(o.pRealW), o.targetV.toFixed(0), peakText, freqText, o.currentLimited, socText].join('|');
  if (key === lastDisplayKey) return;
  lastDisplayKey = key;

  const ctx = displayContext;
  const W = DISPLAY_W, H = DISPLAY_H;
  // Lit whenever Main Power is ON (including every fault); only Main Power OFF gives the dim, unlit palette.
  const accent = state === 'protected' ? '#ff7a7a' : state === 'empty' ? '#ffb347' : state === 'short' ? '#ffa56b' : lit ? '#4be1ac' : '#5b7068';
  const bright = lit ? '#c4ffec' : '#4d6a5f';
  const soft = lit ? '#8fe6c6' : '#4d6a5f';
  const label = '#68a592';

  ctx.setTransform(DISPLAY_SCALE, 0, 0, DISPLAY_SCALE, 0, 0);
  ctx.clearRect(0, 0, W, H);
  ctx.textAlign = 'left';

  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, '#07130f'); bg.addColorStop(1, '#0a211a');
  ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);

  // Header bar: source mode + status chip.
  ctx.fillStyle = 'rgba(255,255,255,0.04)'; ctx.fillRect(0, 0, W, 42);
  ctx.textBaseline = 'middle';
  ctx.fillStyle = label; ctx.font = `500 18px ${MONO}`; ctx.fillText(`${mode} OUTPUT  ·  V-415  ·  SIM`, 24, 22);
  ctx.textAlign = 'right'; ctx.fillText(`BAT ${socText}`, 556, 22); ctx.textAlign = 'left';
  ctx.beginPath(); ctx.roundRect(574, 9, 122, 25, 12.5);
  ctx.fillStyle = state === 'off' ? 'rgba(255,255,255,0.05)' : `${accent}26`; ctx.fill();
  ctx.strokeStyle = accent; ctx.lineWidth = 1.5; ctx.stroke();
  ctx.fillStyle = accent; ctx.beginPath(); ctx.arc(592, 21.5, 4.5, 0, Math.PI * 2); ctx.fill();
  ctx.font = `500 16px ${MONO}`; ctx.textAlign = 'center'; ctx.fillText(status, 647, 22); ctx.textAlign = 'left';

  // Main voltage read-out: RMS for AC, steady value for DC.
  ctx.textBaseline = 'alphabetic';
  const vText = o.voltage.toFixed(1);
  ctx.fillStyle = bright; ctx.font = `500 78px ${MONO}`; ctx.fillText(vText, 24, 114);
  const vw = ctx.measureText(vText).width;
  ctx.fillStyle = soft; ctx.font = `500 32px ${MONO}`; ctx.fillText('V', 24 + vw + 8, 114);
  ctx.fillStyle = label; ctx.font = `500 16px ${MONO}`; ctx.fillText(ac ? 'RMS' : 'DC', 24 + vw + 8 + 24, 114);

  // Set-point bar (open-circuit voltage) with ticks, plus peak value (AC) or polarity (DC).
  const bx = 430, bw = 266;
  if (pres.faultLines) {
    // Fault: the screen stays lit and says what happened (never a blank screen while Main Power is ON).
    ctx.fillStyle = `${accent}22`; ctx.beginPath(); ctx.roundRect(bx - 8, 54, bw + 16, 70, 8); ctx.fill();
    ctx.strokeStyle = accent; ctx.lineWidth = 1.5; ctx.stroke();
    ctx.fillStyle = accent; ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    ctx.font = `600 20px ${MONO}`; ctx.fillText('! ' + pres.faultLines[0], bx + 6, 86);
    ctx.fillStyle = bright; ctx.font = `500 15px ${MONO}`; ctx.fillText(pres.faultLines[1], bx + 6, 110);
  } else {
  ctx.fillStyle = label; ctx.font = `500 14px ${MONO}`; ctx.fillText('SET', bx, 72);
  ctx.textAlign = 'right'; ctx.fillText(ac ? `PEAK ${peakText} V` : 'A: +   B: −', bx + bw, 72); ctx.textAlign = 'left';
  ctx.fillStyle = 'rgba(255,255,255,0.09)'; ctx.beginPath(); ctx.roundRect(bx, 84, bw, 10, 5); ctx.fill();
  const frac = Math.max(0, Math.min(1, o.targetV / MAX_VOLTAGE));
  if (frac > 0.005) {
    const fill = ctx.createLinearGradient(bx, 0, bx + bw, 0);
    fill.addColorStop(0, '#2fa77f'); fill.addColorStop(1, accent);
    ctx.fillStyle = fill; ctx.beginPath(); ctx.roundRect(bx, 84, Math.max(10, bw * frac), 10, 5); ctx.fill();
  }
  ctx.fillStyle = 'rgba(160,220,196,0.35)';
  for (let i = 0; i <= 4; i++) ctx.fillRect(bx + (bw * i) / 4 - 0.5, 100, 1, 6);
  ctx.fillStyle = '#5a8574'; ctx.font = `500 13px ${MONO}`;
  ctx.textAlign = 'left'; ctx.fillText('0', bx, 122);
  ctx.textAlign = 'center'; ctx.fillText(String(Math.round(MAX_VOLTAGE / 2)), bx + bw / 2, 122);
  ctx.textAlign = 'right'; ctx.fillText(String(MAX_VOLTAGE), bx + bw, 122); ctx.textAlign = 'left';
  }

  // Secondary read-outs. DC has no frequency, so it shows "DC" instead of a number.
  ctx.fillStyle = 'rgba(120,200,170,0.16)'; ctx.fillRect(24, 130, W - 48, 1);
  const cells: Array<[string, string, string]> = [
    [o.currentLimited ? 'CURRENT · LIMIT' : 'CURRENT', o.currentA.toFixed(2), 'A'],
    ['FREQUENCY', freqText, ac ? 'Hz' : ''],
    ['POWER', Math.round(o.pRealW).toLocaleString('en-US'), 'W'],
  ];
  cells.forEach(([name, value, unit], i) => {
    const x = 24 + i * 232;
    ctx.fillStyle = label; ctx.font = `500 14px ${MONO}`; ctx.fillText(name, x, 150);
    ctx.fillStyle = soft; ctx.font = `500 28px ${MONO}`; ctx.fillText(value, x, 178);
    const w = ctx.measureText(value).width;
    ctx.fillStyle = label; ctx.font = `500 16px ${MONO}`; ctx.fillText(unit, x + w + 6, 178);
  });

  ctx.strokeStyle = 'rgba(75,225,172,0.28)'; ctx.lineWidth = 2; ctx.strokeRect(1, 1, W - 2, H - 2);
  displayTexture.needsUpdate = true;
}

// Physical rocker switch on the front fascia.
let powerButtonGroup = new THREE.Group();
powerButtonGroup.position.set(0.81, 0.36, 0.82);
powerButtonGroup.userData.control = 'power';
machine.add(powerButtonGroup);
const rockerBezel = new THREE.Mesh(new RoundedBoxGeometry(0.45, 0.27, 0.10, 4, 0.035), insetMat);
rockerBezel.castShadow = true;
powerButtonGroup.add(rockerBezel);
let rockerMat = mat('#242a2e', 0.6, 0.27);
let rocker = new THREE.Mesh(new RoundedBoxGeometry(0.32, 0.17, 0.075, 4, 0.025), rockerMat);
rocker.position.z = 0.055;
rocker.castShadow = true;
powerButtonGroup.add(rocker);
// Printed "I" (on) and "O" (off) symbols on the rocker face. They tilt with the rocker.
function makeSymbolTexture(kind: 'I' | 'O') {
  const c = document.createElement('canvas'); c.width = 128; c.height = 128;
  const ctx = c.getContext('2d')!;
  ctx.strokeStyle = '#fff'; ctx.fillStyle = '#fff'; ctx.lineCap = 'round';
  if (kind === 'I') { ctx.lineWidth = 16; ctx.beginPath(); ctx.moveTo(64, 22); ctx.lineTo(64, 106); ctx.stroke(); }
  else { ctx.lineWidth = 14; ctx.beginPath(); ctx.arc(64, 64, 34, 0, Math.PI * 2); ctx.stroke(); }
  return sharpen(new THREE.CanvasTexture(c));
}
let symbolOnMat = new THREE.MeshBasicMaterial({ map: makeSymbolTexture('I'), transparent: true, toneMapped: false, depthWrite: false });
let symbolOffMat = new THREE.MeshBasicMaterial({ map: makeSymbolTexture('O'), transparent: true, toneMapped: false, depthWrite: false });
const symbolOn = new THREE.Mesh(new THREE.PlaneGeometry(0.075, 0.075), symbolOnMat);
symbolOn.position.set(0, 0.042, 0.0385);
const symbolOff = new THREE.Mesh(new THREE.PlaneGeometry(0.075, 0.075), symbolOffMat);
symbolOff.position.set(0, -0.042, 0.0385);
rocker.add(symbolOn, symbolOff);
let rockerTarget = 0.2;
let physicalPowerLedMat = mat('#762e32', 0.1, 0.2, '#ff2638', 0.65);
const physicalPowerLed = new THREE.Mesh(new THREE.SphereGeometry(0.042, 18, 18), physicalPowerLedMat);
physicalPowerLed.position.set(1.12, 0.36, 0.83);
machine.add(physicalPowerLed);
const powerLabel = new THREE.Mesh(new THREE.PlaneGeometry(0.46, 0.1), new THREE.MeshBasicMaterial({ map: makeLabelTexture('POWER', 'I = ON  O = OFF', 4.6), transparent: true, toneMapped: false }));
powerLabel.position.set(0.81, 0.18, 0.795);
machine.add(powerLabel);

// Physical output-level dial. Drag it horizontally or use the onscreen slider.
let dialGroup = new THREE.Group();
dialGroup.position.set(0.81, -0.18, 0.815);
dialGroup.userData.control = 'dial';
machine.add(dialGroup);
const dialRim = new THREE.Mesh(new THREE.TorusGeometry(0.205, 0.032, 10, 40), edgeSteel);
dialRim.position.z = 0.03;
dialGroup.add(dialRim);
const dialFace = new THREE.Mesh(new THREE.CylinderGeometry(0.185, 0.185, 0.075, 40), mat('#13181c', 0.75, 0.3));
dialFace.rotation.x = Math.PI / 2;
dialFace.position.z = 0.005;
dialFace.castShadow = true;
dialGroup.add(dialFace);
const dialCenter = new THREE.Mesh(new THREE.CylinderGeometry(0.105, 0.105, 0.075, 32), darkSteel);
dialCenter.rotation.x = Math.PI / 2;
dialCenter.position.z = 0.054;
dialGroup.add(dialCenter);
let dialNeedle = new THREE.Group();
const dialNeedleBar = new THREE.Mesh(new THREE.BoxGeometry(0.022, 0.105, 0.018), screenGlow);
dialNeedleBar.position.set(0, 0.055, 0.103);
dialNeedleBar.castShadow = true;
dialNeedle.add(dialNeedleBar);
dialGroup.add(dialNeedle);
const dialTickMaterial = mat('#a1abb4', 0.45, 0.4);
for (let i = 0; i < 11; i++) {
  const angle = THREE.MathUtils.degToRad(-140 + i * 28);
  const tick = new THREE.Mesh(new THREE.BoxGeometry(0.012, 0.035, 0.012), dialTickMaterial);
  tick.position.set(Math.sin(angle) * 0.162, Math.cos(angle) * 0.162, 0.063);
  tick.rotation.z = -angle;
  dialGroup.add(tick);
}
const dialLabel = new THREE.Mesh(new THREE.PlaneGeometry(0.52, 0.1), new THREE.MeshBasicMaterial({ map: makeLabelTexture('OUTPUT LEVEL', `0 - ${MAX_VOLTAGE} V`, 5.2), transparent: true, toneMapped: false }));
dialLabel.position.set(0.81, -0.47, 0.795);
machine.add(dialLabel);

// Physical AC / DC mode selector: two-position industrial rotary lever. Left = AC, right = DC.
function makeWhiteTextTexture(text: string, aspect: number) {
  const c = document.createElement('canvas'); c.width = Math.round(160 * aspect); c.height = 160;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#fff'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.font = '700 104px Arial, Helvetica, sans-serif'; ctx.fillText(text, c.width / 2, c.height / 2 + 6);
  return sharpen(new THREE.CanvasTexture(c));
}
let modeGroup = new THREE.Group();
modeGroup.position.set(-0.5, -0.30, 0.80);
modeGroup.userData.control = 'mode';
machine.add(modeGroup);
const modeBezel = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.18, 0.06, 40), insetMat);
modeBezel.rotation.x = Math.PI / 2; modeBezel.castShadow = true;
modeGroup.add(modeBezel);
const modeRing = new THREE.Mesh(new THREE.TorusGeometry(0.165, 0.014, 10, 48), edgeSteel);
modeRing.position.z = 0.03;
modeGroup.add(modeRing);
const modeBody = new THREE.Mesh(new THREE.CylinderGeometry(0.105, 0.115, 0.07, 32), mat('#13181c', 0.75, 0.3));
modeBody.rotation.x = Math.PI / 2; modeBody.position.z = 0.05; modeBody.castShadow = true;
modeGroup.add(modeBody);
let modeLever = new THREE.Group();
modeLever.position.z = 0.085;
const modeLeverBar = new THREE.Mesh(new RoundedBoxGeometry(0.05, 0.17, 0.045, 3, 0.012), edgeSteel);
modeLeverBar.position.y = 0.045; modeLeverBar.castShadow = true;
const modeLeverTip = new THREE.Mesh(new THREE.BoxGeometry(0.018, 0.05, 0.008), screenGlow);
modeLeverTip.position.set(0, 0.1, 0.026);
modeLever.add(modeLeverBar, modeLeverTip);
modeGroup.add(modeLever);
const MODE_LEVER_ANGLE = 0.62; // rad; +z rotation tilts the lever left (AC), -z right (DC)
let modeLeverTarget = MODE_LEVER_ANGLE;
let modeAcMat = new THREE.MeshBasicMaterial({ map: makeWhiteTextTexture('AC', 1.5), transparent: true, toneMapped: false, depthWrite: false });
let modeDcMat = new THREE.MeshBasicMaterial({ map: makeWhiteTextTexture('DC', 1.5), transparent: true, toneMapped: false, depthWrite: false });
const modeTitleMat = new THREE.MeshBasicMaterial({ map: makeWhiteTextTexture('AC / DC', 3.6), transparent: true, toneMapped: false, depthWrite: false, color: '#a9b6c0' });
const modeAcLabel = new THREE.Mesh(new THREE.PlaneGeometry(0.15, 0.1), modeAcMat);
const modeDcLabel = new THREE.Mesh(new THREE.PlaneGeometry(0.15, 0.1), modeDcMat);
modeAcLabel.position.set(-0.81, -0.235, 0.795);
modeDcLabel.position.set(-0.19, -0.235, 0.795);
const modeTitle = new THREE.Mesh(new THREE.PlaneGeometry(0.36, 0.1), modeTitleMat);
modeTitle.position.set(-0.5, -0.095, 0.795);
machine.add(modeAcLabel, modeDcLabel, modeTitle);

// Two front-mounted insulated output posts.
const terminalPositions = [new THREE.Vector3(-0.65, -0.635, 0.77), new THREE.Vector3(0.65, -0.635, 0.77)];
for (let i = 0; i < 2; i++) {
  const terminalGroup = new THREE.Group();
  terminalGroup.position.copy(terminalPositions[i]);
  machine.add(terminalGroup);
  const insulator = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.14, 0.11, 24), rubberMat);
  insulator.rotation.x = Math.PI / 2;
  terminalGroup.add(insulator);
  const collar = new THREE.Mesh(new THREE.CylinderGeometry(0.091, 0.091, 0.06, 24), i === 0 ? brassMat : edgeSteel);
  collar.rotation.x = Math.PI / 2; collar.position.z = 0.075;
  terminalGroup.add(collar);
  const socket = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.06, 0.075, 24), insetMat);
  socket.rotation.x = Math.PI / 2; socket.position.z = 0.112;
  terminalGroup.add(socket);
  const socketCore = new THREE.Mesh(new THREE.CylinderGeometry(0.032, 0.032, 0.079, 20), i === 0 ? brassMat : screwMat);
  socketCore.rotation.x = Math.PI / 2; socketCore.position.z = 0.14;
  terminalGroup.add(socketCore);
}

// Cable endpoints float in front of the machine and can be dragged in 3D.
const cableStartPositions = terminalPositions.map((p) => p.clone().add(new THREE.Vector3(0, 0, 0.15)));
const tipPositions = [new THREE.Vector3(-2.68, -1.09, 1.32), new THREE.Vector3(2.68, -1.09, 1.32)];
const cableMaterials = [redCableMat, blackCableMat];
/** Builds one complete pair of leads (cables, tips, hit spheres, affordance rings) in the scene. Every unit gets its own pair. */
function buildLeads() {
const tipGroups: THREE.Group[] = [];
const cableMeshes: THREE.Mesh[] = [];
const tipTargets: THREE.Object3D[] = [];
const tipRings: Array<{ ring: THREE.Mesh; ringMat: THREE.MeshBasicMaterial; glow: THREE.Mesh; glowMat: THREE.MeshBasicMaterial }> = [];
for (let i = 0; i < 2; i++) {
  const initialCurve = new THREE.QuadraticBezierCurve3(
    cableStartPositions[i],
    new THREE.Vector3((cableStartPositions[i].x + tipPositions[i].x) / 2, -1.10, 1.23),
    tipPositions[i],
  );
  const cable = new THREE.Mesh(new THREE.TubeGeometry(initialCurve, 42, 0.052, 10, false), cableMaterials[i]);
  cable.castShadow = true;
  scene.add(cable);
  cableMeshes.push(cable);

  const tipGroup = new THREE.Group();
  tipGroup.position.copy(tipPositions[i]);
  const direction = i === 0 ? 1 : -1;
  const jacketMaterial = i === 0 ? mat('#8e1720', 0.12, 0.66) : mat('#191c20', 0.12, 0.64);
  const strainRelief = new THREE.Mesh(new THREE.CylinderGeometry(0.085, 0.075, 0.21, 20), jacketMaterial);
  strainRelief.rotation.z = Math.PI / 2;
  strainRelief.position.x = -direction * 0.035;
  strainRelief.castShadow = true;
  tipGroup.add(strainRelief);
  for (let ring = 0; ring < 4; ring++) {
    const rib = new THREE.Mesh(new THREE.TorusGeometry(0.076, 0.009, 6, 20), rubberMat);
    rib.rotation.y = Math.PI / 2;
    rib.position.x = -direction * (0.005 + ring * 0.034);
    tipGroup.add(rib);
  }
  const exposedMetal = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.052, 0.19, 20), copperTipMat);
  exposedMetal.rotation.z = Math.PI / 2;
  exposedMetal.position.x = direction * 0.135;
  exposedMetal.castShadow = true;
  exposedMetal.userData.tipIndex = i;
  tipGroup.add(exposedMetal);
  const endCap = new THREE.Mesh(new THREE.SphereGeometry(0.048, 16, 16), screwMat);
  endCap.position.x = direction * 0.23;
  endCap.userData.tipIndex = i;
  tipGroup.add(endCap);
  const tipHalo = new THREE.Mesh(new THREE.TorusGeometry(0.067, 0.009, 6, 20), i === 0 ? brassMat : screwMat);
  tipHalo.position.x = direction * 0.23;
  tipHalo.userData.tipIndex = i;
  tipGroup.add(tipHalo);
  tipGroup.traverse((child: THREE.Object3D) => { child.userData.tipIndex = i; });
  scene.add(tipGroup);
  tipGroups.push(tipGroup);
  // Generous invisible hit sphere around the exposed metal end (≈35 px radius at the default view) — the ONLY wire
  // object the raycaster tests, so the middle of the cable and the rest of the machine can never be picked as a tip.
  const hit = new THREE.Mesh(new THREE.SphereGeometry(0.2, 12, 8), new THREE.MeshBasicMaterial({ visible: false }));
  hit.position.x = direction * 0.17;
  hit.userData.tipIndex = i;
  tipGroup.add(hit);
  tipTargets.push(hit);
  // Affordance ring: a camera-facing ring around the grip. It is a child of the tip group, so it follows the true
  // 3D position; it never changes the conductor itself.
  const ringMat = new THREE.MeshBasicMaterial({ color: '#6fb7d6', transparent: true, opacity: 0.4, depthTest: false, depthWrite: false, toneMapped: false });
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.15, 0.172, 40), ringMat);
  ring.position.x = direction * 0.17;
  ring.renderOrder = 20;
  tipGroup.add(ring);
  const glowMat = new THREE.MeshBasicMaterial({ color: '#6fb7d6', transparent: true, opacity: 0.0, depthTest: false, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false });
  const glow = new THREE.Mesh(new THREE.CircleGeometry(0.24, 40), glowMat);
  glow.position.x = direction * 0.17;
  glow.renderOrder = 19;
  tipGroup.add(glow);
  tipRings.push({ ring, ringMat, glow, glowMat });
}
return { tipGroups, cableMeshes, tipTargets, tipRings };
}
const mainLeads = buildLeads();
let tipGroups = mainLeads.tipGroups, cableMeshes = mainLeads.cableMeshes, tipTargets = mainLeads.tipTargets, tipRings = mainLeads.tipRings;
function rebuildCable(index: number) {
  machine.updateMatrixWorld(true);
  const start = machine.localToWorld(cableStartPositions[index].clone()); // follows the machine when it is moved or rotated
  const end = tipGroups[index].position;
  const sag = Math.min(0.33, Math.abs(end.x - start.x) * 0.075);
  const control = new THREE.Vector3((start.x + end.x) / 2, (start.y + end.y) / 2 - sag, (start.z + end.z) / 2 - 0.23);
  const curve = new THREE.QuadraticBezierCurve3(start, control, end);
  const oldGeometry = cableMeshes[index].geometry;
  cableMeshes[index].geometry = new THREE.TubeGeometry(curve, 42, 0.052, 10, false);
  oldGeometry.dispose();
}

// Stylized spark particles and branching bolts; voltage scales appearance only.
/** One spark system (particles + branching bolts). Every unit gets its own. */
function buildSpark() {
const sparkPositions = new Float32Array(SPARK_MAX * 3);
const sparkVelocities: THREE.Vector3[] = [];
const sparkGeometry = new THREE.BufferGeometry();
sparkGeometry.setAttribute('position', new THREE.BufferAttribute(sparkPositions, 3));
const sparkMaterial = new THREE.PointsMaterial({ color: '#fff3d5', size: 0.07, transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending, sizeAttenuation: true });
const sparkPoints = new THREE.Points(sparkGeometry, sparkMaterial);
sparkPoints.frustumCulled = false;
scene.add(sparkPoints);
const boltGroup = new THREE.Group();
scene.add(boltGroup);
return { sparkPositions, sparkVelocities, sparkGeometry, sparkMaterial, sparkPoints, boltGroup };
}
const mainSpark = buildSpark();
let sparkPositions = mainSpark.sparkPositions, sparkVelocities = mainSpark.sparkVelocities, sparkGeometry = mainSpark.sparkGeometry, sparkMaterial = mainSpark.sparkMaterial, sparkPoints = mainSpark.sparkPoints, boltGroup = mainSpark.boltGroup;
let sparkLife = 0;
let sparkIntensity = 1;
let sparkParticleCount = 96;
let sparkLifeMax = 0.24;
let lastSparkAt = 0;
function triggerSpark(center: THREE.Vector3) {
  // Not clamped to 1: above 220 V the spark/flame keeps growing (about 1.9x at 415 V).
  sparkIntensity = THREE.MathUtils.clamp(targetVoltage / SPARK_REF_VOLTAGE, 0.04, MAX_VOLTAGE / SPARK_REF_VOLTAGE);
  sparkParticleCount = Math.max(5, Math.min(SPARK_MAX, Math.round(96 * sparkIntensity)));
  sparkLifeMax = 0.2 + 0.1 * sparkIntensity;
  sparkLife = sparkLifeMax;
  lastSparkAt = performance.now();
  sparkGeometry.setDrawRange(0, sparkParticleCount);
  sparkMaterial.size = 0.02 + sparkIntensity * 0.055;
  for (let i = 0; i < SPARK_MAX; i++) {
    if (i < sparkParticleCount) {
      const spread = 0.035 + sparkIntensity * 0.17;
      sparkPositions[i * 3] = center.x + (Math.random() - 0.5) * spread;
      sparkPositions[i * 3 + 1] = center.y + (Math.random() - 0.5) * spread;
      sparkPositions[i * 3 + 2] = center.z + (Math.random() - 0.5) * spread * 0.5;
      sparkVelocities[i] = new THREE.Vector3(
        (Math.random() - 0.5) * (0.7 + sparkIntensity * 3.8),
        (Math.random() - 0.5) * (0.7 + sparkIntensity * 3.8),
        (Math.random() - 0.5) * (0.2 + sparkIntensity * 1.1),
      );
    } else {
      sparkPositions[i * 3] = center.x; sparkPositions[i * 3 + 1] = center.y; sparkPositions[i * 3 + 2] = center.z;
      sparkVelocities[i] = new THREE.Vector3();
    }
  }
  sparkGeometry.attributes.position.needsUpdate = true;
  sparkMaterial.opacity = Math.min(1, 0.28 + sparkIntensity * 0.72);
  while (boltGroup.children.length) {
    const child = boltGroup.children[0] as THREE.Line;
    boltGroup.remove(child); child.geometry.dispose();
    const m = child.material; if (Array.isArray(m)) m.forEach((x) => x.dispose()); else m.dispose();
  }
  const tipA = exposedTipPosition(0);
  const tipB = exposedTipPosition(1);
  const palette = ['#fff5d9', '#bafaff', '#ffbd81', '#f6f8ff'];
  const boltCount = Math.max(2, Math.round(12 * Math.sqrt(sparkIntensity)));
  for (let b = 0; b < boltCount; b++) {
    const points: THREE.Vector3[] = [];
    const sections = 6 + Math.floor(Math.random() * 4);
    const branch = b > boltCount - 4;
    const startT = branch ? 0.22 + Math.random() * 0.5 : 0;
    const endT = branch ? Math.min(0.96, startT + 0.13 + Math.random() * 0.2) : 1;
    const offset = new THREE.Vector3((Math.random() - 0.5) * (0.12 + 0.34 * sparkIntensity), (Math.random() - 0.5) * (0.12 + 0.4 * sparkIntensity), 0.03 + Math.random() * 0.1 * sparkIntensity);
    for (let j = 0; j <= sections; j++) {
      const t = startT + (endT - startT) * j / sections;
      const p = tipA.clone().lerp(tipB, t);
      if (j !== 0 && j !== sections) {
        p.x += (Math.random() - 0.5) * (branch ? 0.06 : 0.07 + 0.12 * sparkIntensity);
        p.y += (Math.random() - 0.5) * (branch ? 0.06 : 0.07 + 0.18 * sparkIntensity);
        p.z += (Math.random() - 0.5) * (0.03 + 0.07 * sparkIntensity);
      }
      if (branch) p.add(offset.clone().multiplyScalar(Math.sin(Math.PI * j / sections)));
      points.push(p);
    }
    const line = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(points),
      new THREE.LineBasicMaterial({ color: palette[b % palette.length], transparent: true, opacity: (b < 3 ? 1 : 0.66) * (0.3 + 0.7 * sparkIntensity), blending: THREE.AdditiveBlending, depthWrite: false }),
    );
    boltGroup.add(line);
  }
}

// -----------------------------------------------------------------------------
// UI and interaction state
// -----------------------------------------------------------------------------
let isOn = false;
// Lab placement: the whole rig (case, both cables, both tips, sparks) is shown or hidden together. Hidden = in the Recycle Bin.
let labPlaced = true; // the FIRST unit only: copies are deleted, not binned
function setLabPlaced(value: boolean) {
  if (value === labPlaced) return;
  if (!value) { if (selectedUnit === mainUnit) setSelectedUnit(null); coordinator.disconnectLoad(); lastSyncKey = ''; setPower(false); separateWires(); clearWireSelection(); hoverTip = -1; activeTip = -1; activeDial = false; }
  labPlaced = value;
  for (const o of [machine, sparkPoints, boltGroup, ...cableMeshes, ...tipGroups]) o.visible = value;
  canvas.dataset.labPlaced = String(value);
  if (value) { tipsAtRest = true; separateWires(); }
}
let sourceMode: SourceMode = 'AC';
let snap: Snapshot = engine.snapshot(); // single authoritative electrical state (see ./sim/engine.ts)
// ONE owner of the output connection (open | short | load). Physical wire contact is only an input to it: a connected
// Load Lab load always wins, so touching the tips can never silently replace the user's load with a short.
let coordinator = new ConnectionCoordinator();
let lastSyncKey = '';
function syncEngineInputs(contact: boolean) {
  const resolved = coordinator.resolve(contact);
  const key = `${isOn}|${sourceMode}|${targetVoltage}|${resolved.kind}|${coordinator.revision}`;
  if (key === lastSyncKey) return;
  lastSyncKey = key;
  engine.setInputs({ powerOn: isOn, mode: sourceMode === 'AC' ? 'ac' : 'dc', setpointV: targetVoltage, connection: resolved.connection });
}
let targetVoltage = 220;
let previousContact = false;
let activeTip = -1;
let activeDial = false;
let lastDialX = 0;
let detailView = false;
let dragPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), -1.32);
const raycaster = new THREE.Raycaster();
const mouse = new THREE.Vector2();
const dragPoint = new THREE.Vector3();
function setMouse(event: PointerEvent) {
  const rect = canvas.getBoundingClientRect();
  mouse.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
  mouse.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
}
function setTip(index: number, x: number, y: number, z = tipGroups[index].position.z) {
  const mx = machine.position.x;
  tipGroups[index].position.set(THREE.MathUtils.clamp(x, mx - 3.45, mx + 3.45), THREE.MathUtils.clamp(y, -1.09, 0.12), THREE.MathUtils.clamp(z, machine.position.z - 3.1, machine.position.z + 3.8));
  rebuildCable(index);
}
/** World position of a tip's resting spot, expressed in the machine's own frame (so a moved / rotated machine keeps its cable layout). */
function restTipWorld(index: number, localX: number) {
  machine.updateMatrixWorld(true);
  return machine.localToWorld(new THREE.Vector3(index === 0 ? -localX : localX, -1.09, 1.32));
}
function placeTipLocal(index: number, localX: number) { const w = restTipWorld(index, localX); setTip(index, w.x, w.y, w.z); }
function exposedTipPosition(index: number) {
  return tipGroups[index].position.clone().add(new THREE.Vector3(index === 0 ? 0.23 : -0.23, 0, 0));
}
function hasContact() { return exposedTipPosition(0).distanceTo(exposedTipPosition(1)) < 0.14; }

const powerBtn = $('powerBtn') as HTMLButtonElement;
const voltageSlider = $('voltageSlider') as HTMLInputElement;
const voltageValue = $('voltageValue');
const metricVoltage = $('metricVoltage');
const metricCurrent = $('metricCurrent');
const metricPower = $('metricPower');
const metricFrequency = $('metricFrequency');
const arcStatus = $('arcStatus');
const arcState = $('arcState');
const connectionPill = $('connectionPill');
const powerDescription = $('powerDescription');
const leadAState = $('leadAState');
const leadBState = $('leadBState');
const voltageBar = $('voltageBar') as HTMLElement;
const currentBar = $('currentBar') as HTMLElement;
const powerBar = $('powerBar') as HTMLElement;
const frequencyBar = $('frequencyBar') as HTMLElement;
const voltageUnit = $('voltageUnit');
const metricVoltageUnit = $('metricVoltageUnit');
const batteryText = $('batteryState');
const convInputText = $('convInput');
const convEffText = $('convEff');
const srStatus = $('srStatus');

function updateRangePaint() {
  voltageSlider.style.setProperty('--range-fill', `${(targetVoltage / MAX_VOLTAGE) * 100}%`);
}
function updatePhysicalDial() {
  dialNeedle.rotation.z = THREE.MathUtils.degToRad(145 - (targetVoltage / MAX_VOLTAGE) * 290);
}
function paintVoltageUi() {
  voltageSlider.value = String(targetVoltage);
  voltageValue.textContent = String(targetVoltage);
  updateRangePaint();
  document.querySelectorAll<HTMLButtonElement>('[data-voltage]').forEach((button) => {
    button.classList.toggle('preset-active', Number(button.dataset.voltage) === targetVoltage);
  });
}
function setVoltage(value: number) {
  targetVoltage = THREE.MathUtils.clamp(Math.round(value), 0, MAX_VOLTAGE);
  paintVoltageUi();
  updatePhysicalDial();
}
function announce(message: string) { srStatus.textContent = message; }
const modeAcBtn = $('modeAcBtn') as HTMLButtonElement;
const modeDcBtn = $('modeDcBtn') as HTMLButtonElement;
const modeDesc = $('modeDesc');
function paintModeUi() {
  const mode = sourceMode;
  voltageUnit.textContent = mode === 'AC' ? 'V AC RMS' : 'V DC';
  metricVoltageUnit.textContent = mode === 'AC' ? 'V RMS' : 'V DC';
  canvas.dataset.sourceMode = mode;
  for (const b of [modeAcBtn, modeDcBtn]) { const on = b.dataset.mode === mode; b.setAttribute('aria-checked', String(on)); b.tabIndex = on ? 0 : -1; }
  modeDesc.textContent = mode === 'AC' ? 'AC: single-phase, two-wire, 50 Hz' : 'DC: steady voltage, 0 Hz';
}
function setMode(mode: SourceMode) {
  sourceMode = mode;
  modeLeverTarget = mode === 'AC' ? MODE_LEVER_ANGLE : -MODE_LEVER_ANGLE;
  modeAcMat.color.set(mode === 'AC' ? '#5cf2bf' : '#5d6a74');
  modeDcMat.color.set(mode === 'DC' ? '#5cf2bf' : '#5d6a74');
  paintModeUi();
  announce(mode === 'AC' ? 'Source mode AC, single-phase two-wire, 50 hertz, voltage shown as RMS between the two leads.' : 'Source mode DC, steady voltage, frequency 0 hertz.');
}
function paintPowerUi() {
  powerBtn.setAttribute('aria-checked', String(isOn));
  powerBtn.classList.toggle('is-on', isOn);
}
function setPower(value: boolean) {
  if (value && currentUnit === mainUnit && !labPlaced) { announce('Place the unit in the lab first.'); return; } // nothing to switch on while the unit is in the Recycle Bin
  isOn = value;
  paintPowerUi();
  physicalPowerLedMat.color.set(isOn ? '#35d89d' : '#762e32');
  physicalPowerLedMat.emissive.set(isOn ? '#20e98a' : '#ff2638');
  physicalPowerLedMat.emissiveIntensity = isOn ? 1.5 : 0.45;
  rockerTarget = isOn ? -0.2 : 0.2; // top edge pressed in = ON (animated in the render loop)
  symbolOnMat.color.set(isOn ? '#5cf2bf' : '#7d8890');
  symbolOffMat.color.set(isOn ? '#56606a' : '#ff6f78');
  rockerMat.color.set(isOn ? '#174e3d' : '#242a2e');
  rockerMat.emissive.set(isOn ? '#1d9a6d' : '#000000');
  rockerMat.emissiveIntensity = isOn ? 0.35 : 0;
  if (!isOn) { arcStatus.classList.remove('active'); arcState.textContent = 'IDLE'; }
  announce(isOn ? 'Main power on.' : 'Main power off.');
}
function touchWires() {
  const guard = coordinator.canTouchLeads();
  if (!guard.ok) { clearWireSelection(); showWireHint(guard.reason, false); return; } // a connected load is never replaced by a short
  placeTipLocal(0, 0.23);
  placeTipLocal(1, 0.23);
  tipsAtRest = false;
  clearWireSelection();
}
// Rest (separated) position of the tips. On wide screens it is the original ±2.68; on narrow/portrait screens the visible
// half-width at the tips' depth is smaller, so the rest position is pulled in to keep BOTH tips on screen (otherwise a phone
// user could not reach them). The machine itself is untouched.
const TIP_REST_X = 2.68;
let tipRestX = TIP_REST_X;
let tipsAtRest = true;
function updateTipRestX() {
  const dist = camera.position.distanceTo(new THREE.Vector3(0, -1.09, 1.32)); // default camera → tip plane
  const halfWidth = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * camera.aspect * dist;
  // Wide screens (aspect ≥ 1.45, where the original layout was tuned) keep the original position exactly.
  tipRestX = camera.aspect >= 1.45 ? TIP_REST_X : Math.min(TIP_REST_X, Math.max(0.9, halfWidth - 0.3));
}
function separateWires() {
  placeTipLocal(0, tipRestX);
  placeTipLocal(1, tipRestX);
  tipsAtRest = true;
  clearWireSelection();
}
const viewPresetLabel = $('viewPresetLabel');
// The label names the CURRENT view (aria-pressed = close-up detail view); the accessible name says what a click does.
function paintViewButton() {
  const btn = $('explodeBtn');
  viewPresetLabel.textContent = detailView ? 'DETAIL VIEW' : 'WIDE VIEW';
  const tip = detailView ? 'Detail view. Click to return to the wide view.' : 'Wide view. Click to switch to the close-up detail view.';
  btn.setAttribute('aria-label', tip); btn.title = tip;
}
function resetCamera() {
  camera.position.copy(defaultCamera);
  controls.target.copy(defaultTarget);
  stopCameraMomentum();
  detailView = false;
  $('explodeBtn').classList.remove('active');
  $('explodeBtn').setAttribute('aria-pressed', 'false');
  paintViewButton();
}

// ---- Cable tips: hover / selected affordance and two-click connection -------------------------------------
const wireHint = $('wireHint');
const LEAD_NAME = ['Lead A', 'Lead B'] as const;
let selectedTip = -1;
let hoverTip = -1;
let hintTimer = 0;
let lastBlockedHintAt = 0;
function showWireHint(text: string, persistent: boolean) {
  wireHint.textContent = text;
  wireHint.classList.add('show');
  window.clearTimeout(hintTimer);
  if (!persistent) hintTimer = window.setTimeout(() => wireHint.classList.remove('show'), 2800);
  announce(text);
}
function hideWireHint() {
  window.clearTimeout(hintTimer);
  wireHint.classList.remove('show');
}
function clearWireSelection() {
  selectedTip = -1;
  canvas.dataset.wireSelected = '';
  hideWireHint(); // never leave "Lead A selected…" on screen when nothing is selected (T / S / buttons / connect / cancel)
}
function selectTip(i: number) {
  selectedTip = i;
  canvas.dataset.wireSelected = i === 0 ? 'A' : 'B';
  showWireHint(`${LEAD_NAME[i]} selected — click ${LEAD_NAME[1 - i]} to connect (click ${LEAD_NAME[i]} again to cancel)`, true);
}
/** A click (not a drag) on a tip: select, cancel, or connect to the other lead. */
function clickTip(i: number) {
  if (selectedTip < 0) selectTip(i);
  else if (selectedTip === i) { clearWireSelection(); showWireHint(`${LEAD_NAME[i]} deselected.`, false); }
  else if (!coordinator.canTouchLeads().ok) touchWires(); // refused with an explanation
  else { touchWires(); showWireHint('Leads connected — output terminals are shorted together.', false); }
}
const tmpColor = new THREE.Color();
function updateTipVisuals(elapsed: number) {
  for (let i = 0; i < 2; i++) {
    const v = tipRings[i];
    v.ring.quaternion.copy(camera.quaternion); v.glow.quaternion.copy(camera.quaternion); // always face the viewer
    const selected = selectedTip === i, hover = hoverTip === i || (activeTip === i && currentUnit === uiUnit);
    const pulse = reduceMotion ? 0.5 : 0.5 + 0.5 * Math.sin(elapsed * 2.4 + i * 1.7);
    // idle: a calm, always-visible ring (this is the touch-device cue); hover: brighter green; selected: amber + glow.
    tmpColor.set(selected ? '#ffc94d' : hover ? '#4be1ac' : '#6fb7d6');
    v.ringMat.color.copy(tmpColor); v.glowMat.color.copy(tmpColor);
    v.ringMat.opacity = selected ? 1 : hover ? 0.95 : 0.32 + 0.16 * pulse;
    v.glowMat.opacity = selected ? 0.34 + 0.16 * pulse : hover ? 0.2 : 0.05 * pulse;
    const scale = selected ? 1.18 + 0.06 * pulse : hover ? 1.1 : 1;
    v.ring.scale.setScalar(scale); v.glow.scale.setScalar(scale);
  }
}

// Click vs drag: a tip only starts to move after the pointer travels past a small threshold.
const DRAG_THRESHOLD_MOUSE = 6, DRAG_THRESHOLD_TOUCH = 10; // CSS px
let downX = 0, downY = 0, tipDragging = false, dragThreshold = DRAG_THRESHOLD_MOUSE;
const grabOffset = new THREE.Vector3();
/** The nearest lead tip of ANY unit under the pointer (the invisible hit spheres are the only wire objects tested). */
function pickTipAny(): { unit: Unit; tip: number } | null {
  raycaster.setFromCamera(mouse, camera);
  const targets: THREE.Object3D[] = [];
  for (const u of units) if (placedU(u)) targets.push(...u.tipTargets);
  const hits = raycaster.intersectObjects(targets, false); // sorted nearest-first
  if (!hits.length) return null;
  return { unit: tipOwner.get(hits[0].object)!, tip: Number(hits[0].object.userData.tipIndex) };
}
/** The power rocker, output dial or AC/DC lever of ANY unit under the pointer. */
function pickControlAny(): { unit: Unit; control: string } | null {
  raycaster.setFromCamera(mouse, camera);
  const roots: THREE.Object3D[] = [];
  for (const u of units) if (placedU(u)) roots.push(u.powerButtonGroup, u.dialGroup, u.modeGroup);
  const hits = raycaster.intersectObjects(roots, true);
  if (!hits.length) return null;
  let node: THREE.Object3D | null = hits[0].object;
  while (node && !node.userData.control) node = node.parent;
  let root: THREE.Object3D | null = node;
  while (root && !unitByMachine.has(root)) root = root.parent;
  return node && root ? { unit: unitByMachine.get(root)!, control: String(node.userData.control) } : null;
}
let hoveringTip = false;
/** Marks one lead tip of one unit as hovered (or clears every hover). */
function setHoverTip(unit: Unit | null, tip: number) {
  hoveringTip = !!unit && tip >= 0;
  for (const u of units) { const v = u === unit ? tip : -1; if (u === currentUnit) hoverTip = v; else u.hoverTip = v; }
}
function lockPointer(event: PointerEvent) {
  pointerLock = true; applyCameraControls();
  canvas.setPointerCapture(event.pointerId);
  event.preventDefault();
  event.stopImmediatePropagation(); // OrbitControls never sees a press that belongs to a machine control
}
canvas.addEventListener('pointerdown', (event) => {
  setMouse(event);
  const picked = pickTipAny();
  if (picked) {
    if (picked.unit !== uiUnit) setSelectedUnit(picked.unit); // touching another machine hands the Control Room to it
    const tip = picked.tip;
    activeTip = tip; tipDragging = false; downX = event.clientX; downY = event.clientY;
    dragThreshold = event.pointerType === 'mouse' ? DRAG_THRESHOLD_MOUSE : DRAG_THRESHOLD_TOUCH;
    dragPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), -tipGroups[activeTip].position.z);
    // remember where inside the tip the user grabbed it, so it does not jump to the pointer when the drag starts
    if (raycaster.ray.intersectPlane(dragPlane, dragPoint)) grabOffset.copy(tipGroups[activeTip].position).sub(dragPoint); else grabOffset.set(0, 0, 0);
    lockPointer(event);
    return;
  }
  const pickedControl = pickControlAny();
  if (pickedControl) {
    if (pickedControl.unit !== uiUnit) setSelectedUnit(pickedControl.unit);
    const node = { userData: { control: pickedControl.control } };
    if (node.userData.control === 'power') {
      lockPointer(event);
      setPower(!isOn);
      canvas.style.cursor = 'pointer';
      return;
    }
    if (node.userData.control === 'mode') {
      lockPointer(event);
      setMode(sourceMode === 'AC' ? 'DC' : 'AC');
      canvas.style.cursor = 'pointer';
      return;
    }
    if (node.userData.control === 'dial') {
      activeDial = true;
      lastDialX = event.clientX;
      lockPointer(event);
      canvas.style.cursor = 'ew-resize';
    }
  }
}, { capture: true });
canvas.addEventListener('pointermove', (event) => {
  if (!units.some(placedU)) { canvas.style.cursor = 'default'; return; }
  if (activeTip >= 0) {
    if (!tipDragging && Math.hypot(event.clientX - downX, event.clientY - downY) > dragThreshold) { tipDragging = true; tipsAtRest = false; }
    if (tipDragging) {
      setMouse(event); raycaster.setFromCamera(mouse, camera);
      if (raycaster.ray.intersectPlane(dragPlane, dragPoint)) {
        const before = tipGroups[activeTip].position.clone();
        setTip(activeTip, dragPoint.x + grabOffset.x, dragPoint.y + grabOffset.y);
        if (tipInsideOtherUnit(tipGroups[activeTip].position.x, tipGroups[activeTip].position.z)) setTip(activeTip, before.x, before.y); // a wire end can not pass through another machine
        else if (coordinator.loadConnected && hasContact()) { // dragging into the other tip would imply a short: refuse while a load is connected
          setTip(activeTip, before.x, before.y);
          if (performance.now() - lastBlockedHintAt > 2000) { lastBlockedHintAt = performance.now(); showWireHint('A load is connected. Disconnect it in the Workbench (Load Lab) before touching the leads.', false); }
        }
      }
    }
    event.preventDefault();
    return;
  }
  if (activeDial) {
    setVoltage(targetVoltage + (event.clientX - lastDialX) * 1.25 * (MAX_VOLTAGE / 220));
    lastDialX = event.clientX;
    event.preventDefault();
    return;
  }
  setMouse(event);
  const overTip = event.pointerType === 'mouse' || event.pointerType === 'pen' ? pickTipAny() : null;
  setHoverTip(overTip?.unit ?? null, overTip?.tip ?? -1);
  const controlHit = pickControlAny() !== null;
  canvas.style.cursor = overTip ? 'grab' : controlHit ? 'pointer' : 'default'; // hand on the cable ends, finger on switches
});
function endPointer(event?: PointerEvent) {
  if (event && canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
  // A tip press that never became a drag is a click. A cancelled pointer is never a click.
  if (event?.type === 'pointerup' && activeTip >= 0 && !tipDragging) clickTip(activeTip);
  activeTip = -1; tipDragging = false;
  activeDial = false;
  pointerLock = false; applyCameraControls(); // only lifts the temporary lock; the selected camera mode is untouched
  canvas.style.cursor = 'default';
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);
canvas.addEventListener('pointerleave', () => { setHoverTip(null, -1); if (activeTip < 0 && !activeDial) canvas.style.cursor = 'default'; });
canvas.addEventListener('lostpointercapture', () => { if (activeTip >= 0 || activeDial) endPointer(); });

// Camera-mode button: FREE → LOCKED → ZOOM ONLY → ROTATE ONLY → FREE.
const cameraBtn = $('cameraModeBtn') as HTMLButtonElement;
const cameraBtnLabel = $('cameraModeLabel');
function paintCameraButton() {
  const next = CAMERA_CYCLE[(CAMERA_CYCLE.indexOf(cameraMode) + 1) % CAMERA_CYCLE.length];
  cameraBtnLabel.textContent = CAMERA_LABEL[cameraMode];
  cameraBtn.dataset.mode = cameraMode;
  const tip = `Camera control: ${CAMERA_LABEL[cameraMode]}. Click to switch to ${CAMERA_LABEL[next]}.`;
  cameraBtn.setAttribute('aria-label', tip); cameraBtn.title = tip;
  // Keep the Settings radio group (same setting) in step with the header button.
  document.querySelectorAll<HTMLButtonElement>('#cameraModeRadios [role="radio"]').forEach((r) => { const on = r.dataset.cameraMode === cameraMode; r.setAttribute('aria-checked', String(on)); r.tabIndex = on ? 0 : -1; });
}
cameraBtn.addEventListener('click', () => {
  setCameraMode(CAMERA_CYCLE[(CAMERA_CYCLE.indexOf(cameraMode) + 1) % CAMERA_CYCLE.length]);
  paintCameraButton();
  announce(`Camera mode: ${CAMERA_LABEL[cameraMode]}.`);
});
applyCameraControls();
paintCameraButton();

powerBtn.addEventListener('click', () => setPower(!isOn));
// AC / DC radio group (synchronised with the 3D lever and the M key through setMode): click, or arrow keys with roving focus.
for (const b of [modeAcBtn, modeDcBtn]) b.addEventListener('click', () => setMode(b.dataset.mode === 'DC' ? 'DC' : 'AC'));
document.getElementById('modeAcBtn')!.parentElement!.addEventListener('keydown', (event) => {
  const key = (event as KeyboardEvent).key;
  if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) return;
  event.preventDefault(); event.stopPropagation();
  const next = key === 'Home' ? 'AC' : key === 'End' ? 'DC' : sourceMode === 'AC' ? 'DC' : 'AC'; // two options: any arrow toggles
  setMode(next); (next === 'AC' ? modeAcBtn : modeDcBtn).focus();
});
voltageSlider.addEventListener('input', () => setVoltage(Number(voltageSlider.value)));
document.querySelectorAll<HTMLButtonElement>('[data-voltage]').forEach((button) => button.addEventListener('click', () => setVoltage(Number(button.dataset.voltage))));
$('touchWiresBtn').addEventListener('click', touchWires);
$('separateWiresBtn').addEventListener('click', separateWires);
$('explodeBtn').addEventListener('click', () => {
  detailView = !detailView;
  $('explodeBtn').classList.toggle('active', detailView);
  $('explodeBtn').setAttribute('aria-pressed', String(detailView));
  paintViewButton();
  camera.position.copy(detailView ? detailCamera : defaultCamera);
  controls.target.copy(detailView ? detailTarget : defaultTarget);
  stopCameraMomentum(); // preset moves the camera on purpose; the selected camera mode is left untouched
});

// Controls panel: one drawer holds Controls, Settings, Help, Learning Hub and Limitations & Safety as tabs. The header Controls
// button, P and Escape open / close it; ? opens it on the Help tab. Focus moves in on open and back to the button on close.
const stageEl = document.querySelector('.stage') as HTMLElement;
const panelToggle = $('panelToggle') as HTMLButtonElement;
const controlPanel = $('controlPanel');
controlPanel.tabIndex = -1; // focusable by script only
const TAB_IDS = ['controls', 'settings', 'help', 'learn', 'safety'] as const;
type TabId = (typeof TAB_IDS)[number];
const tabButtons = TAB_IDS.map((id) => $(`tab-${id}`) as HTMLButtonElement);
const tabPanes = TAB_IDS.map((id) => $(`pane-${id}`));
let activeTab: TabId = 'controls';
function selectTab(id: TabId, focusTab = false) {
  activeTab = id;
  TAB_IDS.forEach((t, i) => {
    const on = t === id;
    tabButtons[i].setAttribute('aria-selected', String(on));
    tabButtons[i].tabIndex = on ? 0 : -1;
    tabPanes[i].hidden = !on;
  });
  if (focusTab) tabButtons[TAB_IDS.indexOf(id)].focus();
  ($('panelBody') as HTMLElement).scrollTop = 0;
}
tabButtons.forEach((btn, i) => {
  btn.addEventListener('click', () => selectTab(TAB_IDS[i]));
  btn.addEventListener('keydown', (event) => {
    const n = TAB_IDS.length;
    const k = event.key;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(k)) return;
    event.preventDefault(); event.stopPropagation();
    const next = k === 'Home' ? 0 : k === 'End' ? n - 1 : (i + (k === 'ArrowRight' ? 1 : n - 1)) % n;
    selectTab(TAB_IDS[next], true);
  });
});
function isPanelOpen() { return stageEl.classList.contains('panel-open'); }
function setPanel(open: boolean, tab?: TabId, focus = true) {
  const was = isPanelOpen();
  const focusWasInside = controlPanel.contains(document.activeElement);
  if (tab) selectTab(tab);
  stageEl.classList.toggle('panel-open', open);
  panelToggle.setAttribute('aria-expanded', String(open));
  panelToggle.setAttribute('aria-label', open ? 'Close controls panel' : 'Controls');
  if (open && focus && (!was || tab)) $('panelClose').focus({ preventScroll: true }); // opening: focus lands inside the panel (its tab row is hidden: the Control Room is a single console)
  else if (!open && was && focusWasInside) panelToggle.focus({ preventScroll: true });              // closing: never leave focus in a hidden panel
}
panelToggle.addEventListener('click', () => setPanel(!isPanelOpen()));
$('panelClose').addEventListener('click', () => setPanel(false));
function openHelp() { setPanel(true, 'controls'); }
// ---- Units: the first machine and every copy of it are complete, independent machines ---------------------------------------
// Each unit owns its engine, output connection, rocker, dial, AC/DC lever, leads, sparks, display and lights. The code in this file is written for ONE
// machine and talks to module-level variables (isOn, engine, tipGroups ...). Those variables always hold the state of `currentUnit`: activate() saves them
// into that unit's record and loads another unit's record, so the very same code drives any unit. Outside the render loop `currentUnit === uiUnit`,
// the unit the Control Room shows and the keyboard drives (the selected unit, or the first unit when nothing is selected).
let rig = { x: 0, z: 0, yaw: 0 };
interface Unit {
  machine: typeof machine;
  rig: typeof rig;
  displayCanvas: typeof displayCanvas;
  displayContext: typeof displayContext;
  displayTexture: typeof displayTexture;
  powerButtonGroup: typeof powerButtonGroup;
  rocker: typeof rocker;
  rockerMat: typeof rockerMat;
  symbolOnMat: typeof symbolOnMat;
  symbolOffMat: typeof symbolOffMat;
  physicalPowerLedMat: typeof physicalPowerLedMat;
  dialGroup: typeof dialGroup;
  dialNeedle: typeof dialNeedle;
  modeGroup: typeof modeGroup;
  modeLever: typeof modeLever;
  modeAcMat: typeof modeAcMat;
  modeDcMat: typeof modeDcMat;
  tipGroups: typeof tipGroups;
  cableMeshes: typeof cableMeshes;
  tipTargets: typeof tipTargets;
  tipRings: typeof tipRings;
  sparkPositions: typeof sparkPositions;
  sparkVelocities: typeof sparkVelocities;
  sparkGeometry: typeof sparkGeometry;
  sparkMaterial: typeof sparkMaterial;
  sparkPoints: typeof sparkPoints;
  boltGroup: typeof boltGroup;
  engine: typeof engine;
  coordinator: typeof coordinator;
  rimLight: typeof rimLight;
  warmLight: typeof warmLight;
  frontFill: typeof frontFill;
  rockerTarget: typeof rockerTarget;
  modeLeverTarget: typeof modeLeverTarget;
  lastDisplayKey: string;
  sparkLife: typeof sparkLife;
  sparkIntensity: typeof sparkIntensity;
  sparkParticleCount: typeof sparkParticleCount;
  sparkLifeMax: typeof sparkLifeMax;
  lastSparkAt: typeof lastSparkAt;
  isOn: boolean;
  sourceMode: SourceMode;
  snap: typeof snap;
  lastSyncKey: typeof lastSyncKey;
  targetVoltage: typeof targetVoltage;
  previousContact: boolean;
  tipsAtRest: boolean;
  selectedTip: number;
  hoverTip: number;
}
const units: Unit[] = [];
const unitByMachine = new Map<THREE.Object3D, Unit>();
const tipOwner = new Map<THREE.Object3D, Unit>();
function snapshotUnit(): Unit {
  return { machine, rig, displayCanvas, displayContext, displayTexture, powerButtonGroup, rocker, rockerMat, symbolOnMat, symbolOffMat, physicalPowerLedMat, dialGroup, dialNeedle, modeGroup, modeLever, modeAcMat, modeDcMat, tipGroups, cableMeshes, tipTargets, tipRings, sparkPositions, sparkVelocities, sparkGeometry, sparkMaterial, sparkPoints, boltGroup, engine, coordinator, rimLight, warmLight, frontFill, rockerTarget, modeLeverTarget, lastDisplayKey, sparkLife, sparkIntensity, sparkParticleCount, sparkLifeMax, lastSparkAt, isOn, sourceMode, snap, lastSyncKey, targetVoltage, previousContact, tipsAtRest, selectedTip, hoverTip };
}
function captureUnit(u: Unit) {
  u.rockerTarget = rockerTarget;
  u.modeLeverTarget = modeLeverTarget;
  u.lastDisplayKey = lastDisplayKey;
  u.sparkLife = sparkLife;
  u.sparkIntensity = sparkIntensity;
  u.sparkParticleCount = sparkParticleCount;
  u.sparkLifeMax = sparkLifeMax;
  u.lastSparkAt = lastSparkAt;
  u.isOn = isOn;
  u.sourceMode = sourceMode;
  u.snap = snap;
  u.lastSyncKey = lastSyncKey;
  u.targetVoltage = targetVoltage;
  u.previousContact = previousContact;
  u.tipsAtRest = tipsAtRest;
  u.selectedTip = selectedTip;
  u.hoverTip = hoverTip;
}
function restoreUnit(u: Unit) {
  machine = u.machine;
  rig = u.rig;
  displayCanvas = u.displayCanvas;
  displayContext = u.displayContext;
  displayTexture = u.displayTexture;
  powerButtonGroup = u.powerButtonGroup;
  rocker = u.rocker;
  rockerMat = u.rockerMat;
  symbolOnMat = u.symbolOnMat;
  symbolOffMat = u.symbolOffMat;
  physicalPowerLedMat = u.physicalPowerLedMat;
  dialGroup = u.dialGroup;
  dialNeedle = u.dialNeedle;
  modeGroup = u.modeGroup;
  modeLever = u.modeLever;
  modeAcMat = u.modeAcMat;
  modeDcMat = u.modeDcMat;
  tipGroups = u.tipGroups;
  cableMeshes = u.cableMeshes;
  tipTargets = u.tipTargets;
  tipRings = u.tipRings;
  sparkPositions = u.sparkPositions;
  sparkVelocities = u.sparkVelocities;
  sparkGeometry = u.sparkGeometry;
  sparkMaterial = u.sparkMaterial;
  sparkPoints = u.sparkPoints;
  boltGroup = u.boltGroup;
  engine = u.engine;
  coordinator = u.coordinator;
  rimLight = u.rimLight;
  warmLight = u.warmLight;
  frontFill = u.frontFill;
  rockerTarget = u.rockerTarget;
  modeLeverTarget = u.modeLeverTarget;
  lastDisplayKey = u.lastDisplayKey;
  sparkLife = u.sparkLife;
  sparkIntensity = u.sparkIntensity;
  sparkParticleCount = u.sparkParticleCount;
  sparkLifeMax = u.sparkLifeMax;
  lastSparkAt = u.lastSparkAt;
  isOn = u.isOn;
  sourceMode = u.sourceMode;
  snap = u.snap;
  lastSyncKey = u.lastSyncKey;
  targetVoltage = u.targetVoltage;
  previousContact = u.previousContact;
  tipsAtRest = u.tipsAtRest;
  selectedTip = u.selectedTip;
  hoverTip = u.hoverTip;
}
const mainUnit = snapshotUnit();
units.push(mainUnit); unitByMachine.set(machine, mainUnit); mainUnit.tipTargets.forEach((t) => tipOwner.set(t, mainUnit));
let currentUnit: Unit = mainUnit, uiUnit: Unit = mainUnit;
function activate(u: Unit) { if (u === currentUnit) return; captureUnit(currentUnit); currentUnit = u; restoreUnit(u); }
/** Runs fn with `u` loaded into the module variables, then puts the Control Room's unit back. */
function withUnit<T>(u: Unit, fn: () => T): T {
  const prev = currentUnit, uiBefore = uiUnit;
  activate(u);
  try { return fn(); } finally { activate(uiUnit !== uiBefore ? uiUnit : prev); }
}
/** Re-paints every Control Room control from the current unit's state (after the unit shown there changed). */
function repaintUi() { paintVoltageUi(); paintModeUi(); paintPowerUi(); lastHudUpdate = 0; }
function switchUi(u: Unit) {
  if (u === uiUnit) return;
  clearWireSelection(); // a half-made connection belongs to the unit that was being worked on
  activate(u); uiUnit = u; repaintUi();
}
const placedU = (u: Unit) => u !== mainUnit || labPlaced;
const unitName = (u: Unit) => (u === mainUnit ? 'Volta V-415' : `Unit ${units.indexOf(u) + 1}`);
const MAX_COPIES = 8; // 9 units in all, each with its own three accent lights
const MUTABLE_PARTS = () => new Set<THREE.Material>([mainUnit.rockerMat, mainUnit.symbolOnMat, mainUnit.symbolOffMat, mainUnit.physicalPowerLedMat, mainUnit.modeAcMat, mainUnit.modeDcMat]);
/** A complete new machine: the same model, its own materials for everything that moves or lights up, its own leads, sparks, display, engine and lights. */
function createUnit(x: number, z: number): Unit {
  const src = mainUnit;
  const g = src.machine.clone(true);
  g.visible = true; g.position.set(0, 0, 0); g.rotation.set(0, 0, 0);
  const from: THREE.Object3D[] = [], to: THREE.Object3D[] = [];
  src.machine.traverse((o) => from.push(o)); g.traverse((o) => to.push(o));
  const twin = <T extends THREE.Object3D>(o: T): T => to[from.indexOf(o)] as T;
  const shared = MUTABLE_PARTS(), own = new Map<THREE.Material, THREE.Material>();
  for (const o of to) { const m = o as THREE.Mesh; if (m.isMesh && shared.has(m.material as THREE.Material)) { const k = m.material as THREE.Material; if (!own.has(k)) own.set(k, k.clone()); m.material = own.get(k)!; } }
  const dc = document.createElement('canvas'); dc.width = DISPLAY_W * DISPLAY_SCALE; dc.height = DISPLAY_H * DISPLAY_SCALE;
  const dctx = dc.getContext('2d')!, dtex = sharpen(new THREE.CanvasTexture(dc));
  (twin(displayPlane) as THREE.Mesh).material = new THREE.MeshBasicMaterial({ map: dtex, toneMapped: false });
  scene.add(g);
  const leads = buildLeads(), spark = buildSpark(), eng = new Engine();
  const lights = UNIT_LIGHTS.map((d) => { const l = new THREE.PointLight(d.color, d.intensity, d.dist, 2); scene.add(l); return l; });
  const u: Unit = {
    machine: g, rig: { x: 0, z: 0, yaw: 0 }, displayCanvas: dc, displayContext: dctx, displayTexture: dtex,
    powerButtonGroup: twin(src.powerButtonGroup), rocker: twin(src.rocker), rockerMat: own.get(src.rockerMat) as typeof rockerMat,
    symbolOnMat: own.get(src.symbolOnMat) as typeof symbolOnMat, symbolOffMat: own.get(src.symbolOffMat) as typeof symbolOffMat,
    physicalPowerLedMat: own.get(src.physicalPowerLedMat) as typeof physicalPowerLedMat,
    dialGroup: twin(src.dialGroup), dialNeedle: twin(src.dialNeedle), modeGroup: twin(src.modeGroup), modeLever: twin(src.modeLever),
    modeAcMat: own.get(src.modeAcMat) as typeof modeAcMat, modeDcMat: own.get(src.modeDcMat) as typeof modeDcMat,
    ...leads, ...spark, engine: eng, coordinator: new ConnectionCoordinator(),
    rimLight: lights[0], warmLight: lights[1], frontFill: lights[2],
    rockerTarget: 0.2, modeLeverTarget: MODE_LEVER_ANGLE, lastDisplayKey: '', sparkLife: 0, sparkIntensity: 1, sparkParticleCount: 96, sparkLifeMax: 0.24, lastSparkAt: 0,
    isOn: false, sourceMode: 'AC', snap: eng.snapshot(), lastSyncKey: '', targetVoltage: 220, previousContact: false, tipsAtRest: true, selectedTip: -1, hoverTip: -1,
  };
  units.push(u); unitByMachine.set(g, u); u.tipTargets.forEach((t) => tipOwner.set(t, u));
  const said = srStatus.textContent;
  withUnit(u, () => {
    moveRigTo(x, z); // also puts the new unit's lights and the shadow rig in place
    setVoltage(220); setPower(false); setMode('AC');
    rocker.rotation.x = rockerTarget; modeLever.rotation.z = modeLeverTarget;
    separateWires();
    syncEngineInputs(hasContact());
    snap = engine.snapshot();
    paintMachineDisplay(snap);
  });
  repaintUi(); srStatus.textContent = said; // the Control Room still shows the unit it showed before
  return u;
}

// Load Lab (now inside the Component Workbench, see index.html #workbench): collects parameters, builds a typed Load through the existing factories and asks the coordinator to
// connect it. Results are read from the engine snapshot only.
const uiCoordinator = new Proxy({} as ConnectionCoordinator, { get: (_t, k) => { const c = uiUnit.coordinator, v = Reflect.get(c, k, c); return typeof v === 'function' ? v.bind(c) : v; } });
const loadLab = initLoadLab({ coordinator: uiCoordinator, leadsTouching: hasContact, announce, forceSync: () => { lastSyncKey = ''; } });
// Optional bench items from the tray: a multimeter (shows the real Snapshot values) and a 100 Ω load box (connects through the same coordinator as Load Lab).
const labProps = buildLabProps(GROUND_TOP_Y);
scene.add(labProps.meter, labProps.loadBox);
let meterPlaced = false, loadBoxPlaced = false, lastMeterAt = 0;
function syncLoadBox() {
  const want = labPlaced && loadBoxPlaced;
  if (want && !coordinator.loadConnected) { const r = coordinator.connectLoad(resistiveLoad(100), hasContact()); if (!r.ok) announce('The load box could not connect: remove the touching leads first.'); lastSyncKey = ''; }
  else if (!want && boxConnected) { coordinator.disconnectLoad(); lastSyncKey = ''; }
  boxConnected = want && coordinator.loadConnected;
}
let boxConnected = false;
function paintMeter(force = false) {
  const now = performance.now();
  if (!force && now - lastMeterAt < 200) return;
  lastMeterAt = now;
  labProps.setReading(meterPlaced && labPlaced ? { volts: snap.output.voltage, amps: snap.output.currentA, watts: snap.output.pRealW } : null);
}
let replaying = false; // true while Ctrl+Z / Ctrl+Y re-applies an action, so it is not recorded again
const labDock = initLabDock({
  place: () => { withUnit(mainUnit, () => { setLabPlaced(true); syncLoadBox(); paintMeter(true); }); repaintUi(); refreshEditUi(); },
  remove: () => { withUnit(mainUnit, () => { setLabPlaced(false); boxConnected = false; paintMeter(true); }); repaintUi(); if (!replaying) history.push({ kind: 'delete' }); refreshEditUi(); },
  announce,
  dropAt: (cx, cy) => {
    const hit = floorPointAt(cx, cy);
    if (!hit) return false; // the pointer is above the horizon or far away: keep the machine where it was
    withUnit(mainUnit, () => {
      const fromX = rig.x, fromZ = rig.z, spot = freeSpot(mainUnit, hit.x, hit.z, rig.yaw) ?? { x: fromX, z: fromZ }; // never on top of another machine
      moveRigTo(spot.x, spot.z);
      if (!replaying && (fromX !== spot.x || fromZ !== spot.z)) history.push({ kind: 'move', from: { x: fromX, z: fromZ }, to: { x: spot.x, z: spot.z } });
    });
    refreshEditUi(); setSelected(true);
    return true;
  },
  dropCopy: (cx, cy) => addCopyAt(cx, cy),
  extras: [
  ],
});
$('resetCameraBtn').addEventListener('click', () => { resetCamera(); announce('Camera view reset.'); });
// Settings: camera behaviour radio group, the same setting as the header View button.
const cameraRadios = Array.from(document.querySelectorAll<HTMLButtonElement>('#cameraModeRadios [role="radio"]'));
cameraRadios.forEach((r, i) => {
  r.addEventListener('click', () => { setCameraMode(r.dataset.cameraMode as CameraMode); paintCameraButton(); announce(`Camera mode: ${CAMERA_LABEL[cameraMode]}.`); });
  r.addEventListener('keydown', (event) => {
    const k = event.key;
    if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(k)) return;
    event.preventDefault(); event.stopPropagation();
    const n = cameraRadios.length;
    const next = k === 'Home' ? 0 : k === 'End' ? n - 1 : (i + (k === 'ArrowDown' || k === 'ArrowRight' ? 1 : n - 1)) % n;
    cameraRadios[next].focus(); cameraRadios[next].click();
  });
});
$('motionSetting').textContent = `Follows your system “reduce motion” setting. Currently: ${reduceMotion ? 'reduced motion is ON (no camera inertia or pulsing effects).' : 'normal motion.'}`;

// ---- Machine editing: click to select, drag to move, R to rotate, Delete to bin, Ctrl+Z / Ctrl+Y to undo / redo ----------------
type EditAction =
  | { kind: 'delete' }
  | { kind: 'move'; from: { x: number; z: number }; to: { x: number; z: number } }
  | { kind: 'rotate'; from: number; to: number };
const history = new History<EditAction>();
const ROTATE_STEP = THREE.MathUtils.degToRad(15);
const MOVE_X = 22, MOVE_Z_MIN = -16, MOVE_Z_MAX = 16; // the machine can go almost anywhere on the large lab floor
let selectedUnit: Unit | null = mainUnit; // the first unit starts selected, so its settings are open the first time the Control Room opens
const selState = document.getElementById('selState'), selRotL = document.getElementById('selRotL') as HTMLButtonElement | null, selRotR = document.getElementById('selRotR') as HTMLButtonElement | null;
const selDelete = document.getElementById('selDelete') as HTMLButtonElement | null, undoBtn = document.getElementById('undoBtn') as HTMLButtonElement | null, redoBtn = document.getElementById('redoBtn') as HTMLButtonElement | null;
function refreshEditUi() {
  const sel = selectedUnit !== null && placedU(selectedUnit), mainSel = sel && selectedUnit === mainUnit;
  canvas.dataset.machineSelected = String(mainSel);
  canvas.dataset.selectedUnit = sel ? String(units.indexOf(selectedUnit!)) : '';
  canvas.dataset.rigX = mainUnit.rig.x.toFixed(3); canvas.dataset.rigZ = mainUnit.rig.z.toFixed(3); canvas.dataset.rigYaw = mainUnit.rig.yaw.toFixed(4);
  const live = sel;
  if (selState) selState.textContent = live ? `${unitName(selectedUnit!)} selected.` : !labPlaced ? 'In the Recycle Bin.' : 'Click the machine to select it.';
  for (const b of [selRotL, selRotR, selDelete]) if (b) b.disabled = !live;
  // The settings drawer belongs to the selected machine: it opens under the Library / Arrange row on select and folds away otherwise.
  const drawer = document.getElementById('machineSettings'), hint = document.getElementById('settingsHint');
  if (drawer) { drawer.dataset.open = String(live); drawer.toggleAttribute('inert', !live); drawer.setAttribute('aria-hidden', String(!live)); }
  if (hint) hint.hidden = live || !labPlaced;
  if (undoBtn) undoBtn.disabled = !history.canUndo;
  if (redoBtn) redoBtn.disabled = !history.canRedo;
}
/** Selects a unit (or nothing). The Control Room, the keyboard and the Load Lab always follow the selected unit; with nothing selected they follow the first unit. */
function setSelectedUnit(u: Unit | null) {
  selectedUnit = u && placedU(u) ? u : null;
  switchUi(selectedUnit ?? mainUnit);
  refreshEditUi();
}
function setSelected(value: boolean) { setSelectedUnit(value ? mainUnit : null); }

// Copies: the library card can be dropped on the lab again and again; every drop adds another complete machine (see createUnit).
function floorPointAt(cx: number, cy: number): THREE.Vector3 | null {
  const rect = canvas.getBoundingClientRect();
  mouse.x = ((cx - rect.left) / rect.width) * 2 - 1; mouse.y = -((cy - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(mouse, camera);
  const hit = raycaster.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), -GROUND_TOP_Y), new THREE.Vector3());
  return hit && hit.distanceTo(camera.position) <= 30 ? hit : null;
}
// ---- Footprints: no two units may overlap. A unit's leads (cables and tips) count as part of the space it takes. ----
interface Rect { x: number; z: number; hx: number; hz: number; yaw: number }
const GAP = 0.45; // clear air kept around every unit: like in a real lab, equipment stands next to each other, never against each other
const LOCAL_RECTS: Rect[] = (() => {
  const box = new THREE.Box3().setFromObject(machine), px = machine.position.x, pz = machine.position.z;
  const body: Rect = { x: (box.min.x + box.max.x) / 2 - px, z: (box.min.z + box.max.z) / 2 - pz, hx: (box.max.x - box.min.x) / 2 + GAP, hz: (box.max.z - box.min.z) / 2 + GAP, yaw: 0 };
  const front = box.max.z - pz, z0 = front - 0.5, z1 = Math.max(front, 1.32) + 0.65;
  return [body, { x: 0, z: (z0 + z1) / 2, hx: 3.15, hz: (z1 - z0) / 2, yaw: 0 }]; // second rectangle = the lead zone in front of the unit
})();
function rectsAt(x: number, z: number, yaw: number): Rect[] {
  const c = Math.cos(yaw), s = Math.sin(yaw);
  return LOCAL_RECTS.map((r) => ({ x: x + r.x * c + r.z * s, z: z - r.x * s + r.z * c, hx: r.hx, hz: r.hz, yaw }));
}
function rectsOverlap(a: Rect, b: Rect): boolean { // separating-axis test for two rotated rectangles
  const axes: Array<[number, number]> = [[Math.cos(a.yaw), -Math.sin(a.yaw)], [Math.sin(a.yaw), Math.cos(a.yaw)], [Math.cos(b.yaw), -Math.sin(b.yaw)], [Math.sin(b.yaw), Math.cos(b.yaw)]];
  const ax = (r: Rect): Array<[number, number]> => [[Math.cos(r.yaw), -Math.sin(r.yaw)], [Math.sin(r.yaw), Math.cos(r.yaw)]];
  const aa = ax(a), bb = ax(b), dx = b.x - a.x, dz = b.z - a.z;
  for (const [nx, nz] of axes) {
    const ra = a.hx * Math.abs(nx * aa[0][0] + nz * aa[0][1]) + a.hz * Math.abs(nx * aa[1][0] + nz * aa[1][1]);
    const rb = b.hx * Math.abs(nx * bb[0][0] + nz * bb[0][1]) + b.hz * Math.abs(nx * bb[1][0] + nz * bb[1][1]);
    if (Math.abs(dx * nx + dz * nz) >= ra + rb) return false;
  }
  return true;
}
type Mover = Unit | 'new';
function obstaclesFor(mover: Mover): Rect[] {
  const out: Rect[] = [];
  for (const u of units) {
    if (u === mover || !placedU(u)) continue;
    out.push(...rectsAt(u.rig.x, u.rig.z, u.rig.yaw));
    for (let i = 0; i < 2; i++) { const t = u.tipGroups[i].position; out.push({ x: t.x, z: t.z, hx: 0.5, hz: 0.5, yaw: 0 }); } // the real lead tips: they can be dragged away from the unit
  }
  return out;
}
function poseFree(mover: Mover, x: number, z: number, yaw: number): boolean {
  const mine = rectsAt(x, z, yaw), obs = obstaclesFor(mover);
  return !mine.some((m) => obs.some((o) => rectsOverlap(m, o)));
}
/** True when a wire end at (x, z) would be inside the body of a unit other than the current one. */
function tipInsideOtherUnit(x: number, z: number): boolean {
  for (const u of units) {
    if (u === currentUnit || !placedU(u)) continue;
    const r = rectsAt(u.rig.x, u.rig.z, u.rig.yaw)[0], c = Math.cos(r.yaw), s = Math.sin(r.yaw), dx = x - r.x, dz = z - r.z;
    if (Math.abs(dx * c - dz * s) < r.hx - GAP && Math.abs(dx * s + dz * c) < r.hz - GAP) return true;
  }
  return false;
}
/** The free place nearest to (x, z): the spot itself when it is free, otherwise rings of candidates that grow outwards. */
function freeSpot(mover: Mover, x: number, z: number, yaw: number): { x: number; z: number } | null {
  const cl = (px: number, pz: number) => ({ x: THREE.MathUtils.clamp(px, -MOVE_X, MOVE_X), z: THREE.MathUtils.clamp(pz, MOVE_Z_MIN, MOVE_Z_MAX) });
  const first = cl(x, z);
  if (poseFree(mover, first.x, first.z, yaw)) return first;
  for (let r = 0.5; r <= 44; r += 0.5) {
    const n = Math.max(12, Math.round(r * 8));
    for (let k = 0; k < n; k++) {
      const a = (k / n) * Math.PI * 2, wx = x + Math.cos(a) * r, wz = z + Math.sin(a) * r * 2.2, p = cl(wx, wz); // front/back steps count double, so units line up side by side first
      if (Math.abs(p.x - wx) > 1e-6 || Math.abs(p.z - wz) > 1e-6) continue; // never squeeze against the wall of the lab
      if (poseFree(mover, p.x, p.z, yaw)) return p;
    }
  }
  return null;
}
/** Move from (fx,fz) towards (tx,tz) in small steps and stop at the first contact, then slide along the obstacle: a unit can neither enter another nor jump over it. */
function slideTo(mover: Mover, fx: number, fz: number, tx: number, tz: number, yaw: number): { x: number; z: number } {
  let x = fx, z = fz;
  const steps = Math.max(1, Math.ceil(Math.hypot(tx - fx, tz - fz) / 0.2));
  for (let i = 1; i <= steps; i++) {
    const nx = fx + ((tx - fx) * i) / steps, nz = fz + ((tz - fz) * i) / steps;
    if (poseFree(mover, nx, nz, yaw)) { x = nx; z = nz; } else if (poseFree(mover, nx, z, yaw)) x = nx; else if (poseFree(mover, x, nz, yaw)) z = nz; else break;
  }
  return { x, z };
}
function anyUnitsOverlap(): boolean {
  const all = units.filter(placedU).map((u) => rectsAt(u.rig.x, u.rig.z, u.rig.yaw));
  for (let i = 0; i < all.length; i++) for (let j = i + 1; j < all.length; j++) if (all[i].some((a) => all[j].some((b) => rectsOverlap(a, b)))) return true;
  return false;
}
function addCopyAt(cx: number, cy: number): boolean {
  const hit = floorPointAt(cx, cy);
  if (!hit) return false;
  if (units.length > MAX_COPIES) { announce(`The lab holds ${MAX_COPIES + 1} units at most.`); return true; }
  const spot = freeSpot('new', hit.x, hit.z, 0); // the unit takes the nearest place where no other equipment (or its leads) stands
  if (!spot) { announce('There is no free space left in the lab for another unit.'); return true; }
  const unit = createUnit(spot.x, spot.z);
  setSelectedUnit(unit);
  const moved = Math.hypot(spot.x - hit.x, spot.z - hit.z) > 0.6;
  announce(`Unit ${units.length} placed${moved ? ' on the nearest free space' : ''}. It is a complete machine: its own power switch, AC/DC, output level, leads, sparks and display. Drag to move, R turns it, Delete removes it.`);
  return true;
}
/** Takes a copy out of the lab for good and frees everything it owned (the model's shared geometry and materials stay with the first unit). */
function removeUnit(u: Unit) {
  if (u === mainUnit) return;
  if (selectedUnit === u) setSelectedUnit(null); // the Control Room goes back to the first unit
  activate(uiUnit);
  scene.remove(u.machine, u.sparkPoints, u.boltGroup, ...u.cableMeshes, ...u.tipGroups, u.rimLight, u.warmLight, u.frontFill);
  u.displayTexture.dispose();
  for (const m of [u.rockerMat, u.symbolOnMat, u.symbolOffMat, u.physicalPowerLedMat, u.modeAcMat, u.modeDcMat]) m.dispose();
  u.machine.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh && (m.material as THREE.MeshBasicMaterial).map === u.displayTexture) (m.material as THREE.Material).dispose(); });
  for (const c of u.cableMeshes) c.geometry.dispose();
  for (const t of u.tipGroups) t.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh) m.geometry.dispose(); });
  for (const r of u.tipRings) { r.ringMat.dispose(); r.glowMat.dispose(); }
  u.sparkGeometry.dispose(); u.sparkMaterial.dispose();
  for (const c of [...u.boltGroup.children]) { const l = c as THREE.Line; l.geometry.dispose(); (l.material as THREE.Material).dispose(); }
  units.splice(units.indexOf(u), 1); unitByMachine.delete(u.machine); u.tipTargets.forEach((t) => tipOwner.delete(t));
  updateKeyRig(); refreshEditUi();
}
// Selection ring: a steady dashed ring on the floor around the machine while it is selected. It shrinks away when the selection is cleared.
const selectionRing = new THREE.Group();
selectionRing.visible = false; scene.add(selectionRing);
let ringBuilt = false, ringGrow = 0;
function buildSelectionRing() {
  const size = new THREE.Box3().setFromObject(machine).getSize(new THREE.Vector3());
  const r = Math.max(size.x, size.z) * 0.62;
  const mat = new THREE.MeshBasicMaterial({ color: 0x4be1ac, transparent: true, opacity: 0.95, side: THREE.DoubleSide, depthWrite: false });
  const SEG = 10, GAP = 0.32, arc = (Math.PI * 2) / SEG;
  for (let i = 0; i < SEG; i++) {
    const m = new THREE.Mesh(new THREE.RingGeometry(r * 0.955, r, 20, 1, i * arc, arc * (1 - GAP)), mat);
    m.rotation.x = -Math.PI / 2; selectionRing.add(m);
  }
  ringBuilt = true;
}
function updateSelectionRing(dt: number) {
  const want = selectedUnit && placedU(selectedUnit) ? 1 : 0;
  ringGrow += (want - ringGrow) * Math.min(1, dt * (reduceMotion ? 60 : 9));
  if (ringGrow < 0.01) { selectionRing.visible = false; return; }
  if (!ringBuilt) buildSelectionRing();
  selectionRing.visible = true;
  const at = selectedUnit ? selectedUnit.machine.position : machine.position;
  selectionRing.position.set(at.x, GROUND_TOP_Y + 0.02, at.z);
  selectionRing.scale.setScalar(0.6 + 0.4 * ringGrow);
  selectionRing.children.forEach((c) => { ((c as THREE.Mesh).material as THREE.MeshBasicMaterial).opacity = 0.95 * ringGrow; });
}

function moveRigTo(x: number, z: number) {
  const dx = x - rig.x, dz = z - rig.z;
  rig.x = x; rig.z = z; machine.position.set(x, 0, z); followMachineWithLight();
  for (let i = 0; i < 2; i++) { const t = tipGroups[i].position; setTip(i, t.x + dx, t.y, t.z + dz); }
  if (tipsAtRest) separateWires();
  refreshEditUi();
}
function rotateRigTo(yaw: number) {
  const d = yaw - rig.yaw;
  rig.yaw = yaw; machine.rotation.y = yaw;
  if (tipsAtRest) separateWires();
  else for (let i = 0; i < 2; i++) { const rel = tipGroups[i].position.clone().sub(machine.position); rel.applyAxisAngle(new THREE.Vector3(0, 1, 0), d); setTip(i, machine.position.x + rel.x, tipGroups[i].position.y, machine.position.z + rel.z); }
  refreshEditUi();
}
function rotateBy(step: number) {
  const u = selectedUnit ?? mainUnit;
  if (!placedU(u)) return;
  withUnit(u, () => {
    if (!poseFree(u, rig.x, rig.z, rig.yaw + step)) { announce('No room to turn here. Move the unit away from the other equipment first.'); return; }
    const from = rig.yaw; rotateRigTo(from + step);
    if (u === mainUnit) history.push({ kind: 'rotate', from, to: rig.yaw });
    refreshEditUi();
    announce(u === mainUnit ? `Machine rotated to ${Math.round(THREE.MathUtils.radToDeg(rig.yaw)) % 360}°.` : `${unitName(u)} turned.`);
  });
}
function deleteSelected() {
  const u = selectedUnit;
  if (!u) return;
  if (u !== mainUnit) { removeUnit(u); announce('Unit removed from the lab (copies cannot be undone yet).'); return; }
  if (labPlaced) labDock?.remove('volta');
}
function undo() {
  const a = history.undo();
  if (!a) { announce('Nothing to undo.'); return; }
  replaying = true;
  try {
    withUnit(mainUnit, () => {
      if (a.kind === 'delete') { if (labDock?.restore('volta')) { setSelected(true); announce('Undo: the machine is back in the lab.'); } else announce('Cannot undo: the machine was already placed again or deleted forever.'); }
      else if (a.kind === 'move') { moveRigTo(a.from.x, a.from.z); announce('Undo: move reverted.'); }
      else { rotateRigTo(a.from); announce('Undo: rotation reverted.'); }
    });
  } finally { replaying = false; refreshEditUi(); }
}
function redo() {
  const a = history.redo();
  if (!a) { announce('Nothing to redo.'); return; }
  replaying = true;
  try {
    withUnit(mainUnit, () => {
      if (a.kind === 'delete') { labDock?.remove('volta'); announce('Redo: the machine is in the Recycle Bin again.'); }
      else if (a.kind === 'move') { moveRigTo(a.to.x, a.to.z); announce('Redo: move applied again.'); }
      else { rotateRigTo(a.to); announce('Redo: rotation applied again.'); }
    });
  } finally { replaying = false; refreshEditUi(); }
}
selRotL?.addEventListener('click', () => rotateBy(-ROTATE_STEP));
selRotR?.addEventListener('click', () => rotateBy(ROTATE_STEP));
selDelete?.addEventListener('click', deleteSelected);
undoBtn?.addEventListener('click', undo);
redoBtn?.addEventListener('click', redo);
// Pointer: press on the machine body selects it and, once the pointer has moved, drags it across the bench. A press on empty space deselects (unless it was an orbit drag).
let bodyDrag: { id: number; downX: number; downY: number; kx: number; ky: number; moved: boolean; fromX: number; fromZ: number; lx: number; lz: number; unit: Unit } | null = null;
const dragRight = new THREE.Vector3(), dragForward = new THREE.Vector3();
let emptyDown: { x: number; y: number } | null = null;
function pickBody(): THREE.Intersection | undefined {
  raycaster.setFromCamera(mouse, camera);
  return raycaster.intersectObjects(units.filter(placedU).map((u) => u.machine), true)[0];
}
/** Which unit a hit belongs to. */
function unitOf(hit: THREE.Intersection): Unit {
  for (let o: THREE.Object3D | null = hit.object; o; o = o.parent) { const u = unitByMachine.get(o); if (u) return u; }
  return mainUnit;
}
canvas.addEventListener('pointerdown', (event) => {
  if (event.pointerType === 'mouse' && event.button !== 0) return;
  setMouse(event);
  const grabbed = pickBody();
  if (grabbed) {
    // True 1:1 drag. Sideways: world units per pixel at the distance of the point that was grabbed. Up / down the screen moves the unit
    // towards / away from the camera on the floor, so that is scaled by how steeply the camera looks down at the grab point.
    const unit = unitOf(grabbed);
    const dist = Math.max(0.5, camera.position.distanceTo(grabbed.point));
    const kx = (2 * dist * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2)) / Math.max(1, canvas.clientHeight);
    const sinElev = THREE.MathUtils.clamp(Math.abs(camera.position.y - grabbed.point.y) / dist, 0.22, 1);
    bodyDrag = { id: event.pointerId, downX: event.clientX, downY: event.clientY, kx, ky: kx / sinElev, moved: false, fromX: unit.rig.x, fromZ: unit.rig.z, lx: unit.rig.x, lz: unit.rig.z, unit };
    setSelectedUnit(unit);
    lockPointer(event); // the camera must not orbit while the machine is being held
    canvas.style.cursor = 'grabbing';
  } else emptyDown = { x: event.clientX, y: event.clientY };
}, { capture: true });
canvas.addEventListener('pointermove', (event) => {
  if (bodyDrag && event.pointerId === bodyDrag.id) {
    if (!bodyDrag.moved && Math.hypot(event.clientX - bodyDrag.downX, event.clientY - bodyDrag.downY) > (event.pointerType === 'mouse' ? 5 : 9)) bodyDrag.moved = true;
    if (bodyDrag.moved) {
      camera.updateMatrixWorld();
      dragRight.setFromMatrixColumn(camera.matrixWorld, 0); dragRight.y = 0; dragRight.normalize();
      camera.getWorldDirection(dragForward); dragForward.y = 0; dragForward.normalize();
      const dx = (event.clientX - bodyDrag.downX) * bodyDrag.kx, dy = (event.clientY - bodyDrag.downY) * bodyDrag.ky;
      const nx = THREE.MathUtils.clamp(bodyDrag.fromX + dragRight.x * dx - dragForward.x * dy, -MOVE_X, MOVE_X), nz = THREE.MathUtils.clamp(bodyDrag.fromZ + dragRight.z * dx - dragForward.z * dy, MOVE_Z_MIN, MOVE_Z_MAX);
      const { x: px, z: pz } = slideTo(bodyDrag.unit, bodyDrag.lx, bodyDrag.lz, nx, nz, bodyDrag.unit.rig.yaw); // units never go into each other: the unit stops at contact and slides along it
      bodyDrag.lx = px; bodyDrag.lz = pz;
      withUnit(bodyDrag.unit, () => moveRigTo(px, pz));
      canvas.style.cursor = 'grabbing';
    }
    return;
  }
  if (activeTip < 0 && !activeDial && event.pointerType === 'mouse') {
    setMouse(event);
    if (!hoveringTip && !pickControlAny() && pickBody()) canvas.style.cursor = 'grab'; // the hand: this can be picked up and moved
  }
});
/** After a click or drag on the machine: bring the Control Room up with its settings drawer in view. */
function showMachineSettings() {
  if (!isPanelOpen()) setPanel(true, 'controls', false);
  const drawer = document.getElementById('machineSettings');
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  window.setTimeout(() => drawer?.scrollIntoView({ block: 'nearest', behavior: reduce ? 'auto' : 'smooth' }), 120);
}
function finishBodyPointer(event: PointerEvent) {
  if (bodyDrag && event.pointerId === bodyDrag.id && event.type === 'pointerup') showMachineSettings();
  if (bodyDrag && event.pointerId === bodyDrag.id) {
    const d = bodyDrag; bodyDrag = null; canvas.style.cursor = 'grab'; // still the hand: the pointer is on the machine it just moved
    const r = d.unit.rig;
    if (d.unit !== mainUnit) { if (d.moved && event.type === 'pointercancel') withUnit(d.unit, () => moveRigTo(d.fromX, d.fromZ)); }
    else if (d.moved && event.type === 'pointerup' && (d.fromX !== r.x || d.fromZ !== r.z)) { history.push({ kind: 'move', from: { x: d.fromX, z: d.fromZ }, to: { x: r.x, z: r.z } }); refreshEditUi(); announce('Machine moved. Ctrl+Z undoes it.'); }
    else if (d.moved && event.type === 'pointercancel') withUnit(mainUnit, () => moveRigTo(d.fromX, d.fromZ));
  } else if (emptyDown && event.type === 'pointerup' && Math.hypot(event.clientX - emptyDown.x, event.clientY - emptyDown.y) < 5) setSelected(false);
  emptyDown = null;
}
canvas.addEventListener('pointerup', finishBodyPointer);
canvas.addEventListener('pointercancel', finishBodyPointer);
refreshEditUi();

// Keyboard shortcuts: Space power, arrows voltage, T connect tips, S separate,
// X emergency power-off, M switch AC/DC, R rotate machine (Shift+R the other way), Home reset camera, Delete bin the selected machine,
// Ctrl+Z undo, Ctrl+Y / Ctrl+Shift+Z redo, P panel, ? help.
window.addEventListener('keydown', (event) => {
  if ((event.target as HTMLElement | null)?.closest?.('#workbench')) return; // keys typed inside the Workbench panel never act on the machine (see workbench-ui.ts)
  const typing = (event.target as HTMLElement | null)?.closest?.('input:not([type="range"]),textarea,select,[contenteditable="true"]');
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !typing) { // real-world undo / redo
    const k = event.key.toLowerCase();
    if (k === 'z' && !event.shiftKey) { event.preventDefault(); undo(); return; }
    if (k === 'y' || (k === 'z' && event.shiftKey)) { event.preventDefault(); redo(); return; }
  }
  // Browser / OS shortcuts (Ctrl+P print, Ctrl+X cut, Ctrl+R reload, Cmd+...) must never drive the machine.
  if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
  const target = event.target as HTMLElement;
  // Space and the arrow keys belong to the focused control (button, link, summary, tab, slider) or to a scrolling panel, not to the machine.
  if ((event.key === ' ' || event.key.startsWith('Arrow')) && target.closest?.('input,textarea,button,select,a[href],summary,[role="tab"],[role="radio"],[role="slider"],#controlPanel,#labDock')) return;
  if (event.code === 'Space') { event.preventDefault(); setPower(!isOn); }
  else if (event.key === 'ArrowUp') { event.preventDefault(); setVoltage(targetVoltage + 5); }
  else if (event.key === 'ArrowDown') { event.preventDefault(); setVoltage(targetVoltage - 5); }
  else if (event.key.toLowerCase() === 't') touchWires();
  else if (event.key.toLowerCase() === 's') separateWires();
  else if (event.key.toLowerCase() === 'x') setPower(false);
  else if (event.key.toLowerCase() === 'm') setMode(sourceMode === 'AC' ? 'DC' : 'AC');
  else if (event.key.toLowerCase() === 'r') rotateBy(event.shiftKey ? -ROTATE_STEP : ROTATE_STEP);
  else if (event.key === 'Home') resetCamera();
  else if ((event.key === 'Delete' || event.key === 'Backspace') && !typing) { event.preventDefault(); deleteSelected(); }
  else if (event.key.toLowerCase() === 'p') setPanel(!isPanelOpen());
  else if (event.key === 'Escape') { setPanel(false); setSelected(false); }
  else if (event.key === '?') openHelp();
});

// The top bar can wrap (phones, large text, browser zoom), so its real height drives the layout instead of a fixed number.
const topbarEl = document.querySelector('.topbar') as HTMLElement;
function syncTopbarHeight() { document.documentElement.style.setProperty('--topbar-h', `${Math.ceil(topbarEl.getBoundingClientRect().height)}px`); }
new ResizeObserver(syncTopbarHeight).observe(topbarEl);
syncTopbarHeight();
reducedMotionQuery.addEventListener('change', () => {
  reduceMotion = reducedMotionQuery.matches; canvas.dataset.reducedMotion = String(reduceMotion);
  controls.enableDamping = !reduceMotion;
});

function resize() {
  // Whole-pixel sizes avoid the sub-pixel resampling that makes a canvas look soft.
  const width = Math.max(1, Math.round(sceneWrap.clientWidth));
  const height = Math.max(1, Math.round(sceneWrap.clientHeight));
  renderer.setPixelRatio(renderPixelRatio());
  renderer.setSize(width, height, false);
  camera.aspect = width / height;
  // Narrow viewports widen the vertical FOV so the machine + both cable tips stay in frame.
  const minAspect = 1.45;
  camera.fov = camera.aspect >= minAspect
    ? BASE_FOV
    : Math.min(66, THREE.MathUtils.radToDeg(2 * Math.atan(Math.tan(THREE.MathUtils.degToRad(BASE_FOV / 2)) * minAspect / camera.aspect)));
  camera.updateProjectionMatrix();
  const before = tipRestX;
  updateTipRestX();
  if (Math.abs(tipRestX - before) > 1e-6) for (const u of units) withUnit(u, () => { if (tipsAtRest) { placeTipLocal(0, tipRestX); placeTipLocal(1, tipRestX); } }); // keep untouched tips on screen
}
new ResizeObserver(resize).observe(sceneWrap);
window.addEventListener('resize', resize);
resize();
setVoltage(220);
setPower(false);
setMode('AC');
srStatus.textContent = '';
rocker.rotation.x = rockerTarget;
modeLever.rotation.z = modeLeverTarget;
separateWires();
syncEngineInputs(hasContact());
snap = engine.snapshot();
paintMachineDisplay(snap);

const clock = new THREE.Clock();
let lastHudUpdate = 0;
// Browsers already pause requestAnimationFrame in a hidden tab; this resets the clock on return so the simulation never sees one long frame.
document.addEventListener('visibilitychange', () => { if (!document.hidden) clock.getDelta(); });
/** One frame of ONE unit (its own tips, switches, lights, engine, sparks and screen). The unit is already loaded into the module variables. */
function stepUnit(u: Unit, dt: number, elapsed: number, hudTick: boolean) {
  const isUi = u === uiUnit;
  updateTipVisuals(elapsed);
  const ease = reduceMotion ? 1 : 0; // reduced motion: switches jump to their position instead of easing
  rocker.rotation.x += (rockerTarget - rocker.rotation.x) * Math.max(ease, Math.min(1, dt * 18)); // smooth rocker tilt
  modeLever.rotation.z += (modeLeverTarget - modeLever.rotation.z) * Math.max(ease, Math.min(1, dt * 16)); // smooth AC/DC lever

  // The object remains an enclosed machine; only studio lights and status LEDs move.
  frontFill.intensity = isOn ? 24 + (reduceMotion ? 0 : Math.sin(elapsed * 3.4) * 1.2) : 18;
  rimLight.intensity = isOn ? 20 + (reduceMotion ? 0 : Math.sin(elapsed * 2.7) * 1.4) : 13;
  const contact = hasContact();
  // Single authoritative electrical state: inputs go in, the deterministic engine advances in fixed
  // steps (decoupled from this render loop), and everything below only reads the Snapshot.
  const prevTrip = snap.protection.trip;
  syncEngineInputs(contact);
  engine.advance(dt);
  snap = engine.snapshot();
  if (snap.protection.trip && snap.protection.trip !== prevTrip) {
    announce(`${u === mainUnit ? '' : `${unitName(u)}: `}Protective shutdown: ${snap.protection.message} Turn main power off and on to reset.`);
  }
  const dState = displayState(snap);
  if (isUi) loadLab.refresh(snap, elapsed);
  if (u === mainUnit && meterPlaced) paintMeter();
  const poweredContact = dState === 'short' && snap.output.currentA > 0;
  if (poweredContact && (!previousContact || performance.now() - lastSparkAt > 125)) {
    const mid = exposedTipPosition(0).lerp(exposedTipPosition(1), 0.5).add(new THREE.Vector3(0, 0, 0.08));
    triggerSpark(mid);
  }
  previousContact = contact;
  if (sparkLife > 0) {
    sparkLife -= dt;
    sparkMaterial.opacity = Math.max(0, sparkLife / sparkLifeMax) * (0.28 + sparkIntensity * 0.72);
    const attr = sparkGeometry.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < sparkParticleCount; i++) {
      if (reduceMotion) break; // no drifting particles
      sparkPositions[i * 3] += sparkVelocities[i].x * dt;
      sparkPositions[i * 3 + 1] += sparkVelocities[i].y * dt;
      sparkPositions[i * 3 + 2] += sparkVelocities[i].z * dt;
      sparkVelocities[i].multiplyScalar(0.965);
    }
    attr.needsUpdate = true;
    for (const child of boltGroup.children) {
      const line = child as THREE.Line;
      (line.material as THREE.LineBasicMaterial).opacity = Math.max(0, sparkLife / sparkLifeMax) * (0.3 + 0.7 * sparkIntensity) * (reduceMotion ? 0.8 : 0.62 + Math.random() * 0.38); // reduced motion: steady, no flicker (WCAG 2.3.1/2.3.3)
    }
  } else {
    sparkMaterial.opacity = 0;
    for (const child of boltGroup.children) (child as THREE.Line).visible = false;
  }

  if (hudTick) {
    if (isUi) { // the telemetry panel shows the unit that is selected in the Control Room
    const o = snap.output;
    powerDescription.textContent = outputStageDescription(snap); // from the snapshot, never from the UI's own switch state
    const voltage = o.voltage;
    metricVoltage.textContent = voltage.toFixed(1);
    metricCurrent.textContent = o.currentA.toFixed(2);
    metricPower.textContent = Math.round(o.pRealW).toLocaleString('en-US');
    metricFrequency.textContent = o.freqHz.toFixed(1);
    batteryText.textContent = `${(snap.battery.socFrac * 100).toFixed(1)} % · ${snap.battery.remainingWh.toFixed(0)} Wh`;
    const cv = snap.converter;
    convInputText.textContent = cv.vInV > 0 ? `${cv.iInA.toFixed(2)} A @ ${cv.vInV.toFixed(0)} V` : 'n/a';
    convEffText.textContent = cv.efficiency === null ? 'n/a' : `${(cv.efficiency * 100).toFixed(1)} % · ${cv.lossW.toFixed(1)} W loss`;
    voltageBar.style.width = `${voltage / MAX_VOLTAGE * 100}%`;
    currentBar.style.width = `${Math.min(1, o.currentA / CURRENT_LIMIT_A) * 100}%`;
    powerBar.style.width = `${Math.min(1, o.pRealW / (MAX_VOLTAGE * CURRENT_LIMIT_A)) * 100}%`;
    frequencyBar.style.width = `${o.freqHz / 50 * 100}%`;
    const protectedOff = dState === 'protected';
    const batteryEmpty = dState === 'empty';
    const loadOn = dState === 'load';
    const shortTest = contact && !coordinator.loadConnected; // with a load connected, touching leads is not a short (see ConnectionCoordinator)
    connectionPill.classList.toggle('connected', shortTest || coordinator.loadConnected);
    connectionPill.innerHTML = `<i></i> ${protectedOff ? 'PROTECTED SHUTDOWN' : batteryEmpty ? 'BATTERY EMPTY' : shortTest ? (isOn ? 'SHORT CIRCUIT' : 'CONTACT / OFF') : coordinator.loadConnected ? 'LOAD CONNECTED' : 'OPEN CIRCUIT'}`;
    leadAState.textContent = batteryEmpty ? 'DISABLED' : protectedOff ? 'TRIPPED' : shortTest ? (isOn ? 'SHORT' : 'CONTACT') : isOn ? 'LIVE' : 'READY';
    leadBState.textContent = batteryEmpty ? 'DISABLED' : protectedOff ? 'TRIPPED' : shortTest ? (isOn ? 'SHORT' : 'CONTACT') : 'READY';
    leadAState.classList.toggle('hot', poweredContact); leadBState.classList.toggle('hot', poweredContact);
    arcStatus.classList.toggle('active', poweredContact);
    arcState.textContent = batteryEmpty ? 'EMPTY' : protectedOff ? 'TRIPPED' : poweredContact ? (o.currentLimited ? 'LIMITED' : 'ACTIVE') : shortTest ? 'NO POWER' : 'IDLE';
    const arcNote = $('arcStatus').querySelector('small')!;
    if (protectedOff) {
      arcNote.textContent = `${snap.protection.message ?? 'Protective shutdown latched.'} Turn MAIN POWER off, then on, to reset.`;
    } else if (batteryEmpty) {
      arcNote.textContent = snap.protection.message ?? 'Battery is empty.';
    } else if (poweredContact) {
      arcNote.textContent = `Short circuit · ${o.currentA.toFixed(1)} A ${o.kind === 'ac' ? 'RMS' : 'DC'}${o.currentLimited ? ` (current limit ${CURRENT_LIMIT_A} A; trips in ${TRIP_DELAY_S} s)` : ''} · spark is visual only`;
    } else {
      const lh = snap.load?.health;
      // Causal feedback for an attached load (state + which rating was exceeded); otherwise the usual hint.
      arcNote.textContent = lh && lh.state !== 'normal' && lh.reasons.length
        ? `Load ${lh.state.toUpperCase()} (${lh.tempC.toFixed(0)} °C): ${lh.reasons.join(' ')}`
        : contact ? 'Wire ends touch, but output is OFF.' : 'Bring both exposed cable ends together while power is ON.';
    }
    }
    paintMachineDisplay(snap); // every unit keeps its own screen up to date
  }
}
function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.04);
  const elapsed = clock.elapsedTime;
  controls.update();
  updateSelectionRing(dt);
  const hudTick = elapsed - lastHudUpdate > 0.065;
  if (hudTick) lastHudUpdate = elapsed;
  try { for (const u of units) { activate(u); stepUnit(u, dt, elapsed, hudTick); } } finally { activate(uiUnit); } // every machine runs on its own; the Control Room's unit ends up loaded again
  const pos = camera.position;
  canvas.dataset.cameraPosition = `${pos.x.toFixed(3)},${pos.y.toFixed(3)},${pos.z.toFixed(3)}`; // diagnostic attribute for the browser check (the coordinate overlay was removed)
  canvas.dataset.cameraTarget = `${controls.target.x.toFixed(3)},${controls.target.y.toFixed(3)},${controls.target.z.toFixed(3)}`; // read-only view of the orbit target (used by the browser check)
  renderer.render(scene, camera);
}
animate();

// Engine-level load API (no new UI): lets a later application layer attach a load with an explicit
// electrical specification. Example fixtures are illustrative, not real products.
interface VoltaLabApi {
  engine: Engine;
  snapshot: () => Snapshot;
  attachLoad: (load: Load, reversed?: boolean) => void;
  detachLoad: () => void;
  /** Selects the machine (opens its settings drawer), as clicking it does. */
  selectMachine: () => void;
  extraCount: () => number;
  /** State of unit i (0 = the first unit) read from its own engine and switches, plus setters that act on that unit alone. */
  unit: (i: number) => { snapshot: Snapshot; on: boolean; mode: SourceMode; setpoint: number; tips: number[][]; touching: boolean; selected: boolean; display: string };
  setUnit: (i: number, change: { power?: boolean; mode?: SourceMode; voltage?: number; touch?: boolean; separate?: boolean }) => void;
  dragTip: (i: number, tip: number, x: number, z: number) => number[];
  /** Where a part of unit i is on screen (client pixels): 'power' | 'dial' | 'mode' | 'tip0' | 'tip1' | 'body'. */
  screenOf: (i: number, part: string) => { x: number; y: number };
  unitsOverlap: () => boolean;
  pushExtraTowards: (index: number, x: number, z: number) => { x: number; z: number; overlap: boolean };
  debugBounds: () => unknown;
  extraHasLeads: (index: number) => boolean;
  loads: { resistiveLoad: typeof resistiveLoad; inductiveLoad: typeof inductiveLoad; capacitiveLoad: typeof capacitiveLoad; rlcLoad: typeof rlcLoad; acInputSupplyLoad: typeof acInputSupplyLoad; dcMotorLoad: typeof dcMotorLoad; dcModuleLoad: typeof dcModuleLoad };
}
(window as unknown as { voltaLab: VoltaLabApi }).voltaLab = {
  get engine() { return mainUnit.engine; },
  selectMachine: () => setSelected(true),
  extraCount: () => units.length - 1,
  unit: (i) => {
    const u = units[i];
    return withUnit(u, () => ({ snapshot: engine.snapshot(), on: isOn, mode: sourceMode, setpoint: targetVoltage, tips: tipGroups.map((t) => [t.position.x, t.position.y, t.position.z]), touching: hasContact(), selected: selectedUnit === u, display: canvas.dataset.displayState ?? '' }));
  },
  setUnit: (i, c) => { withUnit(units[i], () => { if (c.mode) setMode(c.mode); if (c.voltage !== undefined) setVoltage(c.voltage); if (c.power !== undefined) setPower(c.power); if (c.touch) touchWires(); if (c.separate) separateWires(); }); repaintUi(); },
  dragTip: (i, tip, x, z) => withUnit(units[i], () => { const p = tipGroups[tip].position, y = p.y; tipsAtRest = false; setTip(tip, x, y, z); return [tipGroups[tip].position.x, tipGroups[tip].position.y, tipGroups[tip].position.z]; }),
  screenOf: (i, part) => {
    const u = units[i], v = new THREE.Vector3();
    u.machine.updateMatrixWorld(true);
    if (part === 'power') u.powerButtonGroup.getWorldPosition(v); else if (part === 'dial') u.dialGroup.getWorldPosition(v); else if (part === 'mode') u.modeGroup.getWorldPosition(v);
    else if (part === 'tip0' || part === 'tip1') { const k = part === 'tip0' ? 0 : 1; u.tipTargets[k].getWorldPosition(v); } else u.machine.localToWorld(v.set(0, 0.2, 0.9));
    v.project(camera);
    const r = canvas.getBoundingClientRect();
    return { x: r.left + (v.x + 1) / 2 * r.width, y: r.top + (1 - v.y) / 2 * r.height };
  },
  unitsOverlap: () => anyUnitsOverlap(),
  pushExtraTowards: (index, x, z) => { const u = units[index + 1]; withUnit(u, () => { const p = slideTo(u, rig.x, rig.z, x, z, rig.yaw); moveRigTo(p.x, p.z); }); return { x: u.rig.x, z: u.rig.z, overlap: anyUnitsOverlap() }; },
  debugBounds: () => { const f = (b: THREE.Box3) => [b.min.x, b.min.z, b.max.x, b.max.z]; return { tips: mainUnit.tipGroups.map((t) => [t.position.x, t.position.y, t.position.z, t.visible]), cables: mainUnit.cableMeshes.map((c) => c.visible), local: LOCAL_RECTS, main: f(new THREE.Box3().setFromObject(mainUnit.machine)), extras: units.slice(1).map((u) => ({ pos: u.machine.position.toArray(), box: f(new THREE.Box3().setFromObject(u.machine)) })) }; },
  extraHasLeads: (index) => { const u = units[index + 1]; return !!u && u.cableMeshes.length === 2 && u.tipGroups.length === 2 && u.cableMeshes.every((c) => c.parent === scene); },
  snapshot: () => mainUnit.engine.snapshot(),
  // Validated at the API boundary: an invalid load throws a RangeError naming the parameter and is NOT attached.
  // Goes through the same coordinator as the Load Lab UI (validation, own frozen copy, refused while the leads touch).
  attachLoad: (load, reversed = false) => {
    withUnit(mainUnit, () => {
      const r = coordinator.connectLoad(load, hasContact(), reversed);
      if (!r.ok) throw new Error(r.reason);
      lastSyncKey = '';
    });
  },
  detachLoad: () => { withUnit(mainUnit, () => { coordinator.disconnectLoad(); lastSyncKey = ''; }); },
  loads: { resistiveLoad, inductiveLoad, capacitiveLoad, rlcLoad, acInputSupplyLoad, dcMotorLoad, dcModuleLoad },
};
