import { isDeepStrictEqual } from 'node:util';
import type { Store } from '../../store/repo.ts';
import type { Memory } from '../memory.ts';
import type { Capability, GuardValues, Hand, Level, ToolCallRecord } from '../../shared/types.ts';
import type { ToolContext, ToolDef, ToolResult } from '../tools/types.ts';
import { DEFAULT_GUARD } from '../../shared/types.ts';
import { storeAsOf } from '../asof.ts';
import { summarizeChanges } from '../hands.ts';
import { describeVerification } from '../verify.ts';
import { levelRank, DEFAULT_GOAL, ceilingAt, type Ceiling } from '../record.ts';
import { defaultAuthority } from '../tools/goals.ts';
import { recall } from '../tools/memory.ts';
import { introspect } from '../tools/introspect.ts';
import { signals, triggers } from '../tools/signals.ts';
import { checkGrantRequest } from '../tools/grant.ts';
import { searchResult, fetchResult, pageFromRow } from '../web/index.ts';

// 回放的 dry-run 应答（architecture-v3 §11）：daemon 从记录应答，不执行。
// 动手的工具按原顺序取下一条记录，点名了对象（目标、手、条目）的只取同一个对象的：accepted 且完整就原样回；rejected 只有参数一模一样才回同样的拒绝（拒绝理由跟参数绑着）。
// 查库就能答的参数一样才用记录，变了就按原唤醒那一刻现读（asof.ts）：之后记的不出现、之后被取代或归档的当作还活着、不计回想次数、不处置手。
// 看现场的工具（屏幕、文件、插件）再看也看不到当时的：只认同一次查看的记录。
// 这次唤醒自己派的手按它在原唤醒结束前到达的状态应答（手常常在心智醒着时就跑完了）；回放里新派的手是合成的，hand_status 看到它一直在跑。
// 其余合成一个样子对的 ok，id 的样子和真的一样，模型分不出来。权威只管落地那一刻，回放里没有落地，所以派手、端 decide 都不看等级。

export type AnswerFrom = 'record' | 'live' | 'synth';
export interface Answer { result: ToolResult; from: AnswerFrom }

const LIVE_HANDLERS = new Map<string, ToolDef>([recall, introspect, signals, triggers].map((d) => [d.spec.name, d]));   // 只读，直接用真的那份实现
const DB_TOOLS = new Set([...LIVE_HANDLERS.keys(), 'hand_status', 'verify_memory', 'update_memory']);   // 后两件只核对那条记忆当时在不在，不写
const WEB_TOOLS = new Set(['web_search', 'web_fetch']);
const SCENE_TOOLS = new Map([['look', '看不到当时的屏幕'], ['screenshot', '看不到当时的屏幕'], ['observe', '看不到当时的现场'], ['read_doc', '读不到文件当时的内容'], ['plugin_query', '不去查插件']]);

const no = (rejected: string): ToolResult => ({ ok: false, rejected });

export class DryRun {
  private recorded: ToolCallRecord[];
  private used = new Set<string>();
  private store: Store;
  private memory: Memory;
  private at: Date;              // 原唤醒的时刻：验证 until、截断现读
  private endedAt: string;       // 原唤醒结束的时刻：它派的手到这时为止的状态算数
  private wakeId: string;
  private env: { guard: GuardValues; repos: string[] };
  private synthHands = new Map<string, Record<string, unknown>>();
  private remembered = new Set<string>();   // 回放里 remember 给出去的编号
  readonly counts: Record<AnswerFrom, number> = { record: 0, live: 0, synth: 0 };

  constructor(recorded: ToolCallRecord[], store: Store, memory: Memory, wake: { id: string; ts: string; durationMs: number | null }, env: { guard?: GuardValues; repos?: string[] } = {}) {
    this.recorded = recorded; this.store = store; this.memory = memory; this.wakeId = wake.id;
    this.env = { guard: env.guard ?? DEFAULT_GUARD, repos: env.repos ?? [] };
    this.at = new Date(wake.ts);
    this.endedAt = new Date(this.at.getTime() + (wake.durationMs ?? 0)).toISOString();
  }

  answer(tool: string, args: Record<string, unknown>): Answer {
    const rec = SCENE_TOOLS.has(tool) ? null : this.take(tool, args);
    let a: Answer;
    if (rec) a = { result: rec.result as ToolResult, from: 'record' };
    else if (WEB_TOOLS.has(tool)) a = this.web(tool, args);
    else if (SCENE_TOOLS.has(tool)) a = this.scene(tool, args);
    else if (DB_TOOLS.has(tool)) a = { result: this.live(tool, args), from: 'live' };
    else a = { result: tool === 'request_hand_grant' ? this.grant(args) : synthesize(tool, args, this.at), from: 'synth' };
    if (tool === 'dispatch_hand' && a.from === 'synth' && a.result.ok) {
      const id = String(a.result.handId);
      this.synthHands.set(id, { id, goalId: args.goal_id ?? null, repo: args.repo ?? null, dir: args.dir ?? null, state: 'working', what: args.what, why: args.why, isolation: args.isolation, network: args.network ?? true, startedAt: this.at.toISOString(), finishedAt: null, report: null, changes: null, risk: null, verification: null, tokensUsed: 0, disposed: false, worktree: null, branch: null });
    }
    if (tool === 'remember' && a.result.ok) this.remembered.add(String(a.result.id));
    this.counts[a.from]++;
    return a;
  }

  // 这一次该用哪条记录：查的要参数一样；动手的按原顺序取下一条，对象不同的不算
  private take(tool: string, args: Record<string, unknown>): ToolCallRecord | null {
    const unused = this.recorded.filter((c) => c.tool === tool && !this.used.has(c.id));
    const same = (c: ToolCallRecord) => isDeepStrictEqual(c.args, args);
    const rec = unused.find(DB_TOOLS.has(tool) || WEB_TOOLS.has(tool) ? same : (c) => targetOf(c.args) === targetOf(args));
    if (!rec) return null;
    this.used.add(rec.id);
    return !isTruncated(rec.result) && (rec.outcome === 'accepted' || same(rec)) ? rec : null;
  }

  // 同样的东西当时看过就按次序给（多看的给最后一次；记录截短了给留下的那一截），没看过的说拿不到
  private scene(tool: string, args: Record<string, unknown>): Answer {
    const seen = this.recorded.filter((c) => c.tool === tool && isDeepStrictEqual(c.args, args));
    const rec = seen.find((c) => !this.used.has(c.id)) ?? seen.at(-1);
    if (!rec) return { result: no(`回放${SCENE_TOOLS.get(tool)}：原唤醒没有这样看过`), from: 'synth' };
    this.used.add(rec.id);
    if (!isTruncated(rec.result)) return { result: rec.result as ToolResult, from: 'record' };
    return { result: { ok: true, partial: (rec.result as { truncated: string }).truncated, note: '记录只留下开头这一截，后面的没有了' }, from: 'record' };
  }

  private live(tool: string, a: Record<string, unknown>): ToolResult {
    const at = this.at.toISOString();
    const then = storeAsOf(this.store, at);
    const real = LIVE_HANDLERS.get(tool);
    if (real) {
      const past = this.memory.asOf(this.at);
      const ctx = {
        store: then, now: () => this.at, guard: this.env.guard, workspace: { roots: this.env.repos, repos: () => [] },
        memory: { recall: (q: Parameters<Memory['recall']>[0], now: Date) => past.recall(q, now, { touch: false }) },
      } as unknown as ToolContext;
      return real.handle(a, ctx) as ToolResult;
    }
    if (tool === 'verify_memory' || tool === 'update_memory') {
      const id = String(a.id);
      const status = this.remembered.has(id) ? 'active' : then.getMemory(id)?.status;
      if (status !== 'active') return no(status ? `${id} 已是 ${status}，${tool === 'verify_memory' ? '不能核对' : '不能改标记'}` : `${id} 不存在`);
      return tool === 'verify_memory' ? { ok: true, id, how: a.how } : { ok: true, id, volatile: a.volatile === true, why: a.why };
    }
    if (typeof a.hand_id === 'string') {
      const synth = this.synthHands.get(a.hand_id);
      if (synth) return { ok: true, hand: { ...synth, verification_summary: null } };
      const h = this.handThen(a.hand_id);
      if (!h) return { ok: true, hand: null, error: `手 ${a.hand_id} 不存在` };
      return { ok: true, hand: { ...h, verification_summary: h.worktree ? describeVerification(h.verification) : null } };
    }
    const hands = [...this.synthHands.values(), ...this.store.listHands({ limit: 50 }).filter((h) => !h.startedAt || h.startedAt <= at || h.wakeId === this.wakeId).map((h) => this.asThen(h))].slice(0, 10);
    return { ok: true, hands: hands.map((h) => ({ id: h.id, goalId: h.goalId, repo: h.repo, state: h.state, what: h.what, startedAt: h.startedAt, finishedAt: h.finishedAt, changes: summarizeChanges(h.changes as never), risk: (h.risk as { level?: string } | null)?.level ?? null, verified: h.verification ? (h.verification as { ok: boolean }).ok : null, tokensUsed: h.tokensUsed, disposed: h.disposed })) };
  }

  // 联网不重跑：原唤醒里查过同一个词、抓过同一个网址，就把当时记下的全文原样给（翻页、要链接按这次的参数切）；没查过的不联网
  private web(tool: string, a: Record<string, unknown>): Answer {
    const kind = tool === 'web_search' ? 'search' : 'fetch';
    let input = String((kind === 'search' ? a.query : a.url) ?? '').trim();
    if (kind === 'fetch') { try { const u = new URL(input); u.hash = ''; input = u.toString(); } catch { /* 原样找 */ } }
    const row = this.store.findWebCall(this.wakeId, kind, input);
    const page = row ? pageFromRow(row) : null;
    if (row && kind === 'search') return { result: searchResult(row), from: 'record' };
    if (page) return { result: fetchResult(page, a as { url: string }), from: 'record' };
    return { result: no('回放不联网：原唤醒没有查过这个，拿不到结果'), from: 'synth' };
  }

  // 申请放行：按那一刻的手核对；回放里新派的手一直在跑
  private grant(a: Record<string, unknown>): ToolResult {
    const id = String(a.hand_id);
    if (this.synthHands.has(id)) return no(`手 ${id} 还在跑，等它停了再申请`);
    const h = this.handThen(id);
    if (!h) return no(`手 ${id} 不存在`);
    const p = checkGrantRequest(h, a.grants, this.env.repos);
    if (!p.ok) return no(p.why);
    const level = p.credential ? 'R3' : 'R1';
    return { ok: true, itemId: fakeId('item', this.at), nudge: 2, badges: [level, '放行'], r_level: level };
  }

  private handThen(id: string): Hand | null {
    const h = this.store.getHand(id);
    if (!h || (h.startedAt && h.startedAt > this.at.toISOString() && h.wakeId !== this.wakeId)) return null;
    return this.asThen(h);
  }

  // 原唤醒结束之后才停的手，当时还在跑
  private asThen<H extends { wakeId: string | null; finishedAt: string | null }>(h: H): H {
    const cutoff = h.wakeId === this.wakeId ? this.endedAt : this.at.toISOString();
    return (h.finishedAt ?? '') > cutoff ? { ...h, state: 'working', finishedAt: null, report: null, changes: null, risk: null, verification: null } : h;
  }
}

// 一次调用点名的对象：目标、记忆、触发器的 id，手，条目；提目标的分总目标和小目标（两种答法不同）；没点名的都算一类
function targetOf(args: unknown): unknown {
  const a = (args ?? {}) as Record<string, unknown>;
  return a.id ?? a.hand_id ?? a.item_id ?? a.kind ?? null;
}

// 某目标某能力在某一刻的权威：从默认值（小目标从它服务的总目标当时的最低值）起，按变更史里到那一刻为止的 authority 补丁重放
export function authorityAsOf(store: Store, goalId: string, capability: Capability, at: string): Level {
  const g = store.getGoal(goalId) ?? store.getGoal(DEFAULT_GOAL);
  if (!g) return 'L0';
  if (g.createdAt > at) return 'L0';
  let level: Level = g.kind === 'small' && g.serves.length
    ? g.serves.map((id) => authorityAsOf(store, id, capability, g.createdAt)).reduce((m, l) => (levelRank(l) < levelRank(m) ? l : m))
    : defaultAuthority()[capability];
  for (const h of g.history) {
    if (h.ts > at) break;
    const auth = (h.patch as { authority?: Partial<Record<Capability, Level>> }).authority;
    if (auth?.[capability]) level = auth[capability]!;
  }
  return level;
}

// 守卫的权威上限在某一刻的值：守卫改动都进经历（meta.guardKey），按序重放到那一刻
export function ceilingAsOf(store: Store, at: Date): Ceiling | null {
  const guard = { authorityCeiling: '' as '' | Level, authorityCeilingUntil: '', trustMode: 'auto' as 'auto' | 'open' | 'bypass' };
  for (const e of store.listEpisodes({ until: at.toISOString(), kinds: ['system'], limit: 100_000 }).reverse()) {
    const key = e.meta.guardKey;
    if (key === 'authorityCeiling') guard.authorityCeiling = String(e.meta.value ?? '') as '' | Level;
    if (key === 'authorityCeilingUntil') guard.authorityCeilingUntil = String(e.meta.value ?? '');
    if (key === 'trustMode') guard.trustMode = String(e.meta.value ?? 'auto') as 'auto' | 'open' | 'bypass';
  }
  return ceilingAt(guard, at);
}

export function isTruncated(result: unknown): boolean {
  return !!result && typeof result === 'object' && 'truncated' in (result as object) && Object.keys(result as object).length === 1;
}

const fakeId = (prefix: string, at: Date) => `${prefix}-${at.getTime().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

// 没有记录可用时的应答：形状照着真工具的返回
export function synthesize(tool: string, a: Record<string, unknown>, at: Date): ToolResult {
  switch (tool) {
    case 'remember': return { ok: true, id: fakeId('mem', at), superseded: a.supersedes ?? null };
    case 'forget': case 'steer_hand': case 'stop_hand': case 'cancel_wake': case 'hold_item': case 'drop_item': return { ok: true };
    case 'nudge_item': return { ok: true, wanted: Number(a.nudge ?? 0), delivered: Math.min(Number(a.nudge ?? 0), 1) };
    case 'propose_goal':
      return a.kind === 'top'
        ? { ok: true, itemId: fakeId('item', at), nudge: 1, badges: [] }
        : { ok: true, goal_id: fakeId('goal', at), state: 'trial', trial_until: new Date(at.getTime() + 3 * 86_400_000).toISOString() };
    case 'update_goal': {
      const patch = Object.fromEntries(Object.entries((a.patch ?? {}) as Record<string, unknown>).filter(([, v]) => v !== null));   // 给 null 就是没给
      if (!Object.keys(patch).length) return { ok: false, rejected: 'patch 为空' };
      if (patch.authority) return { ok: true, pending_user: true, item_id: fakeId('item', at), note: '权限升级要用户 Y' };
      return { ok: true, goal_id: a.id, applied: patch };
    }
    case 'schedule_wake': return { ok: true, triggerId: fakeId('trg', at) };
    case 'sleep': {
      if (a.until) {
        const t = new Date(String(a.until));
        if (Number.isNaN(t.getTime())) return { ok: false, rejected: 'until 不是合法的 ISO 时间' };
        if (t.getTime() <= at.getTime()) return { ok: false, rejected: 'until 已经过去了' };
      }
      return { ok: true, until: a.until ? new Date(String(a.until)).toISOString() : null, note: '这次唤醒结束。用一两句话写下你想让下次的自己知道的事，然后停。' };
    }
    case 'dispatch_hand': return { ok: true, handId: fakeId('hand', at), repo: a.repo ?? null, dir: a.dir ?? null, note: '手已派出，异步运行；它停了你会被叫醒' };
    case 'discard_hand': return { ok: true, hand_id: a.hand_id, discarded_worktree: true };
    case 'publish': return { ok: true, itemId: fakeId('item', at), nudge: a.nudge ?? 1, badges: [], r_level: a.action ? 'R2' : a.hand_id ? 'R1' : null };
    case 'ask_user': return { ok: true, itemId: fakeId('item', at), deliveredTo: 'inbox' };
    case 'request_guard_change': case 'propose_workspace_dir': return { ok: true, pending_user: true, item_id: fakeId('item', at) };
    default: return { ok: false, rejected: `没有叫 ${tool} 的工具` };
  }
}
