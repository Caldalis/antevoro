import type { Store } from '../store/repo.ts';
import type { Goal, GoalRecord, Capability, Level } from '../shared/types.ts';

// 战绩与权威（product-design §5.3、§6.3）。字母记到条目所在的目标，小目标的再沿 serves 传到它服务的总目标。
// 降级自动：一次撤销、一次 E、一次后置条件失败、一次对手复核不过，相关能力降一级。升级要用户点头（tools/goals.ts）。

export type RecordKey = keyof GoalRecord;
const LEVELS: Level[] = ['L0', 'L1', 'L2', 'L3', 'L4'];

export function goalAndTops(store: Store, goalId: string | null): Goal[] {
  if (!goalId) return [];
  const g = store.getGoal(goalId);
  if (!g) return [];
  const out = [g];
  if (g.kind === 'small') for (const id of g.serves) { const t = store.getGoal(id); if (t) out.push(t); }
  return out;
}

export function bumpRecord(store: Store, goalId: string | null, key: RecordKey, now: string): void {
  for (const g of goalAndTops(store, goalId)) {
    store.updateGoal(g.id, { record: { ...g.record, [key]: g.record[key] + 1 }, ...(key === 'Y' ? { lastAcceptedAt: now } : {}) });
  }
}

export const levelRank = (l: Level): number => LEVELS.indexOf(l);
export const levelDown = (l: Level): Level => LEVELS[Math.max(0, levelRank(l) - 1)]!;
export const levelUp = (l: Level): Level => LEVELS[Math.min(LEVELS.length - 1, levelRank(l) + 1)]!;

export function authorityOf(store: Store, goalId: string | null, capability: Capability): Level {
  const g = goalId ? store.getGoal(goalId) : null;
  return g?.authority[capability] ?? 'L0';
}

// 返回每个被降级目标的一句说明；已是 L0 的不动
export function downgrade(store: Store, goalId: string | null, capability: Capability | null, why: string, now: string): string[] {
  if (!capability) return [];
  const notes: string[] = [];
  for (const g of goalAndTops(store, goalId)) {
    const cur = g.authority[capability] ?? 'L0';
    if (cur === 'L0') continue;
    const next = levelDown(cur);
    store.updateGoal(g.id, {
      authority: { ...g.authority, [capability]: next },
      history: [...g.history, { ts: now, by: 'system', patch: { authority: { [capability]: next } }, why }],
    });
    notes.push(`${g.id} 的 ${capability}：${cur} → ${next}`);
  }
  return notes;
}

// 一个目标在某类能力上连续被 Y 了几次（期间没有 N/E/undo）：升级提议的依据
export function consecutiveAccepts(store: Store, goalId: string): number {
  const items = store.listItems({ status: ['reacted'] }).filter((i) => i.goalId === goalId && i.type === 'decide' && i.reaction);
  items.sort((a, b) => (b.reactedAt ?? '').localeCompare(a.reactedAt ?? ''));
  let n = 0;
  for (const i of items) {
    if (i.reaction === 'Y' && !i.undoneAt) n++;
    else if (i.reaction === 'Y' && i.undoneAt) break;
    else if (i.reaction === 'N' || i.reaction === 'E') break;
  }
  return n;
}
