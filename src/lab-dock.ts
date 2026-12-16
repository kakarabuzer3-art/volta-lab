import { attachGripDrag } from './drag-drop.ts';

// Equipment tray + Recycle Bin (DOM only). It owns the tray / bin state; the 3D side is done by the two callbacks, so this file never touches Three.js
// or the simulator. Every drag has a keyboard path: the "Place in lab" and "Remove" buttons do exactly what the drops do.
//
// Rules: one Volta V-415 unit exists. "Remove" (button, or dragging the unit chip onto the bin) moves it to the Recycle Bin. From the bin it can be
// restored, or deleted forever. The tray card always offers a fresh unit; placing one empties the bin.

export interface LabDockHooks {
  /** Show the machine in the lab. */
  readonly place: () => void;
  /** Hide the machine (power off, load disconnected) before it goes to the bin. */
  readonly remove: () => void;
  readonly announce: (text: string) => void;
}

export interface LabDock {
  readonly isPlaced: () => boolean;
  readonly isBinned: () => boolean;
}

const UNIT_NAME = 'Volta V-415 Power Unit';

export function initLabDock(hooks: LabDockHooks): LabDock | null {
  const el = <T extends HTMLElement>(id: string): T | null => document.getElementById(id) as T | null;
  const dock = el('labDock'), sceneWrap = el('sceneWrap'), binBtn = el<HTMLButtonElement>('binBtn'), binPanel = el('binPanel');
  const placeBtn = el<HTMLButtonElement>('dockPlaceBtn'), removeBtn = el<HTMLButtonElement>('dockRemoveBtn'), inLabRow = el('dockInLab');
  const binCount = el('binCount'), binEmpty = el('binEmpty'), binItem = el('binItem'), restoreBtn = el<HTMLButtonElement>('binRestoreBtn'), deleteBtn = el<HTMLButtonElement>('binDeleteBtn');
  const msg = el('dockMsg'), libCard = el('dockLibrary');
  if (!dock || !sceneWrap || !binBtn || !binPanel || !placeBtn || !removeBtn || !inLabRow || !binCount || !binEmpty || !binItem || !restoreBtn || !deleteBtn || !msg || !libCard) return null;

  let placed = true, binned = false;
  const say = (text: string): void => { msg.textContent = text; hooks.announce(text); };

  function paint(): void {
    inLabRow!.hidden = !placed;
    placeBtn!.disabled = placed;
    placeBtn!.textContent = placed ? 'In the lab' : 'Place in lab';
    libCard!.classList.toggle('is-used', placed);
    binCount!.textContent = binned ? '1' : '0';
    binBtn!.setAttribute('aria-label', `Recycle Bin, ${binned ? '1 item' : 'empty'}`);
    binBtn!.classList.toggle('has-items', binned);
    binEmpty!.hidden = binned; binItem!.hidden = !binned;
    dock!.dataset.placed = String(placed); dock!.dataset.binned = String(binned);
  }
  function setBinOpen(open: boolean): void { binPanel!.hidden = !open; binBtn!.setAttribute('aria-expanded', String(open)); }

  function place(source: 'tray' | 'bin'): void {
    if (placed) { say('The unit is already in the lab. Remove it first to place it again.'); return; }
    hooks.place(); placed = true; binned = false; paint();
    say(source === 'bin' ? `${UNIT_NAME} restored to the lab.` : `${UNIT_NAME} placed on the bench.`);
  }
  function remove(): void {
    if (!placed) return;
    hooks.remove(); placed = false; binned = true; paint();
    say(`${UNIT_NAME} removed. It is in the Recycle Bin; open the bin to restore it.`);
  }

  placeBtn.addEventListener('click', () => place('tray'));
  removeBtn.addEventListener('click', remove);
  restoreBtn.addEventListener('click', () => { place('bin'); setBinOpen(false); });
  deleteBtn.addEventListener('click', () => { binned = false; paint(); say('Deleted from the bin. Drag a new unit from the tray whenever you need one.'); });
  binBtn.addEventListener('click', () => setBinOpen(binPanel.hidden !== false));
  dock.addEventListener('keydown', (e) => { if (e.key === 'Escape' && binPanel.hidden === false) { e.stopPropagation(); setBinOpen(false); binBtn.focus(); } });

  // Drag the tray card's grip onto the lab to place; drag the "in the lab" chip onto the bin to remove.
  attachGripDrag(dock, { grip: '.dock-grip-in', idKey: 'item', drop: sceneWrap, label: () => `${UNIT_NAME}: drop in the lab`, onDrop: () => place('tray') });
  attachGripDrag(dock, { grip: '.dock-grip-out', idKey: 'item', drop: binBtn, label: () => `${UNIT_NAME}: drop on the bin`, onDrop: remove });

  paint();
  return { isPlaced: () => placed, isBinned: () => binned };
}
