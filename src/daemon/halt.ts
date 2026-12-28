import type { Store } from '../store/repo.ts';
import type { SignalBus } from './bus.ts';
import { localTime, humanMs } from '../shared/time.ts';

// 紧急停止（architecture §11 `antevoro stop`）：用户一句话让一切停下，直到 `antevoro resume`。
// 状态记在库里（重启后仍是停的）；停着时：不起任何唤醒、不派手、不自动落地、Y 与 confirm 不执行；撤销、N、E、L 照常。
// 触发器不改状态：靠主循环的门挡住，resume 时什么都不用恢复。

export interface HaltState { at: string; why: string; by: 'user' }
const KEY = 'halted';
export const RESUME_KEY = 'resume';   // 解除时发的 system.started 带着它：和 daemon 重启区分开

export function readHalt(store: Store): HaltState | null {
  const raw = store.getChief(KEY);
  if (!raw) return null;
  try { return JSON.parse(raw) as HaltState; } catch { return null; }
}

export function writeHalt(store: Store, state: HaltState | null): void {
  store.setChief(KEY, state ? JSON.stringify(state) : null);
}

export const HALT_DENIAL = '紧急停止中（antevoro stop）：不执行会碰世界的动作。解除：antevoro resume';

export interface HaltDeps {
  store: Store; bus: SignalBus; log: (l: string) => void;
  chief: { awake: boolean; interrupt(why: string): Promise<void> } | null | undefined;
  hands: { stopAll(why: string): Promise<string[]> } | null | undefined;
  current: HaltState | null;
  state?: HaltState;
}

// 停：打断正在进行的唤醒、停全部在跑的手、状态入库、收件箱一条带「停止」徽章的状态。主循环按 state 挡唤醒，派手与落地按 halted() 挡
export async function halt(d: HaltDeps, why: string): Promise<{ ok: boolean; detail: string; state: HaltState }> {
  const now = new Date();
  if (d.current) return { ok: true, detail: `已经停着了（${localTime(d.current.at)} 起：${d.current.why}）。解除：antevoro resume`, state: d.current };
  const state: HaltState = d.state ?? { at: now.toISOString(), why: why || '用户没说原因', by: 'user' };
  writeHalt(d.store, state);
  const chiefWas = d.chief?.awake ?? false;
  if (chiefWas) await d.chief!.interrupt('用户紧急停止');
  const stopped = d.hands ? await d.hands.stopAll(`用户紧急停止${why ? `：${why}` : ''}`) : [];
  d.store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: null, text: `用户紧急停止：${state.why}。停掉 ${stopped.length} 只手${chiefWas ? '，打断了正在进行的唤醒' : ''}；此后不唤醒、不派手、不落地，直到 antevoro resume`, meta: { halt: true } });
  d.store.insertItem({
    id: `item-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, type: 'status', goalId: null, reportId: null, handId: null, status: 'published',
    title: `紧急停止中：${state.why.slice(0, 60)}`, detail: `停掉了 ${stopped.length} 只手${stopped.length ? `（${stopped.join('、')}）` : ''}${chiefWas ? '，打断了正在进行的唤醒' : ''}。停着的时候心智不醒、不派手、不自动落地，你点的 Y 也不执行；N、E、L、undo 照常。解除：antevoro resume`,
    source: 'daemon', badges: ['停止'], rLevel: null, capability: null, options: null, whyNow: '你按下了紧急停止', nudge: 1, landing: null, undo: null,
    createdAt: now.toISOString(), publishedAt: now.toISOString(), reaction: null, reactedAt: null, undoneAt: null, adversary: null,
  });
  d.log(`[daemon] HALT: ${state.why}; stopped ${stopped.length} hands${chiefWas ? ', interrupted chief' : ''}`);
  return { ok: true, detail: `已停：停掉 ${stopped.length} 只手${chiefWas ? '，打断了心智' : ''}。此后不唤醒、不派手、不落地；解除用 antevoro resume`, state };
}

// 解除：清状态、撤那条状态条目、发一条 system.started 让心智醒来看停着期间发生了什么
export function resume(d: HaltDeps): { ok: boolean; detail: string } {
  if (!d.current) return { ok: true, detail: '本来就没停' };
  const now = new Date();
  const was = d.current;
  writeHalt(d.store, null);
  for (const i of d.store.listItems({ status: ['published'] })) if (i.type === 'status' && i.badges.includes('停止')) d.store.updateItem(i.id, { status: 'reacted', reaction: 'seen', reactedAt: now.toISOString() });
  const lasted = humanMs(now.getTime() - new Date(was.at).getTime());
  d.store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: null, text: `用户解除了紧急停止（停了 ${lasted}，原因：${was.why}）`, meta: { halt: false } });
  d.bus.emit({ id: `resume-${now.getTime()}`, ts: now.toISOString(), source: 'system', type: 'system.started', key: RESUME_KEY, summary: `用户解除了紧急停止（停了 ${lasted}，原因：${was.why}）。停着期间的信号在"其他信号"里；被停掉的手要重派`, salience: 2 });
  d.log('[daemon] RESUMED');
  return { ok: true, detail: `已解除（停了 ${lasted}）。心智下一拍会醒来看停着期间发生了什么` };
}
