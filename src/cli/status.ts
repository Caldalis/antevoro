import type { Store } from '../store/repo.ts';
import { Guard } from '../daemon/guard.ts';
import { deriveAttention } from '../daemon/attention.ts';
import type { AntevoroConfig } from '../shared/config.ts';
import { describeCeiling } from '../daemon/record.ts';
import { localTime } from '../shared/time.ts';

// antevoro status（architecture §11）：手的状态、预算、守卫值、注意状态、心智线程、下次会醒的时刻

export function renderStatus(store: Store, cfg: AntevoroConfig): string {
  const now = new Date();
  const guard = new Guard(store, cfg.guard);
  const attention = deriveAttention(store, now);
  const ctx = guard.context(now, attention.state);
  const v = guard.values();
  const fmt = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
  const L: string[] = [];
  const lastWake = store.listWakes(1)[0];
  const started = store.getChief('thread_started_at');
  L.push(`心智线程 ${store.getChief('thread_id')?.slice(0, 8) ?? '（无）'}，${started ? `起于 ${localTime(started)}` : ''}，换新 ${store.getChief('rotations') ?? 0} 次；上次唤醒 ${lastWake ? `${localTime(lastWake.ts)} ${lastWake.endedWith ?? '进行中'}` : '（无）'}`);
  L.push(`注意 ${attention.state}${attention.idleMinutes !== null ? `，空闲 ${attention.idleMinutes} 分钟` : ''}；当前最高投递档 ${v.maxNudgeTierByAttention[attention.state]}，最多 ${v.maxHandsByAttention[attention.state]} 只手`);
  const working = store.listHands({ state: ['working', 'queued'] });
  L.push(`手：在跑 ${working.length}${working.length ? `（${working.map((h) => `${h.id} ${h.what.slice(0, 40)}`).join('；')}）` : ''}；未处置 ${store.listHands({ disposed: false }).filter((h) => h.state !== 'working' && h.state !== 'queued').length}`);
  const open = store.listItems({ status: ['published', 'held'] });
  L.push(`收件箱：${open.filter((i) => i.status === 'published').length} 条未反应，${open.filter((i) => i.status === 'held').length} 条压后`);
  L.push(`预算：今日 token ${fmt(ctx.dayTokensUsed)} / ${fmt(v.dailyTokens)}，本月 ${fmt(ctx.monthTokensUsed)} / ${fmt(v.monthlyTokens)}；本小时唤醒 ${ctx.wakesThisHour} / ${v.maxChiefWakesPerHour}；今日候选 ${ctx.candidatesToday} / ${v.maxCandidatesPerDay}，第 3 档 ${ctx.nudgesToday[3]} / ${v.maxNudgesPerDay[3]}，第 4 档 ${ctx.nudgesToday[4]} / ${v.maxNudgesPerDay[4]}`);
  const ceiling = guard.ceiling(now);
  L.push(`守卫：安静时段 ${v.quietHours.length ? v.quietHours.map((q) => `${q.from}-${q.to}`).join(',') : '无'}；心跳 ${v.maxChiefSilenceHours}h；每次唤醒最多 ${v.maxToolCallsPerWake} 次工具；试用期 ${v.minTrialDays} 天；整理 ${v.consolidationAt}；${ceiling ? describeCeiling(ceiling) : '权威上限 无'}`);
  // 还会响的触发器：没用完次数、at 的还没触发过
  const triggers = store.listTriggers({ state: 'active' }).filter((t) => (t.maxFires === null || t.fires < t.maxFires) && !('at' in t.when && t.lastFiredAt && t.lastFiredAt >= t.when.at));
  const next = triggers.map((t) => ({ t, at: 'at' in t.when ? new Date(t.when.at).getTime() : 'every' in t.when && t.when.anchor ? nextEvery(t.when.every, t.when.anchor, t.lastFiredAt) : null })).filter((x) => x.at !== null).sort((a, b) => a.at! - b.at!);
  L.push(`触发器：${triggers.length} 条活跃${next.length ? `，最近的 ${localTime(new Date(next[0]!.at!))} ${next[0]!.t.id}「${next[0]!.t.why.slice(0, 40)}」` : ''}；订阅信号 ${triggers.filter((t) => 'signal' in t.when).map((t) => ('signal' in t.when ? t.when.signal.type : '')).join('、') || '无'}`);
  const goals = store.listGoals().filter((g) => g.state !== 'archived' && g.state !== 'done');
  L.push(`目标：${goals.filter((g) => g.kind === 'top').length} 个总目标，${goals.filter((g) => g.kind === 'small').length} 个小目标（trial ${goals.filter((g) => g.state === 'trial').length}）`);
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
