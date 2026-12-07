import type { Store } from '../store/repo.ts';
import type { GuardValues, InboxItem, WakeRecord } from '../shared/types.ts';
import { computeMetrics, madeDecision, type Metrics } from './metrics.ts';
import { IGNORED_AFTER_MS } from './inbox.ts';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { readPlugins, pluginDisplayLabel } from './plugins/state.ts';
import type { Lang } from '../shared/lang.ts';

// 自省的账（product-design §3.5）：身体把心智自己的指标算成事实放进整理摘要，心智据此调触发器与选档。
// 和 `antevoro metrics` 同一份计算；多出来的是"比上周"、无决定的唤醒按原因分、被无视的条目、用户看收件箱的时段，
// 以及通道状态（2026-11-17）：每一档到底有没有接线、发出去了没有。没有它，心智会把"第 1 档没有读者"读成"用户不喜欢第 1 档"。

export interface ChannelLine { tier: number | null; name: string; ok: boolean | null; note: string }

export interface Introspection {
  windowDays: number;
  since: string;
  now: Metrics;
  previous: Metrics;
  idleWakes: Array<{ cause: string; count: number }>;          // 没做任何决定的唤醒按原因分
  ignored: Array<{ id: string; type: InboxItem['type']; title: string; tier: number | null; ageHours: number; status: 'open' | 'dropped' }>;   // 看到了、一天以上没理
  unseen: Array<{ id: string; type: InboxItem['type']; title: string; tier: number | null; delivered: number; ageHours: number }>;                // 发出一天以上、用户一次都没看到：没送到
  unseenDropped: number;                                      // 窗口内撤掉时用户从没看到过的条数
  inboxHours: Array<{ hour: number; reads: number }>;         // 用户几点看收件箱（本地小时）
  reactionHours: Array<{ hour: number; reactions: number }>;
  droppedByGuard: number;                                      // 守卫挡下的唤醒数（安静时段、预算）
  channels: ChannelLine[];                                     // 梯子每一档的接线与送达事实
  lines: string[];
}



export function introspect(store: Store, now: Date, guard: GuardValues, windowDays = 7, home: string | null = null): Introspection {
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
  const unseen: Introspection['unseen'] = [];
  let unseenDropped = 0;
  const dropNotes = new Map(store.listEpisodes({ kinds: ['system'], limit: 100_000 }).filter((e) => e.refId && (e.meta.ignored === true || e.meta.unseen === true)).map((e) => [e.refId!, e.meta]));
  for (const i of items) {
    const age = nowMs - new Date(i.publishedAt!).getTime();
    const open = i.status === 'published' || i.status === 'pending';
    const row = { id: i.id, type: i.type, title: i.title.slice(0, 50), tier: i.nudge, ageHours: Math.floor(age / 3_600_000) };
    if (open && i.seenAt && nowMs - new Date(i.seenAt).getTime() >= IGNORED_AFTER_MS) ignored.push({ ...row, status: 'open' });
    else if (open && !i.seenAt && age >= IGNORED_AFTER_MS) unseen.push({ ...row, delivered: i.delivered ?? 0 });
    else if (i.status === 'dropped' && i.createdAt >= since && dropNotes.get(i.id)?.ignored === true) ignored.push({ ...row, status: 'dropped' });
    else if (i.status === 'dropped' && i.createdAt >= since && dropNotes.get(i.id)?.unseen === true) unseenDropped++;
  }
  ignored.sort((a, b) => (a.status === b.status ? b.ageHours - a.ageHours : a.status === 'open' ? -1 : 1));   // 还开着的在前：那是还能处理的
  unseen.sort((a, b) => b.ageHours - a.ageHours);

  const attention = store.listAttention(100_000).filter((a) => a.ts >= prevSince);
  const inboxHours = histogram(attention.filter((a) => a.inboxReadAt).map((a) => new Date(a.inboxReadAt!)), 'reads');
  const reactionHours = histogram(store.listItems({ status: ['reacted'] }).filter((i) => i.reactedAt && i.reactedAt >= prevSince && i.reaction !== 'seen').map((i) => new Date(i.reactedAt!)), 'reactions');
  const droppedByGuard = store.listEpisodes({ since, kinds: ['system'], limit: 100_000 }).filter((e) => e.text.startsWith('守卫挡下一次唤醒')).length;
  const channels = channelStatus(store, home, now, windowDays);

  const lines = renderLines({ windowDays, since, now: cur, previous: prev, idleWakes, ignored, unseen, unseenDropped, inboxHours, reactionHours, droppedByGuard, channels, lines: [] }, guard);
  return { windowDays, since, now: cur, previous: prev, idleWakes, ignored, unseen, unseenDropped, inboxHours, reactionHours, droppedByGuard, channels, lines };
}

// 通道状态：每一档的"接线"与"送达"分开算。接线是机器事实（文件在不在、授权有没有、谁在读），
// 送达是账本事实（投了几次、几次换来了反应）。心智据此判断"这档对这个人没用"还是"这档根本没送到人眼前"
export function channelStatus(store: Store, home: string | null, now: Date, windowDays: number, lang: Lang = 'zh'): ChannelLine[] {
  const L: ChannelLine[] = [];
  const since = new Date(now.getTime() - windowDays * 86_400_000).toISOString();
  const attention = store.listAttention(200_000).filter((a) => a.ts >= since && a.nudgeTier !== null);
  const delivered = (t: number) => attention.filter((a) => a.nudgeTier === t).length;
  const reacted = (t: number) => attention.filter((a) => a.nudgeTier === t && a.reactedAfterMs !== null).length;

  if (lang === 'en') {
    if (home) {
      const badge = join(home, 'state', 'badge.txt');
      if (existsSync(badge)) {
        const ageMin = Math.round((now.getTime() - statSync(badge).mtimeMs) / 60_000);
        L.push({ tier: 1, name: 'Ambient badge (badge.txt)', ok: null, note: `Active, updated ${ageMin}m ago; menu bar opened ${store.countSignalsSince('inbox.read', since, 'menubar')} times` });
      } else L.push({ tier: 1, name: 'Ambient badge (badge.txt)', ok: false, note: 'Not written yet: inbox has been empty or renderer has not run' });
      const hook = join(home, 'hook.zsh');
      const shells = store.countSignalsSince('shell.opened', since);
      L.push({ tier: 2, name: 'Terminal prompt line (zsh hook)', ok: existsSync(hook), note: existsSync(hook) ? `Hook present at ${hook}; ${shells} new shells in ${windowDays}d` : 'Hook missing: run `antevoro hook zsh > ~/.antevoro/hook.zsh` and source it in ~/.zshrc' });
    }
    const plugins = home ? readPlugins(home) : null;
    L.push({ tier: 3, name: 'Silent notification / DM', ok: null, note: `${delivered(3)} delivered, ${reacted(3)} acted on` });
    L.push({ tier: 4, name: 'Alert banner with sound', ok: null, note: `${delivered(4)} delivered, ${reacted(4)} acted on` });
    for (const p of plugins ?? []) {
      const ok = p.health === 'ok' ? true : p.health === 'starting' || p.health === 'off' ? null : false;
      const note = p.health === 'ok' ? `Running${p.line ? `: ${p.line}` : ''}` : p.health === 'off' ? 'Off' : p.health === 'starting' ? 'Starting' : `${p.detail || 'Error'}${p.hint ? ` (${p.hint})` : ''}`;
      L.push({ tier: null, name: `${pluginDisplayLabel(p, 'en')} (plugin)`, ok, note });
    }
    return L;
  }

  // 第 1 档：badge.txt 是身体写的；有没有人读它（菜单栏程序）是另一件事
  if (home) {
    const badge = join(home, 'state', 'badge.txt');
    if (existsSync(badge)) {
      const ageMin = Math.round((now.getTime() - statSync(badge).mtimeMs) / 60_000);
      L.push({ tier: 1, name: '环境标记（菜单栏的数字，badge.txt）', ok: null, note: `在写，${ageMin} 分钟前更新；用户点开菜单栏 ${store.countSignalsSince('inbox.read', since, 'menubar')} 次（点开一次算看到了菜单里的条目；0 次且没装菜单栏程序时它只是一行文件）` });
    } else L.push({ tier: 1, name: '环境标记（菜单栏的数字，badge.txt）', ok: false, note: '还没写过：收件箱一直空着，或者渲染没跑过' });
    // 第 2 档：zsh 钩子在不在、用户这几周开过几次 shell
    const hook = join(home, 'hook.zsh');
    const shells = store.countSignalsSince('shell.opened', since);
    L.push({ tier: 2, name: '空档一行（zsh 钩子）', ok: existsSync(hook), note: existsSync(hook) ? `钩子文件在 ${hook}；${windowDays} 天内开过 ${shells} 次新 shell（0 次意味着用户不开终端，或 ~/.zshrc 没 source 它）` : '钩子文件不在：`antevoro hook zsh > ~/.antevoro/hook.zsh` 并在 ~/.zshrc 里 source' });
  }
  const plugins = home ? readPlugins(home) : null;
  L.push({ tier: 3, name: '投进已有的流', ok: null, note: `发出 ${delivered(3)} 次、换来反应 ${reacted(3)} 次` });
  L.push({ tier: 4, name: '提醒（横幅加声音）', ok: null, note: `发出 ${delivered(4)} 次、换来反应 ${reacted(4)} 次` });
  // 感知插件（飞书这类）：没在正常跑的写明原因，别让心智把没信号读成用户没动静
  for (const p of plugins ?? []) {
    const ok = p.health === 'ok' ? true : p.health === 'starting' || p.health === 'off' ? null : false;
    const note = p.health === 'ok' ? `在跑${p.line ? `：${p.line}` : ''}` : p.health === 'off' ? '没开' : p.health === 'starting' ? '启动中' : `${p.detail || '出错'}${p.hint ? `（${p.hint}）` : ''}`;
    L.push({ tier: null, name: `${p.label}（插件）`, ok, note });
  }
  return L;
}

// 一次唤醒是谁叫的：从记下的原因文字归类，给"无决定的唤醒"分账
export function wakeCause(w: WakeRecord): string {
  const f = w.flags ?? {};
  if (w.endedWith === 'error') return '出错结束';
  if (f.consolidation) return '每日整理';
  if (f.bootstrap) return '冷启动';
  if (f.cruise) return '巡航';
  if (f.heartbeat) return '兜底心跳';
  const reasons = Array.isArray(w.reason) ? (w.reason as unknown[]).map(String) : [String(w.reason ?? '')];
  const text = reasons.join('；');
  if (/^用户说了一句话/m.test(text)) return '用户说话';
  if (/^用户反应了/m.test(text)) return '用户反应';
  if (/^手 hand-/m.test(text) || /hand\.(finished|blocked|failed)/.test(text)) return '手停了';
  if (/在「[^」]*」@你/.test(text)) return '飞书 @ 你';
  if (/^你停手 \d+ 分钟/m.test(text)) return '你停手后';
  if (/^「.*」\d+ 分钟后开始/m.test(text)) return '日程快开始';
  if (/daemon 重启了|第一次启动|app-server 崩溃后重拉/.test(text)) return 'daemon 启动';
  if (/解除了紧急停止/.test(text)) return '解除停止';
  if (/sleep until：/.test(text)) return '自己约的 sleep until';
  if (/太久没醒/.test(text)) return '兜底心跳';
  return '自己约的触发器';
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
    L.push(`被无视（用户看到了、一天以上没理）：${open.length ? `收件箱里 ${open.length} 条（${open.slice(0, 5).map((i) => `${i.id}「${i.title.slice(0, 30)}」${i.ageHours} 小时${i.tier !== null ? `、第 ${i.tier} 档` : ''}`).join('；')}${open.length > 5 ? ' …' : ''}）` : ''}${x.ignored.length > open.length ? `${open.length ? '；' : ''}近 ${x.windowDays} 天撤掉时记为被无视的 ${x.ignored.length - open.length} 条` : ''}。同类的再端之前想想内容和时机，连续被无视的方向记一条经验`);
  }
  if (x.unseen.length || x.unseenDropped) {
    L.push(`没送到（发出一天以上、用户一次都没看到）：${x.unseen.length ? `收件箱里 ${x.unseen.length} 条（${x.unseen.slice(0, 5).map((i) => `${i.id}「${i.title.slice(0, 30)}」${i.ageHours} 小时、想要第 ${i.tier ?? 0} 档、投到第 ${i.delivered} 档`).join('；')}${x.unseen.length > 5 ? ' …' : ''}）` : ''}${x.unseenDropped ? `${x.unseen.length ? '；' : ''}近 ${x.windowDays} 天有 ${x.unseenDropped} 条撤掉时用户从没看到过` : ''}。这不是被无视，是没送到人眼前：值得让他看到的用 nudge_item 往上调档或给 see_by，不值得的撤掉；别因为它降档`);
  }
  const tiers = m.tiers.filter((t) => t.delivered);
  if (tiers.length) L.push(`梯子：${tiers.map((t) => `第 ${t.tier} 档投 ${t.delivered} 次、反应 ${t.reacted}${t.medianDelayMin !== null ? `、中位 ${t.medianDelayMin} 分钟` : ''}`).join('；')}${m.focusedLoudDeliveries ? `；专注时第 2 档以上投了 ${m.focusedLoudDeliveries} 次（应为 0）` : ''}`);
  // 通道接线与送达分开说：没接通不是"这档对这个人没用"（2026-11-17，D 组）
  if (x.channels.length) {
    L.push(`通道：${x.channels.map((c) => `${c.name}${c.ok === true ? '✓' : c.ok === false ? '✗' : ''}——${c.note}`).join('；')}`);
    const unwired = x.channels.filter((c) => c.ok === false).map((c) => c.name);
    if (unwired.length) L.push(`上面打 ✗ 的是没接通或没授权，别把它算成用户对那一档的反应；能接通的说一次就够，别反复催`);
  }
  const reads = x.inboxHours.reduce((s, h) => s + h.reads, 0);
  if (reads >= 3) {
    const top = [...x.inboxHours].sort((a, b) => b.reads - a.reads).slice(0, 3).sort((a, b) => a.hour - b.hour);
    const quiet = guard.quietHours.length ? `；守卫安静时段 ${guard.quietHours.map((q) => `${q.from}-${q.to}`).join('、')}` : '；没有设安静时段';
    L.push(`用户看收件箱：两周内 ${reads} 次，集中在 ${top.map((h) => `${h.hour} 点（${h.reads} 次）`).join('、')}${quiet}。你约的醒和第 3 档投递落在用户会看的时段之前才有用；用户从不看的时段可以用 request_guard_change 提议 quietHours`);
  }
  L.push(`这些数可以拿来调你自己，比如：没有产出的触发器、时段相近的约醒、用户看到了不理的方向、没送到的条目。没送到通常该往上调而不是往下；具体怎么调由你判断。token 本周心智 ${fmt(m.tokens.chief)}、手 ${fmt(m.tokens.hands)}`);
  return L;
}

const fmt = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
