import type { Store } from '../store/repo.ts';
import { localTime } from '../shared/time.ts';
import type { Lang } from '../shared/lang.ts';
import type { Goal, GoalRecord, Capability, Level, RLevel, InboxItem, GuardValues } from '../shared/types.ts';
import { CAPABILITIES } from '../shared/types.ts';

// 战绩与权威（product-design §5.3、§6.3）。字母记到条目所在的目标，小目标的再沿 serves 传到它服务的总目标。
// 点头就是授权（D73）：等级不拦用户对一条具体动作的点头，点了头等级跟着升到那个动作要的那一级；能拦住点头的只有用户自己设的阶段门和紧急停止。
// 降级自动：一次撤销、一次后置条件失败、一次对手复核不过，相关能力降一级（E 不降：接手是正常的反应）。
// 降级的后果不是拒绝用户的 Y，是这类动作下一次端出来之前必须先过对手；L4 降下来就是收回"不问就做"。L4 要用户点头（tools/goals.ts）。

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

export function authorityOf(store: Store, goalId: string | null, capability: Capability): Level {
  const g = goalId ? store.getGoal(goalId) : null;
  return g?.authority[capability] ?? 'L0';
}

// 一个动作要的等级：R1 要 L2，R2、R3 要 L3
export const levelNeeded = (r: RLevel): Level => (r === 'R1' ? 'L2' : 'L3');

// 用户点了头：目标（和它服务的总目标）在这类能力上不够这个动作要的等级，就升到那一级。返回每个被升的目标的一句说明
export function grantOnNod(store: Store, goalId: string | null, capability: Capability, need: Level, why: string, now: string): string[] {
  const notes: string[] = [];
  for (const g of goalAndTops(store, goalId)) {
    const cur = g.authority[capability] ?? 'L0';
    if (levelRank(cur) >= levelRank(need)) continue;
    store.updateGoal(g.id, { authority: { ...g.authority, [capability]: need }, history: [...g.history, { ts: now, by: 'user', patch: { authority: { [capability]: need } }, why }] });
    notes.push(`${g.id} 的 ${capability}：${cur} → ${need}`);
  }
  return notes;
}

export const DOWNGRADE_MEANS = '不拦你点头，这类动作下次端给你之前先过一遍对手复核';

// 降一级。返回每个被降级目标的一句说明；已是 L0 的不动。从 L4 降下来是收回"不问就做"，收件箱留一条说明怎么恢复
export function downgrade(store: Store, goalId: string | null, capability: Capability | null, why: string, now: string): string[] {
  if (!capability) return [];
  const notes: string[] = [];
  const lost: Goal[] = [];
  for (const g of goalAndTops(store, goalId)) {
    const cur = g.authority[capability] ?? 'L0';
    if (cur === 'L0') continue;
    const next = levelDown(cur);
    store.updateGoal(g.id, {
      authority: { ...g.authority, [capability]: next },
      history: [...g.history, { ts: now, by: 'system', patch: { authority: { [capability]: next } }, why }],
    });
    notes.push(`${g.id} 的 ${capability}：${cur} → ${next}${cur === 'L4' ? '（不问就做收回了）' : ''}`, ...propagateAuthority(store, g, now, why).map((n) => `小目标 ${n}`));
    if (cur === 'L4') lost.push(g);
  }
  if (lost.length) noteAutonomyLost(store, lost, capability, goalId, why, now);
  return notes;
}

function noteAutonomyLost(store: Store, goals: Goal[], capability: Capability, goalId: string | null, why: string, now: string): void {
  const item: InboxItem = {
    id: `item-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, type: 'status', goalId, reportId: null, handId: null, status: 'published',
    title: `不问就做收回了：${goals.map((g) => `${g.id} 的 ${capability}`).join('，')}（L4 → L3）`,
    detail: `为什么：${why}\n\n从现在起这类动作每次都等你点头。\n\n要恢复：${goals.map((g) => `antevoro goal authority ${g.id} ${capability} L4`).join('；')}`, source: 'daemon', badges: [], rLevel: null, capability,
    options: null, whyNow: '收回是自动的（一次撤销、一次后置条件失败、一次对手复核不过），你随时可以手动调回', nudge: 1, landing: null, undo: null,
    createdAt: now, publishedAt: now, reaction: null, reactedAt: null, undoneAt: null,
  };
  store.insertItem(item);
}

// 权威上限（product-design §5.3、§8 阶段 II）：守卫里的阶段门，用户设的。所有目标、全部能力的有效等级不超过它；到期自动解除。
// 它是形状类的规则（D57），所以在代码里，不在章程里：目标自己的等级不动，上限一撤就恢复。
export type CeilingGuard = Pick<GuardValues, 'authorityCeiling' | 'authorityCeilingUntil'> & Partial<Pick<GuardValues, 'trustMode'>>;
export interface Ceiling { level: Level; until: string | null }

export function ceilingAt(guard: CeilingGuard | null | undefined, now: Date): Ceiling | null {
  // 全部放开与落地不问都不再按上限截：上限暂停，目标回到自己的等级（上限的值留着，切回自动档就恢复）
  if (guard?.trustMode && guard.trustMode !== 'auto') return null;
  const level = guard?.authorityCeiling;
  if (!level) return null;
  const until = guard.authorityCeilingUntil || null;
  if (until && new Date(until).getTime() <= now.getTime()) return null;
  return { level, until };
}

export const capLevel = (l: Level, c: Ceiling | null): Level => (c && levelRank(l) > levelRank(c.level) ? c.level : l);
export const describeCeiling = (c: Ceiling, lang: Lang = 'zh'): string =>
  lang === 'en'
    ? `Authority ceiling ${c.level} (${c.until ? `lifts ${localTime(c.until)}` : 'until lifted'})`
    : `权威上限 ${c.level}（${c.until ? `到 ${localTime(c.until)} 自动解除` : '直到用户解除'}）`;

// 一个目标在某类能力上的等级：own 是它自己的，level 是按上限截过的（自动落地看这个）。没挂目标的按默认总目标算
export interface LevelView { goalId: string; level: Level; own: Level; ceiling: Ceiling | null }
export function levelFor(store: Store, goalId: string | null, capability: Capability, guard?: CeilingGuard | null, now: Date = new Date()): LevelView {
  const id = goalId ?? DEFAULT_GOAL;
  const own = store.getGoal(id)?.authority[capability] ?? 'L0';
  const ceiling = ceilingAt(guard, now);
  return { goalId: id, level: capLevel(own, ceiling), own, ceiling };
}

// 能拦住用户自己点头的只有他自己设的阶段门：上限够不着这个动作要的等级，点了头也不落地
export function ceilingBlocks(guard: CeilingGuard | null | undefined, need: Level, now: Date = new Date()): Ceiling | null {
  const c = ceilingAt(guard, now);
  return c && levelRank(c.level) < levelRank(need) ? c : null;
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

// 这几个总目标在每类能力上的最低等级：小目标的等级不高于它
export function lowestAuthority(tops: Goal[]): Goal['authority'] {
  return Object.fromEntries(CAPABILITIES.map((c) => [c, LEVELS[Math.min(...tops.map((t) => levelRank(t.authority[c] ?? 'L0')))]!])) as Goal['authority'];
}

// 总目标的等级变了，服务于它的小目标在变了的那几类上跟着变（小目标的等级是继承来的上限，不是自己挣的）。
// 升：跟到各自总目标的最低值，归档的不动。降：压到不高于总目标，归档的也压，重新打开时不带着旧等级回来
export function propagateAuthority(store: Store, before: Goal, now: string, why: string): string[] {
  const top = store.getGoal(before.id);
  if (!top || top.kind !== 'top') return [];
  const diff = (a: Goal['authority'], b: Goal['authority'], c: Capability): number => levelRank(a[c] ?? 'L0') - levelRank(b[c] ?? 'L0');
  const moved = CAPABILITIES.filter((c) => diff(top.authority, before.authority, c) !== 0);
  const notes: string[] = [];
  for (const g of moved.length ? store.listGoals({ kind: 'small' }) : []) {
    if (!g.serves.includes(top.id)) continue;
    const closed = g.state === 'archived' || g.state === 'done';
    const limit = lowestAuthority(goalAndTops(store, g.id).slice(1));
    const follow = moved.filter((c) => (diff(top.authority, before.authority, c) > 0 ? !closed && diff(g.authority, limit, c) < 0 : diff(g.authority, limit, c) > 0));
    if (!follow.length) continue;
    const patch = Object.fromEntries(follow.map((c) => [c, limit[c]]));
    store.updateGoal(g.id, { authority: { ...g.authority, ...patch }, history: [...g.history, { ts: now, by: 'system', patch: { authority: patch }, why: `随总目标 ${top.id}：${why}` }] });
    notes.push(`${g.id}：${follow.map((c) => `${c} ${g.authority[c] ?? 'L0'} → ${limit[c]}`).join('，')}`);
  }
  return notes;
}
