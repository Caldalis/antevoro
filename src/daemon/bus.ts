import type { Signal } from '../shared/types.ts';

export class SignalBus {
  private queue: Signal[] = [];
  private listeners: Array<(s: Signal) => void> = [];

  emit(signal: Signal): void {
    this.queue.push(signal);
    for (const fn of this.listeners) {
      fn(signal);
    }
  }

  size(): number { return this.queue.length; }

  drain(): Signal[] {
    const all = this.queue.slice();
    this.queue = [];
    return all;
  }

  subscribe(fn: (s: Signal) => void): () => void {
    this.listeners.push(fn);
    return () => {
      const idx = this.listeners.indexOf(fn);
      if (idx >= 0) this.listeners.splice(idx, 1);
    };
  }
}
