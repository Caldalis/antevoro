import type { Store } from '../store/repo.ts';
import type { AntevoroConfig } from '../shared/config.ts';
import type { Attention, Goal, GuardValues, Trigger } from '../shared/types.ts';
import { Guard } from '../daemon/guard.ts';
import { readHalt } from '../daemon/halt.ts';
import { describeCeiling } from '../daemon/record.ts';
import { TRUST_LABEL } from '../shared/trust.ts';
import { computeMetrics } from '../daemon/metrics.ts';
import { isLive, nextDue, parseDuration } from '../daemon/triggers.ts';
import { Workspace } from '../daemon/workspace.ts';
import { deriveAttention } from '../daemon/attention.ts';
import { readPerception } from './status.ts';
import { readPlugins, anyFocused } from '../daemon/plugins/state.ts';
import { localTime, humanMs } from '../shared/time.ts';

// antevoro overview（2026-11-17，架构 §13 阶段 II 列的"总览页"）：一页看完它的状态、目标、手、收件箱、账。
// 只读：CLI 直接读库。和 status 的区别是 status 说身体的现状，overview 把"它在为你做什么"合在一页。

const TYPE_LABEL: Record<string, string> = { decide: '要你决定', question: '问题', finding: '发现', candidate: '候选目标', status: '状态' };

export function renderOverview(store: Store, cfg: AntevoroConfig): string {
  const now = new Date();
  const L: string[] = [];
  const halt = readHalt(store);
  const guard = new Guard(store, cfg.guard);
  const v = guard.values();

  // 头部：停止、注意、线程
  if (halt) L.push(`⏸ 紧急停止中（${localTime(halt.at)} 起：${halt.why}）。解除：antevoro resume`);
  const lastWake = store.listWakes(1)[0];
  const thread = store.getChief('thread_id');
  L.push(`心智线程 ${thread?.slice(0, 8) ?? '（无）'}，换新 ${store.getChief('rotations') ?? 0} 次；上次唤醒 ${lastWake ? `${localTime(lastWake.ts)} ${lastWake.endedWith ?? '进行中'}` : '（无）'}`);
  const ceiling = guard.ceiling(now);
  if (v.trustMode !== 'auto') L.push(`权限模式：${TRUST_LABEL[v.trustMode]}${v.trustMode === 'bypass' ? '（动作不等你点头就落地，每次都会通知你；antevoro guard mode auto 改回）' : ''}${v.authorityCeiling ? `；权威上限 ${v.authorityCeiling} 暂停中` : ''}`);
  if (ceiling) L.push(`阶段门：${describeCeiling(ceiling)}`);
  L.push('');

  // 目标：总目标在前，小目标跟在服务的总目标后面
  const goals = store.listGoals().filter((g) => g.state !== 'archived' && g.state !== 'done');
  const tops = goals.filter((g) => g.kind === 'top');
  const smalls = goals.filter((g) => g.kind === 'small');
  L.push(`## 目标（${tops.length} 个总目标，${smalls.length} 个小目标）`);
  const goalLine = (g: Goal, indent: string) => {
    const auth = Object.entries(g.authority).filter(([, l]) => l !== 'L2').map(([c, l]) => `${c}=${l}`).join(' ');
    const rec = `Y${g.record.Y}${g.record.N ? ` N${g.record.N}` : ''}${g.record.E ? ` E${g.record.E}` : ''}${g.record.undo ? ` 撤销${g.record.undo}` : ''}`;
    const trial = g.state === 'trial' && g.trialUntil ? `，试用到 ${g.trialUntil.slice(0, 10)}` : '';
    return `${indent}${g.statement.slice(0, 80)}（${g.state}${g.by === 'system' ? '，系统' : ''}${trial}）${rec !== 'Y0' ? ` —— ${rec}` : ''}${auth ? ` [${auth}]` : ''}`;
  };
  if (!tops.length) L.push('（没有总目标：antevoro goal add "…"）');
  for (const t of tops) {
    L.push(goalLine(t, '- '));
    const kids = smalls.filter((s) => s.serves.includes(t.id));
    for (const s of kids) {
      const lastHand = store.listHands({ goalId: s.id, limit: 1 })[0];
      L.push(`${goalLine(s, '  - ')}${lastHand?.startedAt ? ` —— 最近派手 ${humanMs(now.getTime() - new Date(lastHand.startedAt).getTime())}前` : ''}`);
    }
  }
  const orphans = smalls.filter((s) => !s.serves.some((id) => tops.some((t) => t.id === id)));
  for (const s of orphans) L.push(`${goalLine(s, '- ')}（不服务任何活跃总目标）`);
  L.push('');

  // 手
  const running = store.listHands({ state: ['working', 'queued'] });
  const pending = store.listHands({ disposed: false }).filter((h) => h.state !== 'working' && h.state !== 'queued');
  L.push(`## 手（在跑 ${running.length}${pending.length ? `，待处置 ${pending.length}` : ''}）`);
  if (!running.length && !pending.length) L.push('（没有）');
  for (const h of [...running, ...pending].slice(0, 8)) {
    const age = h.startedAt ? humanMs(now.getTime() - new Date(h.startedAt).getTime()) : '';
    L.push(`- ${h.id} [${h.state}${h.state !== 'working' && !h.disposed ? '，未处置' : ''}] ${h.repo ? h.repo.split('/').pop() : h.dir ?? ''}：${h.what.slice(0, 60)}${age ? `（${age}前派出）` : ''}`);
  }
  L.push('');

  // 收件箱
  const open = store.listItems({ status: ['published', 'held', 'pending'] });
  const byType = groupBy(open, (i) => TYPE_LABEL[i.type] ?? i.type);
  L.push(`## 收件箱（${open.length} 条开着${open.length ? `：${[...byType.entries()].map(([k, v2]) => `${k} ${v2.length}`).join('、')}` : ''}）`);
  const oldest = open.filter((i) => i.publishedAt).sort((a, b) => (a.publishedAt ?? '').localeCompare(b.publishedAt ?? ''))[0];
  if (oldest?.publishedAt) L.push(`最老的一条等了 ${humanMs(now.getTime() - new Date(oldest.publishedAt).getTime())}：${oldest.title.slice(0, 60)}`);
  for (const i of open.filter((x) => x.type === 'decide').slice(0, 4)) L.push(`- [${TYPE_LABEL[i.type]}${i.rLevel ? ` ${i.rLevel}` : ''}] ${i.title.slice(0, 70)}`);
  if (open.length) L.push('看法：antevoro inbox；反应：antevoro react "1Y 2A …"');
  L.push('');

  // 下次会醒
  const attention = deriveAttention(store, now, readPerception(cfg.home), anyFocused(readPlugins(cfg.home))).state;
  const next = nextWake(store, now, halt ? null : cruiseOf(v, attention));
  L.push(`## 下次会醒`);
  L.push(next ? `${localTime(new Date(next.at))}：${next.why}` : '（没有约好的醒：身体会按你的状态定期巡航，有事发生时也会醒）');
  const mine = store.listTriggers({ state: 'active' }).filter((t) => t.by === 'chief' && isLive(t, now.getTime()));
  const kinds = groupBy(mine, (t) => whenKind(t));
  if (kinds.size) L.push(`心智约的触发器 ${mine.length} 条：${[...kinds.entries()].map(([k, v2]) => `${k} ${v2.length}`).join('、')}`);
  L.push('');

  // 账：近 7 天
  const m = computeMetrics(store, new Date(now.getTime() - 7 * 86_400_000).toISOString(), now.toISOString());
  L.push(`## 近 7 天`);
  L.push(`唤醒 ${m.wakes}（没做决定的 ${m.wakesWithoutDecision}）；每个有用决定背后的唤醒数 ${m.wakesPerUsefulDecision ?? '-'}；发出 ${m.items.published}、被反应 ${m.items.reacted}；落地 ${m.landed}、撤销 ${m.undone}`);
  L.push(`整理：${m.consolidation.streakDays ? `连续 ${m.consolidation.streakDays} 天成功` : '还没有连续记录'}；token：心智 ${fmt(m.tokens.chief)}，手 ${fmt(m.tokens.hands)}`);

  // 工作区：有动静的在前
  const ws = new Workspace(cfg.workspaces.roots);
  const repos = ws.repos();
  L.push('');
  L.push(`## 工作区（${repos.length} 个仓库）`);
  L.push(repos.slice(0, 10).map((r) => r.name).join('、') + (repos.length > 10 ? ' …' : ''));
  return L.join('\n');
}

// 巡航的下一次：上次醒的时刻加按用户此刻的状态定的间隔；已经到期的这一拍就会叫（身体每 30 秒一拍）。这一档关了巡航、或从没醒过就没有
export const cruiseOf = (v: GuardValues, state: Attention): { everyMin: number; state: Attention } => ({ everyMin: v.cruiseEveryMin[state], state });
const STATE_WORD: Record<Attention, string> = { focused: '在专注', gap: '有空档', away: '不在电脑前' };

export function nextWake(store: Store, now: Date, cruise: { everyMin: number; state: Attention } | null = null): { at: number; why: string } | null {
  const out: Array<{ at: number; why: string }> = [];
  const last = store.lastWakeTs();
  if (cruise && cruise.everyMin > 0 && last) out.push({ at: Math.max(new Date(last).getTime() + cruise.everyMin * 60_000, now.getTime() + 30_000), why: `巡航：你${STATE_WORD[cruise.state]}时每 ${cruise.everyMin} 分钟看一次` });
  for (const t of store.listTriggers({ state: 'active' })) {
    if (!isLive(t, now.getTime())) continue;
    const when = t.when;
    if ('at' in when) out.push({ at: new Date(when.at).getTime(), why: `一次：${t.why.slice(0, 60)}` });
    else if ('every' in when) {
      const every = parseDuration(when.every);
      if (every) out.push({ at: nextDue(every, when.anchor, t.lastFiredAt, t.createdAt), why: `周期 ${when.every}：${t.why.slice(0, 60)}` });
    }
  }
  const future = out.filter((x) => x.at > now.getTime()).sort((a, b) => a.at - b.at);
  return future[0] ?? null;
}

const whenKind = (t: Trigger): string => {
  const w = t.when;
  if ('at' in w) return '一次';
  if ('every' in w) return '周期';
  if ('signal' in w) return '信号';
  if ('state' in w) return '状态';
  if ('script' in w) return '脚本';
  return 'cron';
};

function groupBy<T>(items: T[], key: (t: T) => string): Map<string, T[]> {
  const m = new Map<string, T[]>();
  for (const i of items) { const k = key(i); m.set(k, [...(m.get(k) ?? []), i]); }
  return m;
}

const fmt = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
