import type { Store } from '../store/repo.ts';
import { Guard } from '../daemon/guard.ts';
import { deriveAttention } from '../daemon/attention.ts';
import type { AntevoroConfig } from '../shared/config.ts';
import { describeCeiling } from '../daemon/record.ts';
import { trustCopy } from '../shared/trust.ts';
import { localTime, humanMs } from '../shared/time.ts';
import { readLanguage, type Lang } from '../shared/locale.ts';
import { existsSync, readFileSync } from 'node:fs';
import { stateFile, type PerceptionSnapshot } from '../daemon/perception.ts';
import { readPlugins, describePlugins, anyFocused } from '../daemon/plugins/state.ts';
import { readHalt } from '../daemon/halt.ts';
import { readPending } from '../daemon/pending.ts';

export function renderStatus(store: Store, cfg: AntevoroConfig, lang: Lang = readLanguage(cfg.home)): string {
  const now = new Date();
  const guard = new Guard(store, cfg.guard);
  const perception = readPerception(cfg.home);
  const plugins = readPlugins(cfg.home);
  const attention = deriveAttention(store, now, perception, anyFocused(plugins));
  const ctx = guard.context(now, attention.state);
  const v = guard.values();
  const fmt = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
  const L: string[] = [];
  const halt = readHalt(store);
  const lastWake = store.listWakes(1)[0];
  const started = store.getChief('thread_started_at');
  const pending = readPending(store).queue;
  const working = store.listHands({ state: ['working', 'queued'] });
  const undisposed = store.listHands({ disposed: false }).filter((h) => h.state !== 'working' && h.state !== 'queued').length;
  const open = store.listItems({ status: ['published', 'held'] });
  const queued = open.filter((i) => i.badges.includes('等你离开')).length;
  const running = open.filter((i) => i.badges.includes('正在执行')).length;
  const ceiling = guard.ceiling(now);
  const pausedUntil = Date.parse(store.getChief('cruise_pause_until') ?? '') || 0;
  const triggers = store.listTriggers({ state: 'active' }).filter((t) => (t.maxFires === null || t.fires < t.maxFires) && !('at' in t.when && t.lastFiredAt && t.lastFiredAt >= t.when.at));
  const next = triggers.map((t) => ({ t, at: 'at' in t.when ? new Date(t.when.at).getTime() : 'every' in t.when && t.when.anchor ? nextEvery(t.when.every, t.when.anchor, t.lastFiredAt) : null })).filter((x) => x.at !== null).sort((a, b) => a.at! - b.at!);
  const goals = store.listGoals().filter((g) => g.state !== 'archived' && g.state !== 'done');
  const trustLabel = trustCopy(lang).label[v.trustMode];

  if (lang === 'zh') {
    if (halt) L.push(`紧急停止中（${localTime(halt.at)} 起：${halt.why}）：不唤醒、不派手、不落地。解除：antevoro resume`);
    L.push(`心智线程 ${store.getChief('thread_id')?.slice(0, 8) ?? '（无）'}，${started ? `起于 ${localTime(started)}` : ''}，换新 ${store.getChief('rotations') ?? 0} 次；上次唤醒 ${lastWake ? `${localTime(lastWake.ts)} ${lastWake.endedWith ?? '进行中'}` : '（无）'}`);
    if (pending.length) {
      const nextAt = Math.min(...pending.map((e) => e.notBefore));
      L.push(`排队等心智的 ${pending.length} 件事（${nextAt <= now.getTime() ? '这一拍就补' : `${humanMs(nextAt - now.getTime())}后再试`}）：${pending.slice(0, 4).map((e) => `${e.reason.slice(0, 50)}${e.tries ? `（出错 ${e.tries} 次：${e.why.slice(0, 40)}）` : `（${e.why || '守卫限流'}）`}`).join('；')}${pending.length > 4 ? ' …' : ''}`);
    }
    L.push(`注意 ${attention.state}${attention.idleMinutes !== null ? `，空闲 ${attention.idleMinutes} 分钟` : ''}；当前最高投递档 ${v.maxNudgeTierByAttention[attention.state]}，最多 ${v.maxHandsByAttention[attention.state]} 只手`);
    L.push(describePerception(perception, 'zh'));
    L.push(...describePlugins(plugins, false, 'zh'));
    L.push(`手：在跑 ${working.length}${working.length ? `（${working.map((h) => `${h.id} ${h.what.slice(0, 40)}`).join('；')}）` : ''}；未处置 ${undisposed}`);
    L.push(`收件箱：${open.filter((i) => i.status === 'published').length} 条未反应，${open.filter((i) => i.status === 'held').length} 条压后${queued ? `；${queued} 条桌面操作等你离开后执行` : ''}${running ? `；${running} 条桌面操作正在执行` : ''}`);
    L.push(`预算：今日 token ${fmt(ctx.dayTokensUsed)} / ${fmt(v.dailyTokens)}，本月 ${fmt(ctx.monthTokensUsed)} / ${fmt(v.monthlyTokens)}；本小时唤醒 ${ctx.wakesThisHour} / ${v.maxChiefWakesPerHour}；今日候选 ${ctx.candidatesToday} / ${v.maxCandidatesPerDay}，第 3 档 ${ctx.nudgesToday[3]} / ${v.maxNudgesPerDay[3]}，第 4 档 ${ctx.nudgesToday[4]} / ${v.maxNudgesPerDay[4]}`);
    const paused = pausedUntil > now.getTime() ? `（线程连着出错，巡航和停手暂停到 ${localTime(new Date(pausedUntil))}）` : '';
    L.push(`守卫：安静时段 ${v.quietHours.length ? v.quietHours.map((q) => `${q.from}-${q.to}`).join(',') : '无'}；巡航 专注 ${v.cruiseEveryMin.focused || '关'}、空档 ${v.cruiseEveryMin.gap || '关'}、离开 ${v.cruiseEveryMin.away || '关'} 分钟${paused}；心跳 ${v.maxChiefSilenceHours}h；每次唤醒最多 ${v.maxToolCallsPerWake} 次工具；试用期 ${v.minTrialDays} 天；整理 ${v.consolidationAt}；权限模式 ${trustLabel}${v.userTaskAccess === 'open' ? '；用户任务可不设限' : ''}；${ceiling ? describeCeiling(ceiling, 'zh') : v.authorityCeiling && v.trustMode !== 'auto' ? `权威上限 ${v.authorityCeiling}（暂停中）` : '权威上限 无'}`);
    L.push(`触发器：${triggers.length} 条活跃${next.length ? `，最近的 ${localTime(new Date(next[0]!.at!))} ${next[0]!.t.id}「${next[0]!.t.why.slice(0, 40)}」` : ''}；订阅信号 ${triggers.filter((t) => 'signal' in t.when).map((t) => ('signal' in t.when ? t.when.signal.type : '')).join('、') || '无'}`);
    L.push(`目标：${goals.filter((g) => g.kind === 'top').length} 个总目标，${goals.filter((g) => g.kind === 'small').length} 个小目标（trial ${goals.filter((g) => g.state === 'trial').length}）`);
    return L.join('\n');
  }

  if (halt) L.push(`HALTED (since ${localTime(halt.at)}: ${halt.why}): no wakes, workers, or landing. Resume: antevoro resume`);
  L.push(`Chief thread: ${store.getChief('thread_id')?.slice(0, 8) ?? '(none)'}${started ? `, started ${localTime(started)}` : ''}, rotations ${store.getChief('rotations') ?? 0}; last wake ${lastWake ? `${localTime(lastWake.ts)} ${lastWake.endedWith ?? 'running'}` : '(none)'}`);
  if (pending.length) {
    const nextAt = Math.min(...pending.map((e) => e.notBefore));
    L.push(`Queued (${pending.length}, ${nextAt <= now.getTime() ? 'next tick' : `retry in ${humanMs(nextAt - now.getTime())}`}): ${pending.slice(0, 4).map((e) => `${e.reason.slice(0, 50)} (${e.tries ? `${e.tries} errors: ${e.why.slice(0, 40)}` : e.why || 'rate-limited'})`).join('; ')}${pending.length > 4 ? ' …' : ''}`);
  }
  L.push(`Attention: ${attention.state}${attention.idleMinutes !== null ? `, idle ${attention.idleMinutes}m` : ''}; max tier ${v.maxNudgeTierByAttention[attention.state]}, max workers ${v.maxHandsByAttention[attention.state]}`);
  L.push(describePerception(perception, 'en'));
  L.push(...describePlugins(plugins, false, 'en'));
  L.push(`Workers: ${working.length} active${working.length ? ` (${working.map((h) => `${h.id} ${h.what.slice(0, 40)}`).join('; ')})` : ''}; ${undisposed} awaiting review`);
  L.push(`Inbox: ${open.filter((i) => i.status === 'published').length} pending, ${open.filter((i) => i.status === 'held').length} deferred${queued ? `; ${queued} desktop queued` : ''}${running ? `; ${running} desktop running` : ''}`);
  L.push(`Budget: today ${fmt(ctx.dayTokensUsed)} / ${fmt(v.dailyTokens)}, month ${fmt(ctx.monthTokensUsed)} / ${fmt(v.monthlyTokens)}; wakes/hr ${ctx.wakesThisHour} / ${v.maxChiefWakesPerHour}; candidates ${ctx.candidatesToday} / ${v.maxCandidatesPerDay}, tier3 ${ctx.nudgesToday[3]} / ${v.maxNudgesPerDay[3]}, tier4 ${ctx.nudgesToday[4]} / ${v.maxNudgesPerDay[4]}`);
  const paused = pausedUntil > now.getTime() ? ` (cruise paused until ${localTime(new Date(pausedUntil))})` : '';
  L.push(`Guard: quiet ${v.quietHours.length ? v.quietHours.map((q) => `${q.from}-${q.to}`).join(',') : 'none'}; cruise focused=${v.cruiseEveryMin.focused || 'off'} gap=${v.cruiseEveryMin.gap || 'off'} away=${v.cruiseEveryMin.away || 'off'}m${paused}; heartbeat ${v.maxChiefSilenceHours}h; maxTools ${v.maxToolCallsPerWake}; trial ${v.minTrialDays}d; consolidation ${v.consolidationAt}; trust ${trustLabel}${v.userTaskAccess === 'open' ? '; unrestricted user tasks' : ''}; ${ceiling ? describeCeiling(ceiling, 'en') : v.authorityCeiling && v.trustMode !== 'auto' ? `Authority ceiling ${v.authorityCeiling} (paused)` : 'Authority ceiling: none'}`);
  L.push(`Triggers: ${triggers.length} active${next.length ? `, next ${localTime(new Date(next[0]!.at!))} ${next[0]!.t.id} "${next[0]!.t.why.slice(0, 40)}"` : ''}; signals: ${triggers.filter((t) => 'signal' in t.when).map((t) => ('signal' in t.when ? t.when.signal.type : '')).join(', ') || 'none'}`);
  L.push(`Goals: ${goals.filter((g) => g.kind === 'top').length} top, ${goals.filter((g) => g.kind === 'small').length} sub-goals (${goals.filter((g) => g.state === 'trial').length} trial)`);
  return L.join('\n');
}

export function readPerception(home: string): (PerceptionSnapshot & { writtenAt?: string }) | null {
  try { return existsSync(stateFile(home)) ? JSON.parse(readFileSync(stateFile(home), 'utf8')) as PerceptionSnapshot & { writtenAt?: string } : null; } catch { return null; }
}

export function describePerception(p: (PerceptionSnapshot & { writtenAt?: string }) | null, lang: Lang = 'en'): string {
  if (lang === 'zh') {
    if (!p) return '感知：还没有状态（daemon 没起来过？）';
    if (!p.alive) return `感知：助手没在跑${p.reason ? `（${p.reason}）` : ''}，注意状态只靠键鼠空闲`;
    const front = !p.front ? '未知' : p.front.excluded ? '排除名单里的应用' : `${p.front.app}${p.front.fullscreen ? '（全屏）' : ''}${p.front.host ? `（${p.front.host}）` : ''}`;
    const browsers = Object.entries(p.browsers).map(([b, s]) => `${b.split('.').pop()} ${s === 'granted' ? '已授权' : s === 'not-running' ? '没开' : s === 'off' ? '关' : '未授权'}`).join('，');
    return `感知：助手在跑；前台 ${front}${p.front?.title && !p.front.host ? `「${p.front.title.slice(0, 40)}」` : ''}；${p.locked ? '锁屏' : '没锁屏'}${p.idleSeconds !== null ? `，空闲 ${Math.round(p.idleSeconds)} 秒` : ''}${p.lastWakeAt ? `；上次睡醒 ${localTime(p.lastWakeAt)}` : ''}${browsers ? `；浏览器：${browsers}` : ''}；辅助功能 ${p.accessibility === null ? '未知' : p.accessibility ? '已授权' : '未授权'}`;
  }
  if (!p) return 'Perception: no status yet (service has not started)';
  if (!p.alive) return `Perception: helper not running${p.reason ? ` (${p.reason})` : ''}; attention uses keyboard/mouse idle only`;
  const front = !p.front ? 'unknown' : p.front.excluded ? 'excluded app' : `${p.front.app}${p.front.fullscreen ? ' (fullscreen)' : ''}${p.front.host ? ` (${p.front.host})` : ''}`;
  const browsers = Object.entries(p.browsers).map(([b, s]) => `${b.split('.').pop()} ${s === 'granted' ? 'granted' : s === 'not-running' ? 'closed' : s === 'off' ? 'off' : 'not granted'}`).join(', ');
  return `Perception: running · frontmost ${front}${p.front?.title && !p.front.host ? ` "${p.front.title.slice(0, 40)}"` : ''} · ${p.locked ? 'locked' : 'unlocked'}${p.idleSeconds !== null ? `, idle ${Math.round(p.idleSeconds)}s` : ''}${p.lastWakeAt ? ` · last wake ${localTime(p.lastWakeAt)}` : ''}${browsers ? ` · browsers: ${browsers}` : ''} · Accessibility ${p.accessibility === null ? 'unknown' : p.accessibility ? 'granted' : 'not granted'}`;
}

function nextEvery(every: string, anchor: string, lastFiredAt: string | null): number | null {
  const m = /^(\d+)\s*(m|min|h|d|w)$/.exec(every);
  if (!m) return null;
  const ms = Number(m[1]) * ({ m: 60_000, min: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 }[m[2]!] ?? 0);
  const base = new Date(anchor).getTime();
  const last = lastFiredAt ? new Date(lastFiredAt).getTime() : null;
  if (!last) return base;
  const k = Math.floor((last - base) / ms) + 1;
  return base + Math.max(k, 0) * ms;
}
