// 推给订阅者的事件（architecture-v3 §1.2 的推送口，阶段 IV 桌面壳要）。daemon 内部各处 emit，socket 层按类转给订阅的连接。
// 事件是给壳看的快照与变化，不是指令；库仍是真相，壳重连后拿 status 快照再接着听。

export type EventKind = 'inbox' | 'wake' | 'hands' | 'attention' | 'signal' | 'halt' | 'gui' | 'perception';
export const EVENT_KINDS: readonly EventKind[] = ['inbox', 'wake', 'hands', 'attention', 'signal', 'halt', 'gui', 'perception'];

export interface AntevoroEvent { kind: EventKind; ts: string; data: Record<string, unknown> }

export class Events {
  private listeners = new Set<(e: AntevoroEvent) => void>();
  on(fn: (e: AntevoroEvent) => void): () => void { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; }
  emit(kind: EventKind, data: Record<string, unknown>): void {
    const e: AntevoroEvent = { kind, ts: new Date().toISOString(), data };
    for (const fn of this.listeners) { try { fn(e); } catch { /* 订阅者自己的事 */ } }
  }
}

export const isEventKind = (x: unknown): x is EventKind => typeof x === 'string' && (EVENT_KINDS as readonly string[]).includes(x);
