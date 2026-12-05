import type { Trigger, Signal, When, GuardValues, SignalFilter, FramingKind } from '../shared/types.ts';
import { FRAMING_KINDS } from '../shared/types.ts';
import type { Store } from '../store/repo.ts';
import type { WakesPort } from './tools/types.ts';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// 触发器即数据（architecture-v3 §4.2）。两个来路：心智经 schedule_wake 写，daemon 校验；安装时的两条系统触发器。
// 求值是纯函数，没有副作用，可以离线对历史信号重放。
// state 与 script 两种（2026-11-17 补）：state 对 state/*.json 的一条断言，script 是心智写的谓词脚本（§4.5）。
// 两者都是边沿触发：条件从"不成立"变"成立"才算一次，一直成立不会每个冷却期都叫醒。
// 闩（latched）记在触发器那一行上：真的叫醒了才闩上（tick 的 markFired），条件落回不成立才松开。
// 所以重启不会把一直成立的条件再报一遍，被紧急停止挡下的那次解除后照样响，冷却期内"落下又起来"冷却一过就响。

export interface TriggerMatch { triggerId: string; reason: string; deliver: string; coalesceMs: number; salience: 0 | 1 | 2 | 3 }

export interface TriggerEvalCtx {
  stateDir: string | null;                                            // state/*.json 的位置；null 即 state 触发器一律不成立
  scripts: Map<string, { fire: boolean; salience: 0 | 1 | 2 | 3; note: string }>;   // 脚本最近一次求值的结果，由 tick 递进来
  unlatch: (triggerId: string) => void;                               // 条件落回不成立：松开闩，下次成立才算新的一次
  signalsSince?: (since: string) => Signal[];                         // 历史信号：防抖与阈值的触发器要按库里的一段时间求值（D79）
}

// 还响得了：没被禁用、没过期、次数没用完
export function isLive(t: Trigger, nowMs: number): boolean {
  if (t.state !== 'active') return false;
  if (t.expiresAt && new Date(t.expiresAt).getTime() < nowMs) return false;
  return t.maxFires === null || t.fires < t.maxFires;
}

export function matchTriggers(triggers: Trigger[], now: Date, signals: Signal[], ctx?: TriggerEvalCtx): TriggerMatch[] {
  const matches: TriggerMatch[] = [];
  const nowMs = now.getTime();
  for (const t of triggers) {
    if (!isLive(t, nowMs)) continue;
    // 冷却里也照样求值：state/script 的条件落下去要松闩，只是不叫醒
    const hit = checkWhen(t, now, signals, ctx);
    if (t.lastFiredAt && nowMs - new Date(t.lastFiredAt).getTime() < t.cooldownMs) continue;
    if (hit) matches.push({ triggerId: t.id, reason: `${t.why}（${hit.detail}）`, deliver: t.deliver, coalesceMs: t.coalesceMs, salience: hit.salience });
  }
  return matches;
}

function checkWhen(t: Trigger, now: Date, signals: Signal[], ctx?: TriggerEvalCtx): { detail: string; salience: 0 | 1 | 2 | 3 } | null {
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
    const matched = (sig: Signal): boolean =>
      (!w.source || sig.source === w.source) && typeMatches(w.type, sig.type)
      && (w.minSalience === null || w.minSalience === undefined || sig.salience >= w.minSalience)
      && (!w.filter?.length || matchesFilter(sig, w.filter));
    const q = w.quietForMin ?? null;
    const cnt = w.count ?? null;
    if (q === null && cnt === null) {
      for (const sig of signals) {
        if (matched(sig)) return { detail: `信号 ${sig.type}：${sig.summary.slice(0, 80)}`, salience: sig.salience };
      }
      return null;
    }
    // 防抖（quiet_for_min）与阈值（count + within_min）：按库里的信号史求值，是纯读。
    // 成立 = 这段动静出现过、并且已经停了 q 分钟没有新的 / 或窗口里凑够了 count 条；起来一次就闩上，新动静落下再算
    if (!ctx?.signalsSince) return null;
    const win = w.withinMin ?? null;
    const createdAt = new Date(t.createdAt).getTime();
    const since = new Date(Math.max(createdAt, nowMs - 7 * 86_400_000)).toISOString();
    const hist = ctx.signalsSince(since).filter(matched);
    const lastTs = hist.length ? new Date(hist[hist.length - 1]!.ts).getTime() : null;
    const quietOk = q === null ? true : lastTs !== null && nowMs - lastTs >= q * 60_000;
    const burstOk = cnt === null ? true : hist.filter((s) => nowMs - new Date(s.ts).getTime() <= (win ?? 15) * 60_000).length >= cnt;
    const holds = quietOk && burstOk && (lastTs !== null || cnt !== null);
    if (!risingEdge(t, holds, ctx)) return null;
    const last = hist[hist.length - 1];
    return {
      detail: `信号 ${w.type}${q !== null ? `，停了 ${q} 分钟` : ''}${cnt !== null ? `，${win ?? 15} 分钟内 ${cnt} 条` : ''}${last ? `：${last.summary.slice(0, 80)}` : ''}`,
      salience: last?.salience ?? 1,
    };
  }
  if ('state' in when) {
    if (!ctx) return null;
    const s = resolveState(ctx.stateDir, when.state.query);
    if (s === 'unreadable') return null;
    if (!risingEdge(t, s.found && sameJson(s.value, when.state.expect), ctx)) return null;
    return { detail: `状态 ${when.state.query} = ${JSON.stringify(s.value).slice(0, 120)}`, salience: 1 };
  }
  if ('script' in when) {
    if (!ctx) return null;
    const r = ctx.scripts.get(t.id);
    if (!r || !risingEdge(t, r.fire, ctx)) return null;
    return { detail: r.note ? `脚本：${r.note.slice(0, 120)}` : '脚本说了要醒', salience: r.salience };
  }
  return null;
}

// 成立且这一段还没叫醒过才算命中；落回不成立就松闩。闩上是 tick 在真的叫醒时做的，这里只松不闩
function risingEdge(t: Trigger, holds: boolean, ctx: TriggerEvalCtx): boolean {
  if (holds) return !t.latched;
  if (t.latched) ctx.unlatch(t.id);
  return false;
}

// 状态断言：query 形如 "perception:alive"（state/perception.json 的 alive）；找不到文件或路径就是"不成立"。
// 文件在但读不成 JSON（别的进程正写到一半）是"不知道"：这一拍不判，免得把半截文件当成条件落下去、下一拍又报一次
function resolveState(stateDir: string | null, query: string): { found: boolean; value: unknown } | 'unreadable' {
  if (!stateDir) return { found: false, value: undefined };
  const i = query.indexOf(':');
  if (i <= 0) return { found: false, value: undefined };
  const file = join(stateDir, `${query.slice(0, i).replace(/[^\w.-]/g, '')}.json`);
  if (!existsSync(file)) return { found: false, value: undefined };
  let v: unknown;
  try { v = JSON.parse(readFileSync(file, 'utf8')); } catch { return 'unreadable'; }
  for (const seg of query.slice(i + 1).split('.').filter(Boolean)) {
    if (v === null || typeof v !== 'object') return { found: false, value: undefined };
    v = (v as Record<string, unknown>)[seg];
    if (v === undefined) return { found: false, value: undefined };
  }
  return { found: true, value: v };
}

function sameJson(a: unknown, b: unknown): boolean {
  try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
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

// 边沿触发的触发器：state、script，以及带防抖/阈值的 signal（D79）。闩记在触发器行上，叫醒了才闩上
export const usesLatch = (w: When): boolean => 'state' in w || 'script' in w || ('signal' in w && ((w.signal.quietForMin ?? null) !== null || (w.signal.count ?? null) !== null));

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

export interface ScheduleInput { when: unknown; why: string; goalId: string | null; expiresAt: string | null; maxFires: number | null; cooldownMs: number | null; onWake?: string[] | null }

export function validateTrigger(input: ScheduleInput, guard: GuardValues, store: Store, now: Date): { ok: true; trigger: Trigger; scriptCode: string | null } | { ok: false; rejected: string } {
  const bad = (rejected: string) => ({ ok: false as const, rejected });
  if (!input.why?.trim()) return bad('why 必填');
  const w = input.when as Record<string, unknown> | null;
  if (!w || typeof w !== 'object') return bad('when 必须是对象');
  const keys = ['at', 'every', 'signal', 'cron', 'state', 'script'].filter((k) => k in w);
  if (keys.length !== 1) return bad('when 必须且只能有 at、every、signal、state、script 之一');
  if (keys[0] === 'cron') return bad('when.cron 还不支持；周期用 every 加 anchor 表达');
  let when: When;
  let maxFires = input.maxFires;
  let scriptCode: string | null = null;
  if (keys[0] === 'at') {
    const t = new Date(String(w.at));
    if (Number.isNaN(t.getTime())) return bad('when.at 不是合法 ISO 时间');
    if (t.getTime() <= now.getTime()) return bad('when.at 已经过去了');
    when = { at: t.toISOString() }; maxFires = 1;
  } else if (keys[0] === 'every') {
    const ms = parseDuration(String(w.every));
    if (!ms) return bad('when.every 要像 "30m"、"6h"、"7d"');
    let anchor: string | null = null;
    if (w.anchor !== undefined && w.anchor !== null) {
      const a = new Date(String(w.anchor));
      if (Number.isNaN(a.getTime())) return bad('when.anchor 不是合法 ISO 时间');
      anchor = a.toISOString();
    }
    when = { every: String(w.every), anchor };
  } else if (keys[0] === 'state') {
    const s = w.state as Record<string, unknown> | null;
    if (!s || typeof s !== 'object') return bad('when.state 要像 {"query": "lark:calendar.ok", "expect": true}');
    const q = String(s.query ?? '');
    if (!/^[\w.-]+:.+$/.test(q)) return bad('when.state.query 要形如 "lark:calendar.ok"（state/<名>.json 里的一条路径，点在键上用 .）');
    if (!('expect' in s)) return bad('when.state.expect 必填：要等的值（true、数字、字符串）');
    when = { state: { query: q, expect: s.expect } };
  } else if (keys[0] === 'script') {
    const s = w.script as Record<string, unknown> | null;
    if (!s || typeof s !== 'object') return bad('when.script 要像 {"code": "…", "every": "6h"}');
    const code = typeof s.code === 'string' ? s.code.trim() : '';
    if (!code) return bad('when.script.code 必填：一段 TS/JS 谓词，stdout 输出一行 JSON {"fire": boolean, "salience": 1, "note": "…"}');
    if (code.length > 20_000) return bad('脚本太长（上限 20000 字符）');
    if (/\b(child_process|execSync|spawnSync|exec\()/.test(code)) return bad('脚本不许起进程（child_process/exec）；它只能读 state、读工作区文件、算，然后输出一行 JSON');
    const ms = parseDuration(String(s.every ?? '15m'));
    if (!ms || ms < 60_000) return bad('when.script.every 要像 "15m"、"6h"（不低于 1 分钟）');
    when = { script: { path: '', every: String(s.every ?? '15m') } };
    scriptCode = code;
  } else {
    const s = w.signal as Record<string, unknown> | null;
    if (!s || typeof s !== 'object' || !s.type) return bad('when.signal 必须带 type');
    const ms = s.min_salience ?? s.minSalience;
    if (ms !== undefined && ms !== null && ![0, 1, 2, 3].includes(Number(ms))) return bad('min_salience 只能是 0 到 3');
    const qi = s.quiet_for_min ?? s.quietForMin;
    const quietForMin = qi === undefined || qi === null ? null : Number(qi);
    if (quietForMin !== null && (!Number.isInteger(quietForMin) || quietForMin < 1 || quietForMin > 1440)) return bad('quiet_for_min 要是 1 到 1440 之间的整数（分钟）');
    const cn = s.count;
    const count = cn === undefined || cn === null ? null : Number(cn);
    if (count !== null && (!Number.isInteger(count) || count < 1 || count > 100)) return bad('count 要是 1 到 100 之间的整数');
    const wi = s.within_min ?? s.withinMin;
    const withinMin = wi === undefined || wi === null ? null : Number(wi);
    if (count !== null && withinMin === null) return bad('count 要和 within_min 一起给：多少分钟之内凑够几条');
    if (withinMin !== null && (!Number.isInteger(withinMin) || withinMin < 1 || withinMin > 1440)) return bad('within_min 要是 1 到 1440 之间的整数（分钟）');
    when = { signal: { source: s.source ? String(s.source) : null, type: String(s.type), filter: Array.isArray(s.filter) ? (s.filter as SignalFilter[]) : null, minSalience: ms === undefined || ms === null ? null : Number(ms), ...(quietForMin !== null ? { quietForMin } : {}), ...(count !== null ? { count, withinMin } : {}) } };
  }
  let onWake: FramingKind[] | null = null;
  if (input.onWake && input.onWake.length) {
    const badKinds = input.onWake.filter((k) => !FRAMING_KINDS.includes(k as FramingKind));
    if (badKinds.length) return bad(`on_wake 只能是 ${FRAMING_KINDS.join('、')}；不认识：${badKinds.join('、')}`);
    onWake = [...new Set(input.onWake)] as FramingKind[];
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
  if (!input.expiresAt && !maxFires && !input.goalId && !keys.includes('at')) {
    // 周期性的、订阅信号的，不挂目标也不给到期都可以：它们在什么都不做的时候不会叫醒任何东西，
    // 真响得勤了守卫的每小时上限会推迟。只提示，不拒绝
  }
  const cooldown = keys[0] === 'at' ? 0 : Math.max(input.cooldownMs ?? 15 * 60_000, 60_000);
  return {
    ok: true as const,
    trigger: {
      id: `trg-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 5)}`, by: 'chief', goalId: input.goalId ?? null, why: input.why.trim(),
      when, deliver: 'chief', coalesceMs: 60_000, cooldownMs: cooldown, maxFires: maxFires ?? null, expiresAt: input.expiresAt ?? null,
      tokensPerFire: null, state: 'active', fires: 0, failures: 0, createdAt: now.toISOString(), lastFiredAt: null, ...(onWake ? { onWake } : {}),
    },
    scriptCode,
  };
}

// signal 触发器的类型核对（D79）：写错的类型永远不响也不报错。外部系统（ci 等）投的类型库里可能还没有，所以只提醒不拒绝
const BUILTIN_SIGNAL_TYPES = ['user.told', 'user.reacted', 'user.configured', 'user.returned', 'shell.opened', 'inbox.read', 'system.started', 'system.sleep', 'system.wake', 'memory.edited', 'guard.ceiling_lifted', 'git.committed', 'fs.userEdited', 'fs.docChanged', 'decide.stale', 'hand.finished', 'hand.blocked', 'hand.failed', 'app.front', 'app.launched', 'app.quit', 'browser.tab', 'calendar.upcoming', 'calendar.changed', 'calendar.starting', 'meeting.started', 'meeting.ended', 'lark.mentioned', 'lark.mentioned_all'];

function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j]!;
      prev[j] = Math.min(up + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length]!;
}

export function signalTypeWarning(store: Store, type: string): string | null {
  const known = [...new Set([...BUILTIN_SIGNAL_TYPES, ...store.knownSignalTypes()])];
  const prefix = type.endsWith('*');
  if (prefix ? known.some((k) => k.startsWith(type.slice(0, -1))) : known.includes(type)) return null;
  const limit = Math.max(2, Math.floor(type.length / 4));
  const near = prefix ? [] : known.map((k) => ({ k, d: editDistance(type.toLowerCase(), k.toLowerCase()) })).filter((x) => x.d <= limit).sort((a, b) => a.d - b.d).slice(0, 3).map((x) => x.k);
  return `库里和代码里都从没出现过信号类型「${type}」：它只在外部系统投这种信号时才响，拼错了永远不会响也不报错。${near.length ? `像的有：${near.join('、')}。` : ''}用 signals 工具看现有的类型`;
}

export class TriggerPort implements WakesPort {
  private store: Store;
  private guard: () => GuardValues;
  private now: () => Date;
  private home: string | null;
  constructor(store: Store, guard: () => GuardValues, now: () => Date, home: string | null = null) { this.store = store; this.guard = guard; this.now = now; this.home = home; }

  schedule(input: ScheduleInput) {
    const r = validateTrigger(input, this.guard(), this.store, this.now());
    if (!r.ok) return r;
    const trigger = r.trigger;
    // script 触发器：先把代码落到 triggers/<id>.ts，再把路径写进 when；写失败就整个拒掉，不留半条
    if (r.scriptCode && 'script' in trigger.when) {
      if (!this.home) return { ok: false as const, rejected: 'script 触发器需要数据目录（home）' };
      const dir = join(this.home, 'triggers');
      const path = join(dir, `${trigger.id}.ts`);
      try { mkdirSync(dir, { recursive: true }); writeFileSync(path, r.scriptCode); } catch (e) { return { ok: false as const, rejected: `脚本没写下来：${e instanceof Error ? e.message : e}` }; }
      trigger.when = { script: { path, every: trigger.when.script.every } };
    }
    this.store.insertTrigger(trigger);
    this.store.appendEpisode({ ts: this.now().toISOString(), kind: 'system', refId: trigger.id, text: `心智约了下次醒 ${trigger.id}：${JSON.stringify(trigger.when)}。为什么：${trigger.why}`, meta: {} });
    const warning = 'signal' in trigger.when ? signalTypeWarning(this.store, trigger.when.signal.type) : null;
    return { ok: true as const, triggerId: trigger.id, when: trigger.when, cooldownMs: trigger.cooldownMs, ...(warning ? { warning } : {}) };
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
