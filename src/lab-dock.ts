import { attachGripDrag } from './drag-drop.ts';

// Equipment tray + Recycle Bin (DOM only). It owns the tray / bin state; the 3D side is done by callbacks, so this file never touches Three.js
// or the simulator. Every drag has a keyboard path: the Place / Remove buttons do exactly what the drops do.
//
// Items: the Volta V-415 unit (starts on the bench; static markup in index.html) plus "extra" bench items given by the caller (they start in the tray).
// "Remove" (button, or dragging an on-bench chip onto the bin) moves an item to the Recycle Bin. From the bin it can be restored or deleted forever.
// Each tray card always offers a fresh copy; placing one clears that item from the bin.

export interface ExtraItem {
  readonly id: string;
  readonly name: string;
  readonly hint: string;
  readonly place: () => void;
  readonly remove: () => void;
}

export interface LabDockHooks {
  /** Show the Volta unit in the lab. */
  readonly place: () => void;
  /** Hide the Volta unit (power off, load disconnected) before it goes to the bin. */
  readonly remove: () => void;
  /** Place or move the Volta unit to the spot under the pointer (client pixels). Returns true when it handled the drop. */
  readonly dropAt?: (clientX: number, clientY: number) => boolean;
  /** Add another (static) copy of the unit at the spot under the pointer. Returns true when it handled the drop. */
  readonly dropCopy?: (clientX: number, clientY: number) => boolean;
  readonly announce: (text: string) => void;
  readonly extras?: readonly ExtraItem[];
}

export interface LabDock {
  readonly isPlaced: (id?: string) => boolean;
  readonly isBinned: (id?: string) => boolean;
  /** Move an item from the bench to the Recycle Bin (same as the Remove button). */
  readonly remove: (id?: string) => void;
  /** Bring an item back from the bin (undo of a delete). Returns false when it is not in the bin any more (deleted forever or never removed). */
  readonly restore: (id?: string) => boolean;
}

const UNIT_ID = 'volta';
const UNIT_NAME = 'Volta V-415 Power Unit';
const GRIP_SVG = '<svg viewBox="0 0 24 24"><circle cx="9" cy="6" r="1.4"/><circle cx="15" cy="6" r="1.4"/><circle cx="9" cy="12" r="1.4"/><circle cx="15" cy="12" r="1.4"/><circle cx="9" cy="18" r="1.4"/><circle cx="15" cy="18" r="1.4"/></svg>';


// Small front-view drawings shown on the library cards (the "design structure" of each machine).
const ART: Record<string, string> = {
  volta: '<svg viewBox="0 0 96 64"><path class="a-line" d="M36 14v-6a12 12 0 0 1 24 0v6"/><rect class="a-body" x="8" y="14" width="80" height="38" rx="5"/><rect class="a-lcd" x="13" y="19" width="38" height="14" rx="2"/><path class="a-lcdline" d="M16 29h14M16 24h22"/><rect class="a-sw" x="58" y="19" width="12" height="8" rx="1.5"/><circle class="a-led" cx="76" cy="23" r="2"/><circle class="a-dial" cx="64" cy="39" r="6"/><path class="a-line" d="M64 39v-4"/><circle class="a-dial" cx="28" cy="42" r="5"/><circle class="a-red" cx="40" cy="46" r="3"/><circle class="a-blk" cx="50" cy="46" r="3"/><rect class="a-foot" x="12" y="52" width="10" height="3" rx="1"/><rect class="a-foot" x="74" y="52" width="10" height="3" rx="1"/></svg>',
  meter: '<svg viewBox="0 0 96 64"><rect class="a-body" x="26" y="4" width="44" height="56" rx="6"/><rect class="a-lcd" x="31" y="9" width="34" height="14" rx="2"/><path class="a-lcdline" d="M35 17h18"/><circle class="a-dial" cx="48" cy="38" r="8"/><path class="a-line" d="M48 38l4-5"/><circle class="a-red" cx="38" cy="54" r="2.6"/><circle class="a-blk" cx="48" cy="54" r="2.6"/><circle class="a-blk" cx="58" cy="54" r="2.6"/></svg>',
  loadbox: '<svg viewBox="0 0 96 64"><rect class="a-body" x="10" y="12" width="76" height="40" rx="5"/><path class="a-line" d="M20 32h10l3-9 6 18 6-18 6 18 6-18 3 9h12"/><circle class="a-red" cx="24" cy="46" r="3"/><circle class="a-blk" cx="72" cy="46" r="3"/></svg>',
};

export function initLabDock(hooks: LabDockHooks): LabDock | null {
  const el = <T extends HTMLElement>(id: string): T | null => document.getElementById(id) as T | null;
  const dock = el('labDock'), sceneWrap = el('sceneWrap'), binBtn = el<HTMLButtonElement>('binBtn'), binPanel = el('binPanel');
  const placeBtn = el<HTMLButtonElement>('dockPlaceBtn'), removeBtn = el<HTMLButtonElement>('dockRemoveBtn'), inLabRow = el('dockInLab');
  const binCount = el('binCount'), binEmpty = el('binEmpty'), binItem = el('binItem'), restoreBtn = el<HTMLButtonElement>('binRestoreBtn'), deleteBtn = el<HTMLButtonElement>('binDeleteBtn');
  const msg = el('dockMsg'), libCard = el('dockLibrary'), extraHost = el('dockExtras'), benchHost = el('dockBenchExtras'), binExtraHost = el('binExtras');
  if (!dock || !sceneWrap || !binBtn || !binPanel || !placeBtn || !removeBtn || !inLabRow || !binCount || !binEmpty || !binItem || !restoreBtn || !deleteBtn || !msg || !libCard || !extraHost || !benchHost || !binExtraHost) return null;

  const voltaArt = el('dockLibrary')?.querySelector<HTMLElement>('.lib-art'); if (voltaArt && !voltaArt.querySelector('img')) voltaArt.innerHTML = ART.volta; // the card normally carries a real render of the machine
  const binClose = el<HTMLButtonElement>('binCloseBtn');

  type ItemState = { placed: boolean; binned: boolean };
  const extras = hooks.extras ?? [];
  const state = new Map<string, ItemState>([[UNIT_ID, { placed: true, binned: false }]]);
  for (const x of extras) state.set(x.id, { placed: false, binned: false });
  const st = (id: string): ItemState => state.get(id) as ItemState;
  const nameOf = (id: string): string => (id === UNIT_ID ? UNIT_NAME : extras.find((x) => x.id === id)?.name ?? id);
  const binnedCount = (): number => { let n = 0; for (const s of state.values()) if (s.binned) n++; return n; };
  const say = (text: string): void => { msg.textContent = text; hooks.announce(text); };

  // Extra tray rows and bin rows are built once, then shown / hidden by paint().
  const rows = new Map<string, { lib: HTMLElement; inLab: HTMLElement; placeB: HTMLButtonElement; binRow: HTMLElement }>();
  for (const x of extras) {
    const lib = document.createElement('div'); lib.className = 'dock-item lib-card dock-grip-in'; lib.dataset.extra = x.id; lib.dataset.item = x.id; lib.title = 'Drag into the lab';
    lib.innerHTML = `<span class="lib-art" aria-hidden="true">${ART[x.id] ?? ''}</span><span class="dock-name"><b></b><small></small></span>`;
    (lib.querySelector('b') as HTMLElement).textContent = x.name; (lib.querySelector('small') as HTMLElement).textContent = x.hint;
    const placeB = document.createElement('button'); placeB.type = 'button'; placeB.className = 'dock-btn'; placeB.id = `dockPlace-${x.id}`; lib.appendChild(placeB);
    const inLab = document.createElement('div'); inLab.className = 'dock-item dock-inlab'; inLab.dataset.extra = x.id;
    inLab.innerHTML = `<span class="dock-grip dock-grip-out" data-item="${x.id}" title="Drag onto the Recycle Bin" aria-hidden="true">${GRIP_SVG}</span><span class="dock-name"><b></b><small>Drag to the bin to remove</small></span>`;
    (inLab.querySelector('b') as HTMLElement).textContent = `${x.name} on the bench`;
    const rm = document.createElement('button'); rm.type = 'button'; rm.className = 'dock-btn'; rm.id = `dockRemove-${x.id}`; rm.textContent = 'Remove'; inLab.appendChild(rm);
    extraHost.append(lib); benchHost.append(inLab);
    const binRow = document.createElement('div'); binRow.className = 'bin-item'; binRow.dataset.extra = x.id;
    binRow.innerHTML = '<span class="bin-name"></span>';
    (binRow.querySelector('.bin-name') as HTMLElement).textContent = x.name;
    const rb = document.createElement('button'); rb.type = 'button'; rb.className = 'dock-btn'; rb.textContent = 'Restore to lab'; rb.id = `binRestore-${x.id}`;
    const db = document.createElement('button'); db.type = 'button'; db.className = 'dock-btn dock-danger'; db.textContent = 'Delete forever'; db.id = `binDelete-${x.id}`;
    binRow.append(rb, db); binExtraHost.appendChild(binRow);
    placeB.addEventListener('click', () => place(x.id, 'tray'));
    rm.addEventListener('click', () => remove(x.id));
    rb.addEventListener('click', () => { place(x.id, 'bin'); if (binnedCount() === 0) setBinOpen(false); });
    db.addEventListener('click', () => { st(x.id).binned = false; paint(); if (binnedCount() === 0) setBinOpen(false); say(`${x.name} deleted from the bin. Drag a new one from the tray whenever you need it.`); });
    rows.set(x.id, { lib, inLab, placeB, binRow });
  }

  function paint(): void {
    const u = st(UNIT_ID);
    inLabRow!.hidden = !u.placed;
    placeBtn!.disabled = u.placed;
    placeBtn!.textContent = u.placed ? 'In the lab' : 'Place in lab';
    binItem!.hidden = !u.binned;
    for (const x of extras) {
      const s = st(x.id), r = rows.get(x.id) as NonNullable<ReturnType<typeof rows.get>>;
      r.inLab.hidden = !s.placed; r.placeB.disabled = s.placed; r.placeB.textContent = s.placed ? 'In the lab' : 'Place in lab';
      r.lib.classList.toggle('is-used', s.placed); r.binRow.hidden = !s.binned;
    }
    const n = binnedCount();
    binCount!.textContent = String(n);
    binBtn!.setAttribute('aria-label', `Recycle Bin, ${n === 0 ? 'empty' : n === 1 ? '1 item' : `${n} items`}`);
    binBtn!.classList.toggle('has-items', n > 0);
    binEmpty!.hidden = n > 0;
    dock!.dataset.placed = String(u.placed); dock!.dataset.binned = String(u.binned);
  }
  function setBinOpen(open: boolean): void { binPanel!.hidden = !open; binBtn!.setAttribute('aria-expanded', String(open)); }

  function place(id: string, source: 'tray' | 'bin'): void {
    const s = st(id);
    if (s.placed) { say(`${nameOf(id)} is already in the lab. Remove it first to place it again.`); return; }
    if (id === UNIT_ID) hooks.place(); else extras.find((x) => x.id === id)?.place();
    s.placed = true; s.binned = false; paint();
    say(source === 'bin' ? `${nameOf(id)} restored to the lab.` : `${nameOf(id)} placed on the bench.`);
  }
  /** A library card was dropped on the lab at (x, y): place it there, or move it there when it is already on the bench. */
  function dropIn(id: string, x: number, y: number): void {
    if (id !== UNIT_ID || !hooks.dropAt) { place(id, 'tray'); return; }
    if (st(UNIT_ID).placed) { if (hooks.dropCopy) hooks.dropCopy(x, y); return; } // the unit is already on the bench: every further drop adds another unit
    place(UNIT_ID, 'tray');
    if (hooks.dropAt(x, y)) say(`${UNIT_NAME} placed where you dropped it.`);
  }
  function remove(id: string): void {
    const s = st(id);
    if (!s.placed) return;
    if (id === UNIT_ID) hooks.remove(); else extras.find((x) => x.id === id)?.remove();
    s.placed = false; s.binned = true; paint();
    say(`${nameOf(id)} removed. It is in the Recycle Bin; open the bin to restore it.`);
  }

  placeBtn.addEventListener('click', () => place(UNIT_ID, 'tray'));
  removeBtn.addEventListener('click', () => remove(UNIT_ID));
  restoreBtn.addEventListener('click', () => { place(UNIT_ID, 'bin'); if (binnedCount() === 0) setBinOpen(false); });
  deleteBtn.addEventListener('click', () => { st(UNIT_ID).binned = false; paint(); if (binnedCount() === 0) setBinOpen(false); say('Deleted from the bin. Drag a new unit from the tray whenever you need one.'); });
  binBtn.addEventListener('click', () => setBinOpen(binPanel.hidden !== false));
  binClose?.addEventListener('click', () => { setBinOpen(false); binBtn.focus(); });
  dock.addEventListener('keydown', (e) => { if (e.key === 'Escape' && binPanel.hidden === false) { e.stopPropagation(); setBinOpen(false); binBtn.focus(); } });
  // The panel never stays stuck open: a press anywhere outside it (the lab, the Control Room) or Escape closes it.
  document.addEventListener('pointerdown', (e) => { if (binPanel.hidden === false && !dock.contains(e.target as Node)) setBinOpen(false); }, true);
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && binPanel.hidden === false) setBinOpen(false); });

  // Drag a tray card's grip onto the lab to place; drag an "on the bench" chip onto the bin to remove.
  attachGripDrag(document.body, { grip: '.dock-grip-in', idKey: 'item', drop: sceneWrap, label: (id) => `${nameOf(id)}: drop in the lab`, onDrop: (id, x, y) => dropIn(id, x, y) });
  attachGripDrag(dock, { grip: '.dock-grip-out', idKey: 'item', drop: binBtn, label: (id) => `${nameOf(id)}: drop on the bin`, onDrop: (id) => remove(id) });

  paint();
  return {
    isPlaced: (id = UNIT_ID) => state.get(id)?.placed ?? false,
    isBinned: (id = UNIT_ID) => state.get(id)?.binned ?? false,
    remove: (id = UNIT_ID) => { if (state.has(id)) remove(id); },
    restore: (id = UNIT_ID) => {
      if (!state.get(id)?.binned) return false;
      place(id, 'bin'); if (binnedCount() === 0) setBinOpen(false); return true;
    },
  };
}
