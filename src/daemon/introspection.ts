import type { Store } from '../store/repo.ts';
import type { GuardValues, InboxItem, WakeRecord } from '../shared/types.ts';
import { computeMetrics, madeDecision, type Metrics } from './metrics.ts';
import { IGNORED_AFTER_MS } from './inbox.ts';

// 自省的账（product-design §3.5）：身体把心智自己的指标算成事实放进整理摘要，心智据此调触发器与选档。
// 和 `antevoro metrics` 同一份计算；多出来的是"比上周"、无决定的唤醒按原因分、被无视的条目、用户看收件箱的时段。

export interface Introspection {
  windowDays: number;
  since: string;
  now: Metrics;
  previous: Metrics;
  idleWakes: Array<{ cause: string; count: number }>;          // 没做任何决定的唤醒按原因分
  ignored: Array<{ id: string; type: InboxItem['type']; title: string; tier: number | null; ageHours: number; status: 'open' | 'dropped' }>;
  inboxHours: Array<{ hour: number; reads: number }>;         // 用户几点看收件箱（本地小时）
  reactionHours: Array<{ hour: number; reactions: number }>;
  droppedByGuard: number;                                      // 守卫挡下的唤醒数（安静时段、预算）
  lines: string[];
}


export function introspect(store: Store, now: Date, guard: GuardValues, windowDays = 7): Introspection {
  const nowMs = now.getTime();
  const since = new Date(nowMs - windowDays * 86_400_000).toISOString();
  const prevSince = new Date(nowMs - 2 * windowDays * 86_400_000).toISOString();
  const cur = computeMetrics(store, since, now.toISOString());
  const prev = computeMetrics(store, prevSince, since);

  const wakes = store.listWakes(100_000).filter((w) => w.ts >= since);
  const causes = new Map<string, number>();
  for (const w of wakes) {
    if (madeDecision(store, w.id)) continue;
    const c = wakeCause(w);
    causes.set(c, (causes.get(c) ?? 0) + 1);
  }
  const idleWakes = [...causes.entries()].map(([cause, count]) => ({ cause, count })).sort((a, b) => b.count - a.count || a.cause.localeCompare(b.cause, 'zh'));

  const items = store.listItems().filter((i) => i.type !== 'status' && i.publishedAt);
  const ignored: Introspection['ignored'] = [];
  for (const i of items) {
    const age = nowMs - new Date(i.publishedAt!).getTime();
    const open = i.status === 'published' || i.status === 'pending';
    if (open && age >= IGNORED_AFTER_MS) ignored.push({ id: i.id, type: i.type, title: i.title.slice(0, 50), tier: i.nudge, ageHours: Math.floor(age / 3_600_000), status: 'open' });
    else if (i.status === 'dropped' && i.createdAt >= since && wasIgnored(store, i.id)) ignored.push({ id: i.id, type: i.type, title: i.title.slice(0, 50), tier: i.nudge, ageHours: Math.floor(age / 3_600_000), status: 'dropped' });
  }
  ignored.sort((a, b) => (a.status === b.status ? b.ageHours - a.ageHours : a.status === 'open' ? -1 : 1));   // 还开着的在前：那是还能处理的

  const attention = store.listAttention(100_000).filter((a) => a.ts >= prevSince);
  const inboxHours = histogram(attention.filter((a) => a.inboxReadAt).map((a) => new Date(a.inboxReadAt!)), 'reads');
  const reactionHours = histogram(store.listItems({ status: ['reacted'] }).filter((i) => i.reactedAt && i.reactedAt >= prevSince && i.reaction !== 'seen').map((i) => new Date(i.reactedAt!)), 'reactions');
  const droppedByGuard = store.listEpisodes({ since, kinds: ['system'], limit: 100_000 }).filter((e) => e.text.startsWith('守卫挡下一次唤醒')).length;

  const lines = renderLines({ windowDays, since, now: cur, previous: prev, idleWakes, ignored, inboxHours, reactionHours, droppedByGuard, lines: [] }, guard);
  return { windowDays, since, now: cur, previous: prev, idleWakes, ignored, inboxHours, reactionHours, droppedByGuard, lines };
}

// 一次唤醒是谁叫的：从记下的原因文字归类，给"无决定的唤醒"分账
export function wakeCause(w: WakeRecord): string {
  const f = w.flags ?? {};
  if (w.endedWith === 'error') return '出错结束';
  if (f.consolidation) return '每日整理';
  if (f.bootstrap) return '冷启动';
  if (f.heartbeat) return '兜底心跳';
  const reasons = Array.isArray(w.reason) ? (w.reason as unknown[]).map(String) : [String(w.reason ?? '')];
  const text = reasons.join('；');
  if (/^用户说了一句话/m.test(text)) return '用户说话';
  if (/^用户反应了/m.test(text)) return '用户反应';
  if (/^手 hand-/m.test(text) || /hand\.(finished|blocked|failed)/.test(text)) return '手停了';
  if (/daemon 重启了|第一次启动|app-server 崩溃后重拉/.test(text)) return 'daemon 启动';
  if (/解除了紧急停止/.test(text)) return '解除停止';
  if (/sleep until：/.test(text)) return '自己约的 sleep until';
  if (/太久没醒/.test(text)) return '兜底心跳';
  return '自己约的触发器';
}

function wasIgnored(store: Store, itemId: string): boolean {
  return store.listEpisodes({ kinds: ['system'], limit: 100_000 }).some((e) => e.refId === itemId && e.meta.ignored === true);
}

function histogram<K extends 'reads' | 'reactions'>(dates: Date[], key: K): Array<{ hour: number } & Record<K, number>> {
  const counts = new Map<number, number>();
  for (const d of dates) counts.set(d.getHours(), (counts.get(d.getHours()) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => a[0] - b[0]).map(([hour, n]) => ({ hour, [key]: n } as { hour: number } & Record<K, number>));
}

function renderLines(x: Introspection, guard: GuardValues): string[] {
  const L: string[] = [];
  const m = x.now, p = x.previous;
  const trend = (a: number | null, b: number | null) => (a === null || b === null ? '' : a < b ? '，比上周降' : a > b ? '，比上周升' : '，与上周持平');
  L.push(`近 ${x.windowDays} 天唤醒 ${m.wakes}（上周 ${p.wakes}）：没做任何决定的 ${m.wakesWithoutDecision}${x.idleWakes.length ? `（${x.idleWakes.map((c) => `${c.cause} ${c.count}`).join('、')}）` : ''}，紧急 ${m.urgentWakes}，出错或没 sleep 的 ${m.noSleepWakes}${x.droppedByGuard ? `；守卫挡下 ${x.droppedByGuard} 次` : ''}`);
  L.push(`每个有用决定背后的唤醒数 ${m.wakesPerUsefulDecision ?? '-'}（上周 ${p.wakesPerUsefulDecision ?? '-'}${trend(m.wakesPerUsefulDecision, p.wakesPerUsefulDecision)}）；条目发出 ${m.items.published}、被反应 ${m.items.reacted}、撤掉或无视 ${m.items.ignoredOrDropped}；发现里已知的比例 ${m.aRatio ?? '-'}，候选目标确认率 ${m.candidateConfirmRate ?? '-'}`);
  L.push(`每日整理：${m.consolidation.streakDays ? `已连续 ${m.consolidation.streakDays} 天成功` : '还没有连续成功的记录'}${m.consolidation.lastOkAt ? `，上次成功 ${m.consolidation.lastOkAt.slice(0, 10)}` : ''}${m.consolidation.failed ? `，窗口内失败 ${m.consolidation.failed} 次` : ''}`);
  if (x.ignored.length) {
    const open = x.ignored.filter((i) => i.status === 'open');
    L.push(`被无视：${open.length ? `收件箱里 ${open.length} 条发出一天以上没有反应（${open.slice(0, 5).map((i) => `${i.id}「${i.title.slice(0, 30)}」${i.ageHours} 小时${i.tier !== null ? `、第 ${i.tier} 档` : ''}`).join('；')}${open.length > 5 ? ' …' : ''}）` : ''}${x.ignored.length > open.length ? `${open.length ? '；' : ''}近 ${x.windowDays} 天撤掉时记为被无视的 ${x.ignored.length - open.length} 条` : ''}。同类的再端之前想想档位和时机，连续被无视的方向记一条经验`);
  }
  const tiers = m.tiers.filter((t) => t.delivered);
  if (tiers.length) L.push(`梯子：${tiers.map((t) => `第 ${t.tier} 档投 ${t.delivered} 次、反应 ${t.reacted}${t.medianDelayMin !== null ? `、中位 ${t.medianDelayMin} 分钟` : ''}`).join('；')}${m.focusedLoudDeliveries ? `；专注时第 2 档以上投了 ${m.focusedLoudDeliveries} 次（应为 0）` : ''}`);
  const reads = x.inboxHours.reduce((s, h) => s + h.reads, 0);
  if (reads >= 3) {
    const top = [...x.inboxHours].sort((a, b) => b.reads - a.reads).slice(0, 3).sort((a, b) => a.hour - b.hour);
    const quiet = guard.quietHours.length ? `；守卫安静时段 ${guard.quietHours.map((q) => `${q.from}-${q.to}`).join('、')}` : '；没有设安静时段';
    L.push(`用户看收件箱：两周内 ${reads} 次，集中在 ${top.map((h) => `${h.hour} 点（${h.reads} 次）`).join('、')}${quiet}。你约的醒和第 3 档投递落在用户会看的时段之前才有用；用户从不看的时段可以用 request_guard_change 提议 quietHours`);
  }
  L.push(`据此调你自己：拉长没有产出的触发器的冷却或取消、合并时段相近的约醒、被无视的方向换更低的档或不端；token 本周心智 ${fmt(m.tokens.chief)}、手 ${fmt(m.tokens.hands)}`);
  return L;
}

const fmt = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
