import test from 'node:test';
import assert from 'node:assert/strict';
import { History } from './history.ts';

test('history: undo returns actions newest first and redo replays them in order', () => {
  const h = new History<string>();
  h.push('move'); h.push('rotate'); h.push('delete');
  assert.equal(h.undo(), 'delete'); assert.equal(h.undo(), 'rotate');
  assert.equal(h.redo(), 'rotate'); assert.equal(h.redo(), 'delete');
  assert.equal(h.redo(), undefined);
});
test('history: a new action clears the redo branch (like a real editor)', () => {
  const h = new History<number>();
  h.push(1); h.push(2); h.undo();
  assert.equal(h.canRedo, true);
  h.push(3);
  assert.equal(h.canRedo, false); assert.equal(h.undo(), 3); assert.equal(h.undo(), 1);
});
test('history: empty stack is safe and the limit drops the oldest entry', () => {
  const h = new History<number>(2);
  assert.equal(h.undo(), undefined); assert.equal(h.canUndo, false);
  h.push(1); h.push(2); h.push(3);
  assert.equal(h.undo(), 3); assert.equal(h.undo(), 2); assert.equal(h.undo(), undefined);
});
