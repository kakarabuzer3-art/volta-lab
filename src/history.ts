// Undo / redo stack (pure logic, no DOM, no Three.js). Real-world rule: a new action clears the redo branch.
export class History<A> {
  private readonly past: A[] = [];
  private future: A[] = [];
  private readonly limit: number;
  constructor(limit = 100) { this.limit = limit; }
  /** Record something that was just done. Clears everything that could be redone. */
  push(action: A): void {
    this.past.push(action);
    if (this.past.length > this.limit) this.past.shift();
    this.future = [];
  }
  get canUndo(): boolean { return this.past.length > 0; }
  get canRedo(): boolean { return this.future.length > 0; }
  /** Look at the action Ctrl+Z would reverse, without changing anything. */
  peekUndo(): A | undefined { return this.past[this.past.length - 1]; }
  peekRedo(): A | undefined { return this.future[this.future.length - 1]; }
  /** Move the last done action to the redo side and return it (the caller reverses it). */
  undo(): A | undefined { const a = this.past.pop(); if (a !== undefined) this.future.push(a); return a; }
  /** Move the last undone action back to the done side and return it (the caller re-applies it). */
  redo(): A | undefined { const a = this.future.pop(); if (a !== undefined) this.past.push(a); return a; }
  clear(): void { this.past.length = 0; this.future = []; }
}
