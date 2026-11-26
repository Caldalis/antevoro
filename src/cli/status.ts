import type { Store } from '../store/repo.ts';
import { Guard } from '../daemon/guard.ts';
import { deriveAttention } from '../daemon/attention.ts';
import type { AntevoroConfig } from '../shared/config.ts';
import { describeCeiling } from '../daemon/record.ts';
import { TRUST_LABEL } from '../shared/trust.ts';
import { localTime, humanMs } from '../shared/time.ts';
import { existsSync, readFileSync } from 'node:fs';
import { stateFile, type PerceptionSnapshot } from '../daemon/perception.ts';
import { larkStateFile, LANE_LABEL, type LarkSnapshot } from '../daemon/sources/lark.ts';
import { readHalt } from '../daemon/halt.ts';
import { readPending } from '../daemon/pending.ts';

// antevoro status（architecture §11）：手的状态、预算、守卫值、注意状态、心智线程、下次会醒的时刻

export function renderStatus(store: Store, cfg: AntevoroConfig): string {
  const now = new Date();
  const guard = new Guard(store, cfg.guard);
  const perception = readPerception(cfg.home);
  const lark = readLark(cfg.home);
  const attention = deriveAttention(store, now, perception, !!lark?.meetings.active);
  const ctx = guard.context(now, attention.state);
  const v = guard.values();
  const fmt = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
  const L: string[] = [];
  const halt = readHalt(store);
  if (halt) L.push(`紧急停止中（${localTime(halt.at)} 起：${halt.why}）：不唤醒、不派手、不落地。解除：antevoro resume`);
  const lastWake = store.listWakes(1)[0];
  const started = store.getChief('thread_started_at');
  L.push(`心智线程 ${store.getChief('thread_id')?.slice(0, 8) ?? '（无）'}，${started ? `起于 ${localTime(started)}` : ''}，换新 ${store.getChief('rotations') ?? 0} 次；上次唤醒 ${lastWake ? `${localTime(lastWake.ts)} ${lastWake.endedWith ?? '进行中'}` : '（无）'}`);
  // 等着叫醒心智的事：被守卫推迟的、上次唤醒出错要补的（D74）
  const pending = readPending(store).queue;
  if (pending.length) {
    const next = Math.min(...pending.map((e) => e.notBefore));
    L.push(`排队等心智的 ${pending.length} 件事（${next <= now.getTime() ? '这一拍就补' : `${humanMs(next - now.getTime())}后再试`}）：${pending.slice(0, 4).map((e) => `${e.reason.slice(0, 50)}${e.tries ? `（出错 ${e.tries} 次：${e.why.slice(0, 40)}）` : `（${e.why || '守卫限流'}）`}`).join('；')}${pending.length > 4 ? ' …' : ''}`);
  }
  L.push(`注意 ${attention.state}${attention.idleMinutes !== null ? `，空闲 ${attention.idleMinutes} 分钟` : ''}；当前最高投递档 ${v.maxNudgeTierByAttention[attention.state]}，最多 ${v.maxHandsByAttention[attention.state]} 只手`);
  L.push(describePerception(perception));
  L.push(describeLark(lark, false));
  const working = store.listHands({ state: ['working', 'queued'] });
  L.push(`手：在跑 ${working.length}${working.length ? `（${working.map((h) => `${h.id} ${h.what.slice(0, 40)}`).join('；')}）` : ''}；未处置 ${store.listHands({ disposed: false }).filter((h) => h.state !== 'working' && h.state !== 'queued').length}`);
  const open = store.listItems({ status: ['published', 'held'] });
  const queued = open.filter((i) => i.badges.includes('等你离开')).length;
  const running = open.filter((i) => i.badges.includes('正在执行')).length;
  L.push(`收件箱：${open.filter((i) => i.status === 'published').length} 条未反应，${open.filter((i) => i.status === 'held').length} 条压后${queued ? `；${queued} 条桌面操作等你离开后执行` : ''}${running ? `；${running} 条桌面操作正在执行` : ''}`);
  L.push(`预算：今日 token ${fmt(ctx.dayTokensUsed)} / ${fmt(v.dailyTokens)}，本月 ${fmt(ctx.monthTokensUsed)} / ${fmt(v.monthlyTokens)}；本小时唤醒 ${ctx.wakesThisHour} / ${v.maxChiefWakesPerHour}；今日候选 ${ctx.candidatesToday} / ${v.maxCandidatesPerDay}，第 3 档 ${ctx.nudgesToday[3]} / ${v.maxNudgesPerDay[3]}，第 4 档 ${ctx.nudgesToday[4]} / ${v.maxNudgesPerDay[4]}`);
  const ceiling = guard.ceiling(now);
  const pausedUntil = Date.parse(store.getChief('cruise_pause_until') ?? '') || 0;
  const paused = pausedUntil > now.getTime() ? `（线程连着出错，巡航和停手暂停到 ${localTime(new Date(pausedUntil))}）` : '';
  L.push(`守卫：安静时段 ${v.quietHours.length ? v.quietHours.map((q) => `${q.from}-${q.to}`).join(',') : '无'}；巡航 专注 ${v.cruiseEveryMin.focused || '关'}、空档 ${v.cruiseEveryMin.gap || '关'}、离开 ${v.cruiseEveryMin.away || '关'} 分钟${paused}；心跳 ${v.maxChiefSilenceHours}h；每次唤醒最多 ${v.maxToolCallsPerWake} 次工具；试用期 ${v.minTrialDays} 天；整理 ${v.consolidationAt}；权限模式 ${TRUST_LABEL[v.trustMode]}；${ceiling ? describeCeiling(ceiling) : v.authorityCeiling && v.trustMode !== 'auto' ? `权威上限 ${v.authorityCeiling}（暂停中）` : '权威上限 无'}`);
  // 还会响的触发器：没用完次数、at 的还没触发过
  const triggers = store.listTriggers({ state: 'active' }).filter((t) => (t.maxFires === null || t.fires < t.maxFires) && !('at' in t.when && t.lastFiredAt && t.lastFiredAt >= t.when.at));
  const next = triggers.map((t) => ({ t, at: 'at' in t.when ? new Date(t.when.at).getTime() : 'every' in t.when && t.when.anchor ? nextEvery(t.when.every, t.when.anchor, t.lastFiredAt) : null })).filter((x) => x.at !== null).sort((a, b) => a.at! - b.at!);
  L.push(`触发器：${triggers.length} 条活跃${next.length ? `，最近的 ${localTime(new Date(next[0]!.at!))} ${next[0]!.t.id}「${next[0]!.t.why.slice(0, 40)}」` : ''}；订阅信号 ${triggers.filter((t) => 'signal' in t.when).map((t) => ('signal' in t.when ? t.when.signal.type : '')).join('、') || '无'}`);
  const goals = store.listGoals().filter((g) => g.state !== 'archived' && g.state !== 'done');
  L.push(`目标：${goals.filter((g) => g.kind === 'top').length} 个总目标，${goals.filter((g) => g.kind === 'small').length} 个小目标（trial ${goals.filter((g) => g.state === 'trial').length}）`);
  return L.join('\n');
}

export function readPerception(home: string): (PerceptionSnapshot & { writtenAt?: string }) | null {
  try { return existsSync(stateFile(home)) ? JSON.parse(readFileSync(stateFile(home), 'utf8')) as PerceptionSnapshot & { writtenAt?: string } : null; } catch { return null; }
}

export function describePerception(p: (PerceptionSnapshot & { writtenAt?: string }) | null): string {
  if (!p) return '感知：还没有状态（daemon 没起来过？）';
  if (!p.alive) return `感知：助手没在跑${p.reason ? `（${p.reason}）` : ''}，注意状态只靠键鼠空闲`;
  const front = !p.front ? '未知' : p.front.excluded ? '排除名单里的应用' : `${p.front.app}${p.front.fullscreen ? '（全屏）' : ''}${p.front.host ? `（${p.front.host}）` : ''}`;
  const browsers = Object.entries(p.browsers).map(([b, s]) => `${b.split('.').pop()} ${s === 'granted' ? '已授权' : s === 'not-running' ? '没开' : s === 'off' ? '关' : '未授权'}`).join('，');
  return `感知：助手在跑；前台 ${front}${p.front?.title && !p.front.host ? `「${p.front.title.slice(0, 40)}」` : ''}；${p.locked ? '锁屏' : '没锁屏'}${p.idleSeconds !== null ? `，空闲 ${Math.round(p.idleSeconds)} 秒` : ''}${p.lastWakeAt ? `；上次睡醒 ${localTime(p.lastWakeAt)}` : ''}${browsers ? `；浏览器：${browsers}` : ''}；辅助功能 ${p.accessibility === null ? '未知' : p.accessibility ? '已授权' : '未授权'}`;
}

export function readLark(home: string): LarkSnapshot | null {
  try { return existsSync(larkStateFile(home)) ? JSON.parse(readFileSync(larkStateFile(home), 'utf8')) as LarkSnapshot : null; } catch { return null; }
}

export function describeLark(s: LarkSnapshot | null, verbose: boolean): string {
  if (!s) return '飞书：还没有状态（daemon 没起来过，或 [lark] enabled = false）';
  const lane = (name: 'calendar' | 'meetings' | 'mentions'): string => {
    const l = s[name]; const label = LANE_LABEL[name];
    if (!l.enabled) return `${label} 关`;
    if (l.ok === null) return `${label} 还没查`;
    if (l.ok) return `${label} 在跑`;
    if (l.missingScopes.length) return `${label} 缺授权`;
    return `${label} 出错（${(l.error ?? '').slice(0, 60)}）`;
  };
  const head = `飞书：${lane('calendar')}；${lane('meetings')}；${lane('mentions')}${s.meetings.active ? `；正在开会「${s.meetings.active.topic}」` : ''}`;
  if (!verbose) return head;
  const L = [head];
  if (s.calendar.ok) {
    const up = s.calendar.events.filter((e) => !e.endAt || new Date(e.endAt).getTime() >= Date.now());
    L.push(`接下来 ${s.calendar.lookaheadHours} 小时 ${up.length} 场日程${up.length ? `：${up.slice(0, 8).map((e) => `${e.allDay ? `${e.startAt.slice(0, 10)} 全天` : localTime(e.startAt)} ${e.summary}${e.hasMeeting ? '（视频）' : ''}`).join('；')}` : ''}`);
  }
  if (s.mentions.ok) L.push(`@ 你：这一轮进程里收到 ${s.mentions.seen} 条${s.mentions.lastMention ? `，最近一条 ${s.mentions.lastMention}` : ''}`);
  const missing = [...new Set([...s.calendar.missingScopes, ...s.meetings.missingScopes, ...s.mentions.missingScopes])];
  if (missing.length) L.push(`授权：antevoro lark grant（要授 ${missing.join(' ')}）`);
  for (const name of ['calendar', 'meetings', 'mentions'] as const) if (s[name].ok === false && !s[name].missingScopes.length && s[name].error) L.push(`${LANE_LABEL[name]} 的错误：${s[name].error}`);
  L.push(`上次查：日程 ${s.calendar.lastAt ? localTime(s.calendar.lastAt) : '-'}，会议 ${s.meetings.lastAt ? localTime(s.meetings.lastAt) : '-'}，@ ${s.mentions.lastAt ? localTime(s.mentions.lastAt) : '-'}`);
  return L.join('\n');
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
