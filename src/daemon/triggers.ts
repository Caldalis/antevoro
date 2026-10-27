import type { Trigger, Signal, When, GuardValues, SignalFilter } from '../shared/types.ts';
import type { Store } from '../store/repo.ts';
import type { WakesPort } from './tools/types.ts';

// 触发器即数据（architecture-v3 §4.2）。两个来路：心智经 schedule_wake 写，daemon 校验；安装时的两条系统触发器。
// 求值是纯函数，没有副作用，可以离线对历史信号重放。

export interface TriggerMatch { triggerId: string; reason: string; deliver: string; coalesceMs: number; salience: 0 | 1 | 2 | 3 }

export function matchTriggers(triggers: Trigger[], now: Date, signals: Signal[]): TriggerMatch[] {
  const matches: TriggerMatch[] = [];
  const nowMs = now.getTime();
  for (const t of triggers) {
    if (t.state !== 'active') continue;
    if (t.lastFiredAt && nowMs - new Date(t.lastFiredAt).getTime() < t.cooldownMs) continue;
    if (t.expiresAt && new Date(t.expiresAt).getTime() < nowMs) continue;
    if (t.maxFires !== null && t.fires >= t.maxFires) continue;
    const hit = checkWhen(t, now, signals);
    if (hit) matches.push({ triggerId: t.id, reason: `${t.why}（${hit.detail}）`, deliver: t.deliver, coalesceMs: t.coalesceMs, salience: hit.salience });
  }
  return matches;
}

function checkWhen(t: Trigger, now: Date, signals: Signal[]): { detail: string; salience: 0 | 1 | 2 | 3 } | null {
  const when = t.when;
  const nowMs = now.getTime();
  if ('at' in when) {
    const at = new Date(when.at).getTime();
    if (nowMs < at) return null;
    if (t.lastFiredAt && new Date(t.lastFiredAt).getTime() >= at) return null;
    return { detail: `约在 ${when.at}`, salience: 1 };
  }
  if ('every' in when) {
    const every = parseDuration(when.every);
    if (!every) return null;
    const due = nextDue(every, when.anchor, t.lastFiredAt, t.createdAt);
    if (nowMs < due) return null;
    return { detail: `每 ${when.every}`, salience: 1 };
  }
  if ('signal' in when) {
    const w = when.signal;
    for (const sig of signals) {
      if (w.source && sig.source !== w.source) continue;
      if (!typeMatches(w.type, sig.type)) continue;
      if (w.minSalience !== null && w.minSalience !== undefined && sig.salience < w.minSalience) continue;
      if (w.filter?.length && !matchesFilter(sig, w.filter)) continue;
      return { detail: `信号 ${sig.type}：${sig.summary.slice(0, 80)}`, salience: sig.salience };
    }
    return null;
  }
  return null;   // cron / state / script：v3.3 未实现，validateTrigger 不放进来
}

// 周期触发的下一次到期：有锚点按锚点对齐，没有按创建时间；已触发过则从上次起算
export function nextDue(everyMs: number, anchor: string | null | undefined, lastFiredAt: string | null, createdAt: string): number {
  const base = anchor ? new Date(anchor).getTime() : new Date(createdAt).getTime() + everyMs;
  if (!lastFiredAt) return base;
  const last = new Date(lastFiredAt).getTime();
  if (!anchor) return last + everyMs;
  const k = Math.floor((last - base) / everyMs) + 1;
  return base + Math.max(k, 0) * everyMs;
}

export function parseDuration(s: string): number | null {
  const m = /^(\d+)\s*(m|min|h|d|w)$/.exec(String(s).trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = { m: 60_000, min: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 }[m[2]!]!;
  return n * unit;
}

function typeMatches(pattern: string, type: string): boolean {
  if (pattern.endsWith('*')) return type.startsWith(pattern.slice(0, -1));
  return pattern === type;
}

function matchesFilter(sig: Signal, filters: SignalFilter[]): boolean {
  const bag = sig as unknown as Record<string, unknown>;
  for (const f of filters) {
    const v = String(bag[f.path] ?? '');
    const ok = f.op === 'equals' ? v === f.value : f.op === 'startsWith' ? v.startsWith(f.value) : f.op === 'endsWith' ? v.endsWith(f.value) : v.includes(f.value);
    if (!ok) return false;
  }
  return true;
}

export function coalesce(matches: TriggerMatch[]): Array<{ deliver: string; triggers: string[]; reasons: string[]; urgent: boolean }> {
  const groups = new Map<string, { triggers: string[]; reasons: string[]; urgent: boolean }>();
  for (const m of matches) {
    const g = groups.get(m.deliver) ?? { triggers: [], reasons: [], urgent: false };
    g.triggers.push(m.triggerId); g.reasons.push(m.reason); g.urgent ||= m.salience === 3;
    groups.set(m.deliver, g);
  }
  return [...groups.entries()].map(([deliver, g]) => ({ deliver, ...g }));
}

// ---- 心智写触发器时的校验（§4.2）----

export interface ScheduleInput { when: unknown; why: string; goalId: string | null; expiresAt: string | null; maxFires: number | null; cooldownMs: number | null }

export function validateTrigger(input: ScheduleInput, guard: GuardValues, store: Store, now: Date): { ok: true; trigger: Trigger } | { ok: false; rejected: string } {
  const bad = (rejected: string) => ({ ok: false as const, rejected });
  if (!input.why?.trim()) return bad('why 必填');
  const w = input.when as Record<string, unknown> | null;
  if (!w || typeof w !== 'object') return bad('when 必须是对象');
  const keys = ['at', 'every', 'signal', 'cron', 'state', 'script'].filter((k) => k in w);
  if (keys.length !== 1) return bad('when 必须且只能有 at、every、signal 之一');
  if (keys[0] === 'cron' || keys[0] === 'state' || keys[0] === 'script') return bad(`when.${keys[0]} 在 v3.3 还不支持；周期用 every 加 anchor 表达`);
  let when: When;
  let maxFires = input.maxFires;
  if (keys[0] === 'at') {
    const t = new Date(String(w.at));
    if (Number.isNaN(t.getTime())) return bad('when.at 不是合法 ISO 时间');
    if (t.getTime() <= now.getTime()) return bad('when.at 已经过去了');
    when = { at: t.toISOString() }; maxFires = 1;
  } else if (keys[0] === 'every') {
    const ms = parseDuration(String(w.every));
    if (!ms) return bad('when.every 要像 "30m"、"6h"、"7d"');
    if (ms < guard.minEveryMs) return bad(`when.every 不能短于 ${Math.round(guard.minEveryMs / 60_000)} 分钟（守卫 minEveryMs）`);
    let anchor: string | null = null;
    if (w.anchor !== undefined && w.anchor !== null) {
      const a = new Date(String(w.anchor));
      if (Number.isNaN(a.getTime())) return bad('when.anchor 不是合法 ISO 时间');
      anchor = a.toISOString();
    }
    when = { every: String(w.every), anchor };
  } else {
    const s = w.signal as Record<string, unknown> | null;
    if (!s || typeof s !== 'object' || !s.type) return bad('when.signal 必须带 type');
    const ms = s.min_salience ?? s.minSalience;
    if (ms !== undefined && ms !== null && ![0, 1, 2, 3].includes(Number(ms))) return bad('min_salience 只能是 0 到 3');
    when = { signal: { source: s.source ? String(s.source) : null, type: String(s.type), filter: Array.isArray(s.filter) ? (s.filter as SignalFilter[]) : null, minSalience: ms === undefined || ms === null ? null : Number(ms) } };
  }
  if (input.expiresAt) {
    const e = new Date(input.expiresAt);
    if (Number.isNaN(e.getTime())) return bad('expires_at 不是合法 ISO 时间');
    if (e.getTime() <= now.getTime()) return bad('expires_at 已经过去了');
  }
  if (input.goalId) {
    const g = store.getGoal(input.goalId);
    if (!g) return bad(`goal_id ${input.goalId} 不存在`);
    if (g.state === 'archived' || g.state === 'done') return bad(`goal_id ${input.goalId} 已是 ${g.state}`);
  }
  if (!input.expiresAt && !maxFires && !input.goalId) return bad('必须有 expires_at 或 max_fires，或挂在一个活跃目标上');
  const bucket = store.listTriggers({ state: 'active' }).filter((t) => t.by === 'chief' && (t.goalId ?? null) === (input.goalId ?? null));
  if (bucket.length >= guard.maxTriggersPerGoal) return bad(`${input.goalId ? `目标 ${input.goalId}` : '不挂目标'}的活跃触发器已有 ${bucket.length} 条，上限 ${guard.maxTriggersPerGoal}；先 cancel_wake 一条`);
  const cooldown = keys[0] === 'at' ? 0 : Math.max(input.cooldownMs ?? guard.minCooldownMs, guard.minCooldownMs);
  return {
    ok: true,
    trigger: {
      id: `trg-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 5)}`, by: 'chief', goalId: input.goalId ?? null, why: input.why.trim(),
      when, deliver: 'chief', coalesceMs: 60_000, cooldownMs: cooldown, maxFires: maxFires ?? null, expiresAt: input.expiresAt ?? null,
      tokensPerFire: null, state: 'active', fires: 0, failures: 0, createdAt: now.toISOString(), lastFiredAt: null,
    },
  };
}

export class TriggerPort implements WakesPort {
  private store: Store;
  private guard: () => GuardValues;
  private now: () => Date;
  constructor(store: Store, guard: () => GuardValues, now: () => Date) { this.store = store; this.guard = guard; this.now = now; }

  schedule(input: ScheduleInput) {
    const r = validateTrigger(input, this.guard(), this.store, this.now());
    if (!r.ok) return r;
    this.store.insertTrigger(r.trigger);
    this.store.appendEpisode({ ts: this.now().toISOString(), kind: 'system', refId: r.trigger.id, text: `心智约了下次醒 ${r.trigger.id}：${JSON.stringify(r.trigger.when)}。为什么：${r.trigger.why}`, meta: {} });
    return { ok: true as const, triggerId: r.trigger.id, when: r.trigger.when, cooldownMs: r.trigger.cooldownMs };
  }

  cancel(triggerId: string, why: string) {
    const t = this.store.listTriggers().find((x) => x.id === triggerId);
    if (!t) return { ok: false as const, rejected: `触发器 ${triggerId} 不存在` };
    if (t.by !== 'chief') return { ok: false as const, rejected: `${triggerId} 是 ${t.by} 的触发器，心智不能取消；系统触发器的时间可经 request_guard_change 改` };
    this.store.updateTrigger(triggerId, { state: 'disabled' });
    this.store.appendEpisode({ ts: this.now().toISOString(), kind: 'system', refId: triggerId, text: `心智取消了 ${triggerId}：${why}`, meta: {} });
    return { ok: true as const };
  }
}
