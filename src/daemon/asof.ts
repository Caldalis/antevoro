import type { Store } from '../store/repo.ts';
import type { Goal, InboxItem, MemoryEntry, Trigger, WakeRecord } from '../shared/types.ts';
import { goalAndTops } from './record.ts';
import { parseRecipe } from './landing/types.ts';

// 某一刻的库（回放用）：那之后写进来的行不出现，那之后才改的字段退回当时的值；库里没留旧值的只能照现在的给。
// 只盖了读的方法，别经它写；手不在内：原唤醒自己派的手要算到它结束那一刻（replay/dryrun.ts）。中间结果存在里面：现建现用，别长期拿着。

const GOAL_FIELDS = ['state', 'statement', 'hypothesis', 'serves', 'priority', 'roots'] as const;
const LEDGER_ONLY = new Set(['goal.patch', 'guard.set', 'workspace.add', 'hand.grant']);   // 改账本的提议，点了头不进战绩（reactions.ts）
const STILL_AWAKE = { endedWith: null, outcome: null, selfNote: null, tokens: null, durationMs: null, toolCallCount: 0, sleepUntil: null };
const MORE = 10;   // 记忆那时的状态要逐条退回去才知道，检索时没法在库里筛：多取几倍再筛

export function storeAsOf(store: Store, at: string): Store {
  const later = (ts: string | null | undefined): boolean => !!ts && ts > at;
  const upTo = (until?: string): string => (until && until < at ? until : at);
  const wakes = once(() => store.listWakes(100_000).filter((w) => !later(w.ts)).map((w) => (Date.parse(w.ts) + (w.durationMs ?? 0) > Date.parse(at) ? { ...w, ...STILL_AWAKE } : w)));
  const laterNotes = once(() => store.listEpisodes({ since: at, kinds: ['system'], limit: 100_000 }).filter((e) => later(e.ts)));
  const laterDrops = once(() => new Set(laterNotes().filter((e) => e.text.startsWith('心智撤掉了')).map((e) => e.refId)));
  // 那之后才记进战绩的点头、否决、接手（打印战绩只看这三项）
  const laterMarks = once(() => store.listItems({ status: ['reacted'] }).flatMap((i) => {
    const key = i.reaction === 'auto' ? 'Y' : i.reaction;
    if (i.type !== 'decide' || !later(i.reactedAt) || (key !== 'Y' && key !== 'N' && key !== 'E')) return [];
    if (key === 'Y' && LEDGER_ONLY.has(parseRecipe(i.landing)?.kind ?? '')) return [];
    return goalAndTops(store, i.goalId).map((g) => ({ goalId: g.id, key: key as 'Y' | 'N' | 'E' }));
  }));

  const memory = (m: MemoryEntry): MemoryEntry | null => {
    const status = statusAsOf(store, m, at);
    if (!status) return null;
    return { ...m, status, verifiedAt: later(m.verifiedAt) ? null : m.verifiedAt, ...(status === 'active' ? { supersededBy: null, archivedAt: null, archivedWhy: null } : {}) };
  };

  const goal = (g: Goal): Goal | null => {
    if (later(g.createdAt)) return null;
    const history = g.history.filter((h) => !later(h.ts));
    const out: Goal = { ...g, history, record: { ...g.record } };
    for (const k of GOAL_FIELDS) {
      if (!g.history.some((h) => later(h.ts) && k in h.patch)) continue;
      const was = history.findLast((h) => k in h.patch);
      if (was) Object.assign(out, { [k]: was.patch[k] });
    }
    for (const m of laterMarks()) if (m.goalId === g.id) out.record[m.key] = Math.max(0, out.record[m.key] - 1);
    return out;
  };

  const item = (i: InboxItem): InboxItem | null => {
    if (later(i.createdAt)) return null;
    const stillOpen = later(i.reactedAt) || (i.status === 'dropped' && laterDrops().has(i.id));
    return { ...i, seenAt: later(i.seenAt) ? null : i.seenAt, undoneAt: later(i.undoneAt) ? null : i.undoneAt, ...(stillOpen ? { status: 'published' as const, reaction: null, reactedAt: null, undo: null } : {}) };
  };

  const trigger = (t: Trigger): Trigger | null => {
    if (later(t.createdAt)) return null;
    const out = { ...t };
    // 取消、脚本坏了自动禁用都记进经历；之后还响过的当时当然没禁用
    if (t.state === 'disabled' && (later(t.lastFiredAt) || laterNotes().some((e) => e.refId === t.id))) out.state = 'active';
    if (later(t.lastFiredAt)) {
      // 唤醒原因的写法见 triggers.ts；系统触发器的说明改过措辞，只认冒号前的名字
      const name = t.by === 'system' ? t.why.split(/[：:]/)[0]! : `${t.why}（`;
      const fired = wakes().filter((w) => reasonsOf(w).some((r) => r.startsWith(name)));
      out.fires = Math.max(0, Math.min(fired.length, t.fires - 1));
      out.lastFiredAt = fired[0]?.ts ?? null;
    }
    return out;
  };

  return Object.assign(Object.create(store) as Store, {
    getMemory: (id) => one(store.getMemory(id), memory),
    listMemory: ({ status, limit, ...rest } = {}) => all(store.listMemory(rest), memory).filter((m) => !status || status.includes(m.status)).slice(0, limit || undefined),
    searchMemory: (q, limit, { status, ...rest } = {}) => store.searchMemory(q, limit * MORE, { ...rest, until: upTo(rest.until) })
      .filter((r) => { const m = one(store.getMemory(r.id), memory); return !!m && (!status || status.includes(m.status)); }).slice(0, limit),

    getGoal: (id) => one(store.getGoal(id), goal),
    listGoals: ({ state, kind } = {}) => all(store.listGoals(kind ? { kind } : {}), goal).filter((g) => !state || g.state === state),

    getItem: (id) => one(store.getItem(id), item),
    listItems: ({ status } = {}) => all(store.listItems(), item).filter((i) => !status || status.includes(i.status)),

    getEpisode: (id) => one(store.getEpisode(id), (e) => (later(e.ts) ? null : e)),
    listEpisodes: (f = {}) => store.listEpisodes({ ...f, until: upTo(f.until) }),
    listUserEpisodes: (since, until) => store.listUserEpisodes(since, upTo(until)),
    searchEpisodes: (q, limit, f = {}) => store.searchEpisodes(q, limit, { ...f, until: upTo(f.until) }),

    getWake: (id) => wakes().find((w) => w.id === id) ?? null,
    listWakes: (limit) => wakes().slice(0, limit),
    listToolCalls: (wakeId) => store.listToolCalls(wakeId).filter((c) => !later(c.ts)),
    listAttention: (limit) => store.listAttention(200_000).filter((a) => !later(a.ts)).slice(0, limit)
      .map((a) => (a.reactedAfterMs !== null && Date.parse(a.ts) + a.reactedAfterMs > Date.parse(at) ? { ...a, reactedAfterMs: null } : a)),

    listTriggers: ({ state, goalId } = {}) => all(store.listTriggers(goalId ? { goalId } : {}), trigger).filter((t) => !state || t.state === state),
    signalVocabulary: (since) => store.signalVocabulary(since, at),
    recentSignals: (type, since, limit) => store.recentSignals(type, since, limit, at),
  } satisfies Partial<Store>);
}

// 一条记忆在某一刻的状态：那时还没记的不存在；之后才被取代或归档的那时还活着
function statusAsOf(store: Store, m: MemoryEntry, at: string): MemoryEntry['status'] | null {
  if (m.createdAt > at) return null;
  if (m.status === 'archived' && (m.archivedAt ?? '') <= at) return 'archived';
  const next = m.supersededBy ? store.getMemory(m.supersededBy) : null;
  if (next ? next.createdAt <= at : m.status === 'superseded') return 'superseded';
  return 'active';
}

const reasonsOf = (w: WakeRecord): string[] => (Array.isArray(w.reason) ? w.reason.map(String) : [String(w.reason ?? '')]);

const one = <T>(row: T | null, f: (row: T) => T | null): T | null => (row === null ? null : f(row));
const all = <T>(rows: T[], f: (row: T) => T | null): T[] => rows.flatMap((r) => f(r) ?? []);

function once<T>(make: () => T): () => T {
  let box: [T] | null = null;
  return () => (box ??= [make()])[0];
}
