import type { Store } from '../store/repo.ts';
import type { AntevoroConfig } from '../shared/config.ts';
import type { Attention, Goal, GuardValues, Trigger } from '../shared/types.ts';
import { Guard } from '../daemon/guard.ts';
import { readHalt } from '../daemon/halt.ts';
import { describeCeiling } from '../daemon/record.ts';
import { trustCopy } from '../shared/trust.ts';
import { readLanguage, type Lang } from '../shared/locale.ts';
import { computeMetrics } from '../daemon/metrics.ts';
import { isLive, nextDue, parseDuration } from '../daemon/triggers.ts';
import { Workspace } from '../daemon/workspace.ts';
import { deriveAttention } from '../daemon/attention.ts';
import { readPerception } from './status.ts';
import { readPlugins, anyFocused } from '../daemon/plugins/state.ts';
import { localTime, humanMs } from '../shared/time.ts';

// antevoro overview（2026-11-17，架构 §13 阶段 II 列的"总览页"）：一页看完它的状态、目标、手、收件箱、账。
// 只读：CLI 直接读库。和 status 的区别是 status 说身体的现状，overview 把"它在为你做什么"合在一页。

const TYPE_LABEL_ZH: Record<string, string> = { decide: '要你决定', question: '问题', finding: '发现', candidate: '候选目标', status: '状态' };
const TYPE_LABEL_EN: Record<string, string> = { decide: 'Decision', question: 'Question', finding: 'Finding', candidate: 'Proposed goal', status: 'Status' };

export function renderOverview(store: Store, cfg: AntevoroConfig, lang: Lang = readLanguage(cfg.home)): string {
  const zh = lang === 'zh';
  const TYPE_LABEL = zh ? TYPE_LABEL_ZH : TYPE_LABEL_EN;
  const trustLabel = trustCopy(lang).label;
  const now = new Date();
  const L: string[] = [];
  const halt = readHalt(store);
  const guard = new Guard(store, cfg.guard);
  const v = guard.values();

  if (halt) L.push(zh ? `⏸ 紧急停止中（${localTime(halt.at)} 起：${halt.why}）。解除：antevoro resume` : `⏸ HALTED (since ${localTime(halt.at)}: ${halt.why}). Resume: antevoro resume`);
  const lastWake = store.listWakes(1)[0];
  const thread = store.getChief('thread_id');
  L.push(zh
    ? `心智线程 ${thread?.slice(0, 8) ?? '（无）'}，换新 ${store.getChief('rotations') ?? 0} 次；上次唤醒 ${lastWake ? `${localTime(lastWake.ts)} ${lastWake.endedWith ?? '进行中'}` : '（无）'}`
    : `Chief thread ${thread?.slice(0, 8) ?? '(none)'}, rotations ${store.getChief('rotations') ?? 0}; last wake ${lastWake ? `${localTime(lastWake.ts)} ${lastWake.endedWith ?? 'running'}` : '(none)'}`);
  const ceiling = guard.ceiling(now);
  if (v.trustMode !== 'auto') {
    L.push(zh
      ? `权限模式：${trustLabel[v.trustMode]}${v.trustMode === 'bypass' ? '（动作不等你点头就落地，每次都会通知你；antevoro guard mode auto 改回）' : ''}${v.authorityCeiling ? `；权威上限 ${v.authorityCeiling} 暂停中` : ''}`
      : `Trust mode: ${trustLabel[v.trustMode]}${v.trustMode === 'bypass' ? ' (actions land without asking; switch back with `antevoro guard mode auto`)' : ''}${v.authorityCeiling ? `; ceiling ${v.authorityCeiling} paused` : ''}`);
  }
  if (ceiling) L.push(zh ? `阶段门：${describeCeiling(ceiling, 'zh')}` : `Stage gate: ${describeCeiling(ceiling, 'en')}`);
  L.push('');

  const goals = store.listGoals().filter((g) => g.state !== 'archived' && g.state !== 'done');
  const tops = goals.filter((g) => g.kind === 'top');
  const smalls = goals.filter((g) => g.kind === 'small');
  L.push(zh ? `## 目标（${tops.length} 个总目标，${smalls.length} 个小目标）` : `## Goals (${tops.length} top, ${smalls.length} sub-goals)`);
  const goalLine = (g: Goal, indent: string) => {
    const auth = Object.entries(g.authority).filter(([, l]) => l !== 'L2').map(([c, l]) => `${c}=${l}`).join(' ');
    const rec = `Y${g.record.Y}${g.record.N ? ` N${g.record.N}` : ''}${g.record.E ? ` E${g.record.E}` : ''}${g.record.undo ? (zh ? ` 撤销${g.record.undo}` : ` undo${g.record.undo}`) : ''}`;
    const trial = g.state === 'trial' && g.trialUntil ? (zh ? `，试用到 ${g.trialUntil.slice(0, 10)}` : `, trial until ${g.trialUntil.slice(0, 10)}`) : '';
    return `${indent}${g.statement.slice(0, 80)} (${g.state}${g.by === 'system' ? (zh ? ', 系统' : ', system') : ''}${trial})${rec !== 'Y0' ? ` — ${rec}` : ''}${auth ? ` [${auth}]` : ''}`;
  };
  if (!tops.length) L.push(zh ? '（没有总目标：antevoro goal add "…"）' : '(No top goals: antevoro goal add "…")');
  for (const t of tops) {
    L.push(goalLine(t, '- '));
    const kids = smalls.filter((s) => s.serves.includes(t.id));
    for (const s of kids) {
      const lastHand = store.listHands({ goalId: s.id, limit: 1 })[0];
      L.push(`${goalLine(s, '  - ')}${lastHand?.startedAt ? (zh ? ` —— 最近派手 ${humanMs(now.getTime() - new Date(lastHand.startedAt).getTime())}前` : ` — last worker ${humanMs(now.getTime() - new Date(lastHand.startedAt).getTime())} ago`) : ''}`);
    }
  }
  const orphans = smalls.filter((s) => !s.serves.some((id) => tops.some((t) => t.id === id)));
  for (const s of orphans) L.push(`${goalLine(s, '- ')}${zh ? '（不服务任何活跃总目标）' : ' (no active parent goal)'}`);
  L.push('');

  const running = store.listHands({ state: ['working', 'queued'] });
  const pending = store.listHands({ disposed: false }).filter((h) => h.state !== 'working' && h.state !== 'queued');
  L.push(zh ? `## 手（在跑 ${running.length}${pending.length ? `，待处置 ${pending.length}` : ''}）` : `## Workers (${running.length} running${pending.length ? `, ${pending.length} pending cleanup` : ''})`);
  if (!running.length && !pending.length) L.push(zh ? '（没有）' : '(none)');
  for (const h of [...running, ...pending].slice(0, 8)) {
    const age = h.startedAt ? humanMs(now.getTime() - new Date(h.startedAt).getTime()) : '';
    L.push(`- ${h.id} [${h.state}${h.state !== 'working' && !h.disposed ? (zh ? '，未处置' : ', undisposed') : ''}] ${h.repo ? h.repo.split('/').pop() : h.dir ?? ''}: ${h.what.slice(0, 60)}${age ? (zh ? `（${age}前派出）` : ` (${age} ago)`) : ''}`);
  }
  L.push('');

  const open = store.listItems({ status: ['published', 'held', 'pending'] });
  const byType = groupBy(open, (i) => TYPE_LABEL[i.type] ?? i.type);
  L.push(zh
    ? `## 收件箱（${open.length} 条开着${open.length ? `：${[...byType.entries()].map(([k, v2]) => `${k} ${v2.length}`).join('、')}` : ''}）`
    : `## Inbox (${open.length} open${open.length ? `: ${[...byType.entries()].map(([k, v2]) => `${k} ${v2.length}`).join(', ')}` : ''})`);
  const oldest = open.filter((i) => i.publishedAt).sort((a, b) => (a.publishedAt ?? '').localeCompare(b.publishedAt ?? ''))[0];
  if (oldest?.publishedAt) L.push(zh ? `最老的一条等了 ${humanMs(now.getTime() - new Date(oldest.publishedAt).getTime())}：${oldest.title.slice(0, 60)}` : `Oldest waiting ${humanMs(now.getTime() - new Date(oldest.publishedAt).getTime())}: ${oldest.title.slice(0, 60)}`);
  for (const i of open.filter((x) => x.type === 'decide').slice(0, 4)) L.push(`- [${TYPE_LABEL[i.type]}${i.rLevel ? ` ${i.rLevel}` : ''}] ${i.title.slice(0, 70)}`);
  if (open.length) L.push(zh ? '看法：antevoro inbox；反应：antevoro react "1Y 2A …"' : 'View: antevoro inbox · Respond: antevoro react "1Y 2A …"');
  L.push('');

  const attention = deriveAttention(store, now, readPerception(cfg.home), anyFocused(readPlugins(cfg.home))).state;
  const next = nextWake(store, now, halt ? null : cruiseOf(v, attention), lang);
  L.push(zh ? '## 下次会醒' : '## Next wake');
  L.push(next ? `${localTime(new Date(next.at))}: ${next.why}` : (zh ? '（没有约好的醒：身体会按你的状态定期巡航，有事发生时也会醒）' : '(None scheduled: cruises based on your attention state and wakes on events)'));
  const mine = store.listTriggers({ state: 'active' }).filter((t) => t.by === 'chief' && isLive(t, now.getTime()));
  const kinds = groupBy(mine, (t) => whenKind(t, lang));
  if (kinds.size) L.push(zh ? `心智约的触发器 ${mine.length} 条：${[...kinds.entries()].map(([k, v2]) => `${k} ${v2.length}`).join('、')}` : `Chief triggers (${mine.length}): ${[...kinds.entries()].map(([k, v2]) => `${k} ${v2.length}`).join(', ')}`);
  L.push('');

  const m = computeMetrics(store, new Date(now.getTime() - 7 * 86_400_000).toISOString(), now.toISOString());
  L.push(zh ? '## 近 7 天' : '## Last 7 days');
  L.push(zh
    ? `唤醒 ${m.wakes}（没做决定的 ${m.wakesWithoutDecision}）；每个有用决定背后的唤醒数 ${m.wakesPerUsefulDecision ?? '-'}；发出 ${m.items.published}、被反应 ${m.items.reacted}；落地 ${m.landed}、撤销 ${m.undone}`
    : `Wakes ${m.wakes} (${m.wakesWithoutDecision} no decision); wakes/useful ${m.wakesPerUsefulDecision ?? '-'}; published ${m.items.published}, handled ${m.items.reacted}; landed ${m.landed}, undone ${m.undone}`);
  L.push(zh
    ? `整理：${m.consolidation.streakDays ? `连续 ${m.consolidation.streakDays} 天成功` : '还没有连续记录'}；token：心智 ${fmt(m.tokens.chief)}，手 ${fmt(m.tokens.hands)}`
    : `Consolidation: ${m.consolidation.streakDays ? `${m.consolidation.streakDays}-day streak` : 'no streak yet'}; tokens: chief ${fmt(m.tokens.chief)}, hands ${fmt(m.tokens.hands)}`);

  const ws = new Workspace(cfg.workspaces.roots);
  const repos = ws.repos();
  L.push('');
  L.push(zh ? `## 工作区（${repos.length} 个仓库）` : `## Workspaces (${repos.length} repos)`);
  L.push(repos.slice(0, 10).map((r) => r.name).join(zh ? '、' : ', ') + (repos.length > 10 ? ' …' : ''));
  return L.join('\n');
}

// 巡航的下一次：上次醒的时刻加按用户此刻的状态定的间隔；已经到期的这一拍就会叫（身体每 30 秒一拍）。这一档关了巡航、或从没醒过就没有
export const cruiseOf = (v: GuardValues, state: Attention): { everyMin: number; state: Attention } => ({ everyMin: v.cruiseEveryMin[state], state });
const STATE_WORD_ZH: Record<Attention, string> = { focused: '在专注', gap: '有空档', away: '不在电脑前' };
const STATE_WORD_EN: Record<Attention, string> = { focused: 'focused', gap: 'available', away: 'away' };

export function nextWake(store: Store, now: Date, cruise: { everyMin: number; state: Attention } | null = null, lang: Lang = 'en'): { at: number; why: string } | null {
  const out: Array<{ at: number; why: string }> = [];
  const last = store.lastWakeTs();
  if (cruise && cruise.everyMin > 0 && last) {
    out.push({
      at: Math.max(new Date(last).getTime() + cruise.everyMin * 60_000, now.getTime() + 30_000),
      why: lang === 'zh'
        ? `巡航：你${STATE_WORD_ZH[cruise.state]}时每 ${cruise.everyMin} 分钟看一次`
        : `Cruise: every ${cruise.everyMin}m while ${STATE_WORD_EN[cruise.state]}`,
    });
  }
  for (const t of store.listTriggers({ state: 'active' })) {
    if (!isLive(t, now.getTime())) continue;
    const when = t.when;
    if ('at' in when) out.push({ at: new Date(when.at).getTime(), why: lang === 'zh' ? `一次：${t.why.slice(0, 60)}` : `Once: ${t.why.slice(0, 60)}` });
    else if ('every' in when) {
      const every = parseDuration(when.every);
      if (every) out.push({ at: nextDue(every, when.anchor, t.lastFiredAt, t.createdAt), why: lang === 'zh' ? `周期 ${when.every}：${t.why.slice(0, 60)}` : `Every ${when.every}: ${t.why.slice(0, 60)}` });
    }
  }
  const future = out.filter((x) => x.at > now.getTime()).sort((a, b) => a.at - b.at);
  return future[0] ?? null;
}

const whenKind = (t: Trigger, lang: Lang = 'en'): string => {
  const w = t.when;
  if (lang === 'zh') {
    if ('at' in w) return '一次';
    if ('every' in w) return '周期';
    if ('signal' in w) return '信号';
    if ('state' in w) return '状态';
    if ('script' in w) return '脚本';
    return 'cron';
  }
  if ('at' in w) return 'once';
  if ('every' in w) return 'recurring';
  if ('signal' in w) return 'signal';
  if ('state' in w) return 'state';
  if ('script' in w) return 'script';
  return 'cron';
};

function groupBy<T>(items: T[], key: (t: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const i of items) { const k = key(i); m.set(k, [...(m.get(k) ?? []), i]); }
  return m;
}

const fmt = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
