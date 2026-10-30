import type { Store } from '../store/repo.ts';
import { localTime } from '../shared/time.ts';
import type { Goal, GoalRecord, Capability, Level, InboxItem, GuardValues } from '../shared/types.ts';
import { CAPABILITIES } from '../shared/types.ts';

// 战绩与权威（product-design §5.3、§6.3）。字母记到条目所在的目标，小目标的再沿 serves 传到它服务的总目标。
// 降级自动：一次撤销、一次 E、一次后置条件失败、一次对手复核不过，相关能力降一级。升级要用户点头（tools/goals.ts）。

export type RecordKey = keyof GoalRecord;
const LEVELS: Level[] = ['L0', 'L1', 'L2', 'L3', 'L4'];
export const DEFAULT_GOAL = 'goal-help';

// 没挂目标的条目归默认总目标"帮助我"（D52）：战绩、降级、权威校验都按它算
export function goalAndTops(store: Store, goalId: string | null): Goal[] {
  const g = store.getGoal(goalId ?? DEFAULT_GOAL);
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

// 降一级。返回每个被降级目标的一句说明；已是 L0 的不动。收件箱留一条说明怎么恢复（product-design §5.3）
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
  if (notes.length) noteDowngrade(store, notes, capability, goalId, why, now);
  return notes;
}

function noteDowngrade(store: Store, notes: string[], capability: Capability, goalId: string | null, why: string, now: string): void {
  const restore = goalAndTops(store, goalId).map((g) => `antevoro goal authority ${g.id} ${capability} ${levelUp(g.authority[capability] ?? 'L0')}`).join('；');
  const item: InboxItem = {
    id: `item-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, type: 'status', goalId, reportId: null, handId: null, status: 'published',
    title: `权威降级：${notes.join('，')}`, detail: `为什么：${why}\n\n${LEVEL_MEANING}\n\n要调回去：${restore}`, source: 'daemon', badges: [], rLevel: null, capability,
    options: null, whyNow: '降级是自动的（一次 E、一次撤销、一次后置条件失败），你随时可以手动调回', nudge: 1, landing: null, undo: null,
    createdAt: now, publishedAt: now, reaction: null, reactedAt: null, undoneAt: null,
  };
  store.insertItem(item);
}

export const LEVEL_MEANING = 'L0 只看；L1 只建议（发现、候选目标）；L2 在 worktree 里准备好等你点头；L3 你点头后执行有代价的动作；L4 窄范围的可撤销动作不问就做、做完报告。';

// 权威上限（product-design §5.3、§8 阶段 II）：守卫里的阶段门，用户设的。所有目标、全部能力的有效等级不超过它；到期自动解除。
// 它是形状类的规则（D57），所以在代码里，不在章程里：目标自己的等级不动，上限一撤就恢复。
export type CeilingGuard = Pick<GuardValues, 'authorityCeiling' | 'authorityCeilingUntil'>;
export interface Ceiling { level: Level; until: string | null }

export function ceilingAt(guard: CeilingGuard | null | undefined, now: Date): Ceiling | null {
  const level = guard?.authorityCeiling;
  if (!level) return null;
  const until = guard.authorityCeilingUntil || null;
  if (until && new Date(until).getTime() <= now.getTime()) return null;
  return { level, until };
}

export const capLevel = (l: Level, c: Ceiling | null): Level => (c && levelRank(l) > levelRank(c.level) ? c.level : l);
export const describeCeiling = (c: Ceiling): string => `权威上限 ${c.level}（${c.until ? `到 ${localTime(c.until)} 自动解除` : '直到用户解除'}）`;

// 权威约束（product-design §5.2）：手能不能准备、条目能不能端出来，看目标在那类能力上的等级，再按上限截。没挂目标的按默认总目标算
export interface LevelView { goalId: string; level: Level; own: Level; ceiling: Ceiling | null }
export function levelFor(store: Store, goalId: string | null, capability: Capability, guard?: CeilingGuard | null, now: Date = new Date()): LevelView {
  const id = goalId ?? DEFAULT_GOAL;
  const own = store.getGoal(id)?.authority[capability] ?? 'L0';
  const ceiling = ceilingAt(guard, now);
  return { goalId: id, level: capLevel(own, ceiling), own, ceiling };
}

export function levelDenial(v: LevelView, capability: Capability, need: Level, doing: string): string | null {
  if (levelRank(v.level) >= levelRank(need)) return null;
  if (v.ceiling && levelRank(v.ceiling.level) < levelRank(need)) {
    return `${doing}要 ${capability} 至少 ${need}；守卫的${describeCeiling(v.ceiling)}压着所有目标，这是用户设的阶段门，目标 ${v.goalId} 自己是 ${v.own}。上限解除前申请升级没用；能做的是上限内的事（${v.ceiling.level === 'L0' ? '只看' : v.ceiling.level === 'L1' ? '只读的手、发现、候选目标、记忆、约醒' : LEVEL_MEANING}）`;
  }
  return `${doing}要 ${capability} 至少 ${need}，目标 ${v.goalId} 现在是 ${v.level}（${LEVEL_MEANING}）。等级是用户的字母决定的：E、撤销、后置条件失败各降一级；连续 5 次 Y 你可以提议升级；用户也能手动调（antevoro goal authority ${v.goalId} ${capability} ${need}）`;
}

export function requireLevel(store: Store, goalId: string | null, capability: Capability, need: Level, doing: string, guard?: CeilingGuard | null, now: Date = new Date()): string | null {
  return levelDenial(levelFor(store, goalId, capability, guard, now), capability, need, doing);
}

// L0 到处都是：只能看，连建议都不能发
export function observeOnly(store: Store, goalId: string | null, guard?: CeilingGuard | null, now: Date = new Date()): boolean {
  const g = store.getGoal(goalId ?? DEFAULT_GOAL);
  if (!g) return false;
  const c = ceilingAt(guard, now);
  return CAPABILITIES.every((cap) => capLevel(g.authority[cap] ?? 'L0', c) === 'L0');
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

// 总目标某类能力升了：服务于它的小目标跟着升到各自总目标的最低值（小目标的等级是继承来的上限，不是自己挣的）
export function propagateAuthority(store: Store, topId: string, now: string, why: string): string[] {
  const top = store.getGoal(topId);
  if (!top || top.kind !== 'top') return [];
  const notes: string[] = [];
  for (const g of store.listGoals()) {
    if (g.kind !== 'small' || !g.serves.includes(topId) || g.state === 'archived' || g.state === 'done') continue;
    const tops = g.serves.map((id) => store.getGoal(id)).filter((t): t is Goal => !!t);
    const next = { ...g.authority };
    const changed: string[] = [];
    for (const c of CAPABILITIES) {
      const cap = tops.reduce((m, t) => Math.min(m, levelRank(t.authority[c] ?? 'L0')), 4);
      if (levelRank(g.authority[c] ?? 'L0') < cap) { next[c] = LEVELS[cap]!; changed.push(`${c} ${g.authority[c]} → ${LEVELS[cap]}`); }
    }
    if (!changed.length) continue;
    store.updateGoal(g.id, { authority: next, history: [...g.history, { ts: now, by: 'system', patch: { authority: next }, why: `随总目标 ${topId}：${why}` }] });
    notes.push(`${g.id}：${changed.join('，')}`);
  }
  return notes;
}