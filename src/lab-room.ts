import * as THREE from 'three';

// The laboratory around the power unit: floor, walls, window, shelves, safety board, ceiling lamps and the bench the unit stands on.
// Pure decoration. It imports nothing from the simulator and never reads or writes electrical state.
//
// Design reasoning (ordinary colour / environment design practice, not a clinical claim):
//  - Cool blue-teal walls and a neutral grey bench keep the room calm and low-distraction, so the machine is the only warm, bright subject.
//  - A soft warm window light and a warm lamp above the bench pull the eye to the working area.
//  - Yellow-and-black is used ONLY for hazard marks (floor edge, warning sign), so it keeps its meaning as a danger signal.
//  - Tidy, evenly spaced shelves and a short "safety rules" board read as an orderly, careful workplace.

export interface LabRoomOptions {
  /** Y of the bench top; the machine's feet touch it. */
  readonly benchTopY: number;
  readonly benchWidth: number;
  readonly benchDepth: number;
  readonly benchCenterZ: number;
  readonly maxAnisotropy: number;
  /** Clean view: keep only the floor (level with the bench) and the lights; no walls, window, shelves, board, cabinet or ceiling. */
  readonly clear?: boolean;
}

function canvasTexture(w: number, h: number, draw: (ctx: CanvasRenderingContext2D) => void, anisotropy: number): THREE.CanvasTexture {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  draw(c.getContext('2d')!);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = anisotropy;
  return t;
}

function wrapText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, maxW: number, lineH: number): number {
  const words = text.split(' '); let line = '';
  for (const w of words) {
    const test = line ? `${line} ${w}` : w;
    if (ctx.measureText(test).width > maxW && line) { ctx.fillText(line, x, y); line = w; y += lineH; } else line = test;
  }
  ctx.fillText(line, x, y);
  return y + lineH;
}

export function buildLabRoom(o: LabRoomOptions): THREE.Group {
  const room = new THREE.Group(); room.name = 'labRoom';
  const std = (color: string, metalness = 0.05, roughness = 0.85, emissive?: string, ei = 0) =>
    new THREE.MeshStandardMaterial({ color, metalness, roughness, ...(emissive ? { emissive, emissiveIntensity: ei } : {}) });
  const FLOOR_Y = o.benchTopY - 3.0;
  const WALL_Z = -6.2, SIDE_X = 13, CEIL_Y = 6.4;
  const wallH = CEIL_Y - FLOOR_Y, wallMidY = (CEIL_Y + FLOOR_Y) / 2;

  // Floor: large epoxy tiles with faint joints.
  const floorTex = canvasTexture(256, 256, (ctx) => {
    ctx.fillStyle = '#34414c'; ctx.fillRect(0, 0, 256, 256);
    ctx.strokeStyle = '#27323b'; ctx.lineWidth = 4; ctx.strokeRect(0, 0, 256, 256);
  }, o.maxAnisotropy);
  floorTex.wrapS = floorTex.wrapT = THREE.RepeatWrapping; floorTex.repeat.set(80, 64);
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(160, 128), new THREE.MeshStandardMaterial({ map: floorTex, roughness: 0.55, metalness: 0.08 }));
  floor.rotation.x = -Math.PI / 2; floor.position.set(0, FLOOR_Y, -2); floor.receiveShadow = true;
  room.add(floor);

  // Hazard edge painted on the floor in front of the bench: keep-clear zone.
  const hazard = new THREE.Mesh(new THREE.PlaneGeometry(o.benchWidth, 0.34), new THREE.MeshStandardMaterial({
    map: canvasTexture(512, 32, (ctx) => {
      ctx.fillStyle = '#e6b422'; ctx.fillRect(0, 0, 512, 32);
      ctx.fillStyle = '#15181b';
      for (let x = -32; x < 544; x += 48) { ctx.beginPath(); ctx.moveTo(x, 32); ctx.lineTo(x + 24, 32); ctx.lineTo(x + 56, 0); ctx.lineTo(x + 32, 0); ctx.closePath(); ctx.fill(); }
    }, o.maxAnisotropy), roughness: 0.7,
  }));
  hazard.rotation.x = -Math.PI / 2; hazard.position.set(0, FLOOR_Y + 0.004, o.benchCenterZ + o.benchDepth / 2 + 0.9);
  room.add(hazard);

  // Walls: soft blue-teal upper wall, darker lower band (dado) with a thin trim line between them.
  const wallTex = canvasTexture(512, 512, (ctx) => {
    const g = ctx.createLinearGradient(0, 0, 0, 512);
    g.addColorStop(0, '#2c4a5c'); g.addColorStop(0.7, '#355a6d'); g.addColorStop(0.7, '#a9b9c4'); g.addColorStop(0.715, '#a9b9c4'); g.addColorStop(0.715, '#243a47'); g.addColorStop(1, '#1d2f3a');
    ctx.fillStyle = g; ctx.fillRect(0, 0, 512, 512);
    ctx.strokeStyle = 'rgba(255,255,255,0.05)'; ctx.lineWidth = 2;
    for (let x = 0; x <= 512; x += 128) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, 512); ctx.stroke(); }
  }, o.maxAnisotropy);
  wallTex.wrapS = THREE.RepeatWrapping; wallTex.repeat.set(7, 1);
  const wallMat = new THREE.MeshStandardMaterial({ map: wallTex, roughness: 0.9 });
  const back = new THREE.Mesh(new THREE.PlaneGeometry(SIDE_X * 2, wallH), wallMat);
  back.position.set(0, wallMidY, WALL_Z); room.add(back);
  for (const sx of [-1, 1]) {
    const side = new THREE.Mesh(new THREE.PlaneGeometry(40, wallH), wallMat);
    side.rotation.y = -sx * Math.PI / 2; side.position.set(sx * SIDE_X, wallMidY, WALL_Z + 20); room.add(side);
  }
  const ceiling = new THREE.Mesh(new THREE.PlaneGeometry(52, 40), std('#1b2830', 0, 1));
  ceiling.rotation.x = Math.PI / 2; ceiling.position.set(0, CEIL_Y, -2); room.add(ceiling);

  // Window with a soft daylight glow and a warm sill.
  const winX = -5.6, winY = 2.3, winW = 3.0, winH = 2.1;
  const sky = new THREE.Mesh(new THREE.PlaneGeometry(winW, winH), new THREE.MeshBasicMaterial({
    map: canvasTexture(64, 128, (ctx) => { const g = ctx.createLinearGradient(0, 0, 0, 128); g.addColorStop(0, '#6fa8c8'); g.addColorStop(1, '#bcd6e3'); ctx.fillStyle = g; ctx.fillRect(0, 0, 64, 128); }, 1),
  }));
  sky.position.set(winX, winY, WALL_Z + 0.02); room.add(sky);
  const frameMat = std('#9aa6af', 0.2, 0.6);
  const bar = (w: number, h: number, x: number, y: number) => { const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, 0.12), frameMat); m.position.set(winX + x, winY + y, WALL_Z + 0.07); room.add(m); };
  bar(winW + 0.2, 0.1, 0, winH / 2); bar(winW + 0.2, 0.1, 0, -winH / 2); bar(0.1, winH, -winW / 2, 0); bar(0.1, winH, winW / 2, 0); bar(0.06, winH, 0, 0); bar(winW, 0.06, 0, 0);
  const sill = new THREE.Mesh(new THREE.BoxGeometry(winW + 0.5, 0.08, 0.4), std('#b99468', 0.1, 0.6)); sill.position.set(winX, winY - winH / 2 - 0.08, WALL_Z + 0.2); room.add(sill);

  // Safety board: short rules, written for this simulator.
  const boardW = 3.0, boardH = 2.1, boardX = 4.4, boardY = 1.7;
  const board = new THREE.Mesh(new THREE.PlaneGeometry(boardW, boardH), new THREE.MeshStandardMaterial({
    map: canvasTexture(680, 460, (ctx) => {
      ctx.fillStyle = '#f2f5f7'; ctx.fillRect(0, 0, 680, 460);
      ctx.fillStyle = '#1f5f7a'; ctx.fillRect(0, 0, 680, 82);
      ctx.fillStyle = '#ffffff'; ctx.font = '700 40px system-ui, sans-serif'; ctx.fillText('LAB RULES', 28, 56);
      ctx.fillStyle = '#1b2a33'; ctx.font = '500 29px system-ui, sans-serif';
      let y = 132;
      for (const line of ['1. Power OFF before you change the leads.', '2. Never touch the two lead tips together while ON.', '3. Start at a low voltage, then step up.', '4. This is a simulation: real mains is dangerous.']) y = wrapText(ctx, line, 28, y, 624, 36) + 14;
    }, o.maxAnisotropy), color: '#aeb8bf', roughness: 0.9,
  }));
  board.position.set(boardX, boardY, WALL_Z + 0.04); room.add(board);
  const boardFrame = new THREE.Mesh(new THREE.BoxGeometry(boardW + 0.14, boardH + 0.14, 0.05), std('#8b97a0', 0.5, 0.4)); boardFrame.position.set(boardX, boardY, WALL_Z + 0.015); room.add(boardFrame);

  // Warning triangle (yellow/black = hazard only).
  const sign = new THREE.Mesh(new THREE.PlaneGeometry(1.1, 1.1), new THREE.MeshStandardMaterial({
    transparent: true, roughness: 0.6,
    map: canvasTexture(256, 256, (ctx) => {
      ctx.clearRect(0, 0, 256, 256);
      ctx.fillStyle = '#15181b'; ctx.beginPath(); ctx.moveTo(128, 8); ctx.lineTo(248, 226); ctx.lineTo(8, 226); ctx.closePath(); ctx.fill();
      ctx.fillStyle = '#f2c230'; ctx.beginPath(); ctx.moveTo(128, 34); ctx.lineTo(222, 210); ctx.lineTo(34, 210); ctx.closePath(); ctx.fill();
      ctx.fillStyle = '#15181b'; ctx.beginPath(); ctx.moveTo(142, 74); ctx.lineTo(104, 138); ctx.lineTo(128, 138); ctx.lineTo(112, 190); ctx.lineTo(158, 118); ctx.lineTo(132, 118); ctx.closePath(); ctx.fill();
    }, o.maxAnisotropy),
  }));
  sign.position.set(6.7, 2.3, WALL_Z + 0.04); room.add(sign);

  // Shelves with storage boxes and component canisters (decoration).
  const shelfMat = std('#5b6670', 0.4, 0.55);
  const boxColours = ['#3f7f94', '#c98b4a', '#6a8f6b', '#8a6fa3', '#b95d5d'];
  for (const [sx, sy] of [[-9.4, 2.9], [-9.4, 1.3], [9.6, 2.9], [9.6, 1.3]] as const) {
    const plank = new THREE.Mesh(new THREE.BoxGeometry(3.4, 0.08, 0.7), shelfMat); plank.position.set(sx, sy, WALL_Z + 0.4); room.add(plank);
    for (let i = 0; i < 5; i++) {
      const colour = boxColours[(i + Math.round(sy * 3)) % boxColours.length];
      if (i % 2 === 0) { const b = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.36 + (i % 3) * 0.06, 0.5), std(colour, 0.05, 0.7)); b.position.set(sx - 1.4 + i * 0.7, sy + 0.22, WALL_Z + 0.4); room.add(b); }
      else { const c = new THREE.Mesh(new THREE.CylinderGeometry(0.17, 0.17, 0.5, 18), std(colour, 0.35, 0.45)); c.position.set(sx - 1.4 + i * 0.7, sy + 0.29, WALL_Z + 0.4); room.add(c); }
    }
  }

  // Fire extinguisher on the right wall area.
  const ext = new THREE.Group();
  const extBody = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.2, 0.9, 20), std('#b5222b', 0.3, 0.45)); extBody.position.y = 0.45; ext.add(extBody);
  const extHead = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.1, 0.14, 12), std('#2a2f35', 0.6, 0.4)); extHead.position.y = 0.96; ext.add(extHead);
  ext.position.set(11.3, FLOOR_Y, WALL_Z + 0.5); room.add(ext);

  // Bench: cabinet under the bench top, with drawer fronts and a toe-kick, so the unit stands on a real piece of furniture.
  const cabH = o.benchTopY - FLOOR_Y - 0.16;
  const cabinet = new THREE.Mesh(new THREE.BoxGeometry(o.benchWidth - 0.3, cabH, o.benchDepth - 0.3), std('#3b4750', 0.25, 0.6));
  cabinet.position.set(0, FLOOR_Y + cabH / 2, o.benchCenterZ); cabinet.receiveShadow = true; room.add(cabinet);
  const drawerMat = std('#4d5b66', 0.3, 0.5);
  const frontZ = o.benchCenterZ + (o.benchDepth - 0.3) / 2 + 0.012;
  for (let i = 0; i < 5; i++) {
    const dx = -((o.benchWidth - 0.3) / 2) + ((o.benchWidth - 0.3) / 5) * (i + 0.5);
    for (let r = 0; r < 2; r++) {
      const d = new THREE.Mesh(new THREE.BoxGeometry((o.benchWidth - 0.3) / 5 - 0.12, cabH / 2 - 0.2, 0.03), drawerMat);
      d.position.set(dx, FLOOR_Y + 0.2 + cabH / 4 + r * (cabH / 2 - 0.05), frontZ); room.add(d);
      const h = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.04, 0.04), std('#aab4bc', 0.8, 0.3)); h.position.set(dx, d.position.y + 0.1, frontZ + 0.035); room.add(h);
    }
  }

  // Ceiling lamp panels (emissive) plus one soft warm lamp above the bench to draw the eye.
  const panelMat = new THREE.MeshBasicMaterial({ color: '#f4f8fb' });
  for (const lx of [-7, -2.4, 2.4, 7]) { const p = new THREE.Mesh(new THREE.BoxGeometry(3.4, 0.05, 0.7), panelMat); p.position.set(lx, CEIL_Y - 0.03, -1.5); room.add(p); }
  const lampWarm = new THREE.PointLight('#ffd9a8', 14, 14, 2); lampWarm.position.set(0, CEIL_Y - 1.2, 1.2); room.add(lampWarm);
  const lampCool = new THREE.PointLight('#cfe6f5', 10, 18, 2); lampCool.position.set(-5.4, 3, -3.2); room.add(lampCool);
  if (o.clear) {
    for (const c of [...room.children]) if (c !== floor && c !== lampWarm && c !== lampCool) room.remove(c);
    floor.position.y = o.benchTopY - 0.09;
  }
  return room;
}
