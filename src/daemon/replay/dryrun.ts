import type { Store } from '../../store/repo.ts';
import { statusAsOf, type Memory } from '../memory.ts';
import type { ToolCallRecord, InboxItem } from '../../shared/types.ts';
import type { ToolResult } from '../tools/types.ts';
import type { Capability, Level } from '../../shared/types.ts';
import { summarizeChanges } from '../hands.ts';
import { describeVerification } from '../verify.ts';
import { levelRank, DEFAULT_GOAL, ceilingAt, capLevel, levelDenial, type Ceiling } from '../record.ts';
import { defaultAuthority } from '../tools/goals.ts';
import { tooManyConcerns } from '../tools/hands.ts';
import { failedTwinOf } from '../inbox.ts';
import { parseRecipe, type Recipe } from '../landing/index.ts';
import { reviewMemory } from '../memory-review.ts';
import { introspect } from '../introspection.ts';
import { DEFAULT_GUARD } from '../../shared/types.ts';

// 回放的 dry-run 应答（architecture-v3 §11）：daemon 从记录应答，不执行。
// 同名工具按原顺序取下一条记录：accepted 且完整就原样回；rejected 只有参数一模一样才回同样的拒绝（拒绝理由跟参数绑着）。
// 读类工具（recall、hand_status）参数变了就按原唤醒那一刻现读库：之后记的不出现、之后被取代或归档的当作还活着、不计回想次数、不处置手。
// 这次唤醒自己派的手按它在原唤醒结束前到达的状态应答（手常常在心智醒着时就跑完了）；回放里新派的手是合成的，hand_status 看到它一直在跑。
// 其余合成一个样子对的 ok，id 的样子和真的一样，模型分不出来。会被权威挡的（派 worktree 手、端 decide）按原唤醒那一刻的权威挡：原来被拒的在回放里也得被拒，不然差异是机械的。
// 现在的 daemon 多出来的约束（一只手一件事、落地失败的同类动作要 replaces）放在取记录之前：当时接受过不代表现在还接受，回放要答的是"现在的规则下它会怎么走"。

export type AnswerFrom = 'record' | 'live' | 'synth';
export interface Answer { result: ToolResult; from: AnswerFrom }

const READ_TOOLS = new Set(['recall', 'hand_status', 'introspect']);

export class DryRun {
  private recorded: ToolCallRecord[];
  private used = new Set<string>();
  private store: Store;
  private memory: Memory;
  private at: Date;              // 原唤醒的时刻：验证 until、截断现读
  private endedAt: string;       // 原唤醒结束的时刻：它派的手到这时为止的状态算数
  private wakeId: string;
  private synthHands = new Map<string, Record<string, unknown>>();
  readonly counts: Record<AnswerFrom, number> = { record: 0, live: 0, synth: 0 };

  constructor(recorded: ToolCallRecord[], store: Store, memory: Memory, wake: { id: string; ts: string; durationMs: number | null }) {
    this.recorded = recorded; this.store = store; this.memory = memory; this.wakeId = wake.id;
    this.at = new Date(wake.ts);
    this.endedAt = new Date(this.at.getTime() + (wake.durationMs ?? 0)).toISOString();
  }

  answer(tool: string, args: Record<string, unknown>): Answer {
    const rec = this.recorded.find((c) => c.tool === tool && !this.used.has(c.id)) ?? null;
    if (rec) this.used.add(rec.id);
    const same = rec ? JSON.stringify(rec.args) === JSON.stringify(args) : false;
    const intact = rec ? !isTruncated(rec.result) : false;
    let a: Answer;
    const constrained = READ_TOOLS.has(tool) ? null : this.constraints(tool, args);
    if (constrained) a = { result: constrained, from: 'synth' };
    else if (rec && intact && rec.outcome === 'accepted' && (same || !READ_TOOLS.has(tool))) a = { result: rec.result as ToolResult, from: 'record' };
    else if (rec && intact && rec.outcome !== 'accepted' && same) a = { result: rec.result as ToolResult, from: 'record' };
    else if (READ_TOOLS.has(tool)) a = { result: this.live(tool, args), from: 'live' };
    else a = { result: this.authority(tool, args) ?? synthesize(tool, args, this.at), from: 'synth' };
    if (tool === 'dispatch_hand' && a.from === 'synth' && a.result.ok) {
      const id = String(a.result.handId);
      this.synthHands.set(id, { id, goalId: args.goal_id ?? null, repo: args.repo ?? null, dir: args.dir ?? null, state: 'working', what: args.what, why: args.why, isolation: args.isolation, network: args.network ?? true, startedAt: this.at.toISOString(), finishedAt: null, report: null, changes: null, risk: null, verification: null, tokensUsed: 0, disposed: false, worktree: null, branch: null });
    }
    this.counts[a.from]++;
    return a;
  }

  // 现在的 daemon 的约束，和 tools/hands.ts、inbox.ts 同一份判断：worktree 手一件事；落地失败的同类动作要 replaces 或先 drop
  private constraints(tool: string, a: Record<string, unknown>): ToolResult | null {
    if (tool === 'dispatch_hand') { const bundled = a.isolation === 'worktree' || a.isolation === 'copy' ? tooManyConcerns(String(a.what ?? '')) : null; return bundled ? { ok: false, rejected: bundled } : null; }
    if (tool !== 'publish' || a.type !== 'decide') return null;
    const action = a.action as Record<string, unknown> | null | undefined;
    if (!action?.kind) return null;
    const open = this.openDecidesAsOf().filter((i) => i.id !== a.replaces);
    const twin = failedTwinOf(open, sketchRecipe(action));
    return twin ? { ok: false, rejected: `收件箱里有一条用户 Y 过但落地失败的同类动作（${twin.id}「${twin.title.slice(0, 40)}」）：换个法子重端要带 replaces: "${twin.id}"，不打算再做就先 drop_item 它。一个意图只留一条` } : null;
  }

  // 权威（product-design §5.2）按原唤醒那一刻：worktree 手要 files_code L2；decide 的 R1 要 L2、R2/R3 要 L3
  private authority(tool: string, a: Record<string, unknown>): ToolResult | null {
    let need: { capability: Capability; level: Level; doing: string } | null = null;
    if (tool === 'dispatch_hand' && (a.isolation === 'worktree' || a.isolation === 'copy')) need = { capability: 'files_code', level: 'L2', doing: `派 ${a.isolation} 的手去准备改动` };
    if (tool === 'publish' && a.type === 'decide') {
      const action = a.action as { kind?: string; undo_cmd?: string | null } | null | undefined;
      if (action?.kind) {
        const capability: Capability = action.kind === 'shell' ? 'terminal' : action.kind === 'http' ? 'browser' : action.kind === 'lark.send' ? 'messaging' : action.kind === 'agent' ? 'desktop_gui' : 'git';
        const r1 = action.kind === 'git.branch.delete';
        need = { capability, level: r1 ? 'L2' : 'L3', doing: `端出 ${r1 ? 'R1' : action.kind === 'shell' && action.undo_cmd ? 'R2' : 'R2 或 R3'} 的动作` };
      } else if (a.hand_id) need = { capability: 'files_code', level: 'L2', doing: '端出 R1 的动作' };
    }
    if (!need) return null;
    const goalId = (typeof a.goal_id === 'string' && a.goal_id) || (typeof a.hand_id === 'string' ? this.store.getHand(a.hand_id)?.goalId ?? null : null) || DEFAULT_GOAL;
    const own = authorityAsOf(this.store, goalId, need.capability, this.at.toISOString());
    const ceiling = ceilingAsOf(this.store, this.at);
    const denied = levelDenial({ goalId, own, ceiling, level: capLevel(own, ceiling) }, need.capability, need.level, need.doing);
    if (!denied) return null;
    return { ok: false, rejected: `${denied}${tool === 'dispatch_hand' ? '。现在只能派 read_only 的手观察，或发 finding 建议' : ''}` };
  }

  // 原唤醒那一刻还开着的 decide：之后才被反应或撤掉的当作还开着；用户 Y 过但落地失败的从经历里认出来（旧库没有徽章）
  private openDecidesAsOf(): InboxItem[] {
    const at = this.at.toISOString();
    const episodes = this.store.listEpisodes({ until: at, kinds: ['system', 'reaction'], limit: 100_000 });
    const droppedAt = new Map<string, string>();
    const failedY = new Set<string>();
    for (const e of episodes) {
      if (!e.refId) continue;
      if (e.kind === 'system' && e.text.startsWith('心智撤掉了')) droppedAt.set(e.refId, e.ts);
      if (e.kind === 'reaction' && e.meta?.reaction === 'Y' && e.meta?.ok === false) failedY.add(e.refId);
    }
    return this.store.listItems().filter((i) => i.type === 'decide' && i.createdAt <= at && !((i.reactedAt ?? '') && (i.reactedAt ?? '') <= at && i.status === 'reacted') && !(droppedAt.get(i.id) ?? '' ? droppedAt.get(i.id)! <= at : i.status === 'dropped' && false))
      .map((i) => (failedY.has(i.id) && !i.badges.includes('落地失败') ? { ...i, badges: [...i.badges, '落地失败'] } : i));
  }

  private live(tool: string, a: Record<string, unknown>): ToolResult {
    const at = this.at.toISOString();
    if (tool === 'introspect') {
      const what = (a.what as string | null) ?? 'all';
      const out: Record<string, unknown> = { ok: true, note: '回放：按原唤醒那一刻算' };
      if (what !== 'self') { const r = reviewMemory(this.store, this.at, [], at); out.memory = { lines: r.lines, volume: r.volume }; }
      if (what !== 'memory') { const r = introspect(this.store, this.at, DEFAULT_GUARD, Number(a.days) || 7); out.self = { lines: r.lines }; }
      return out as ToolResult;
    }
    if (tool === 'recall') {
      const until = typeof a.until === 'string' && a.until < at ? a.until : at;
      const limit = Math.max(1, Math.min(Number(a.limit) || 20, 100));
      const raw = this.memory.recall({
        query: a.query as string | undefined, layers: a.layers as never, since: a.since as string | undefined, until, limit: limit * 2,
        includeSuperseded: true, includeArchived: true,
      }, this.at, { touch: false });
      const hits = raw.filter((h) => {
        if (h.layer !== 'fact' && h.layer !== 'experience') return true;
        const m = this.store.getMemory(h.id);
        const then = m ? statusAsOf(this.store, m, at) : null;
        if (!then) return false;
        h.status = then;
        return then === 'active' || (then === 'superseded' && !!a.include_superseded) || (then === 'archived' && !!a.include_archived);
      }).slice(0, limit);
      return { ok: true, count: hits.length, hits: hits.map(({ score, ...h }) => h) };
    }
    if (typeof a.hand_id === 'string') {
      const synth = this.synthHands.get(a.hand_id);
      if (synth) return { ok: true, hand: { ...synth, verification_summary: null } };
      const h = this.store.getHand(a.hand_id);
      if (!h || (h.startedAt && h.startedAt > at && h.wakeId !== this.wakeId)) return { ok: true, hand: null, error: `手 ${a.hand_id} 不存在` };
      const asThen = this.asThen(h);
      return { ok: true, hand: { ...asThen, verification_summary: asThen.worktree ? describeVerification(asThen.verification) : null } };
    }
    const hands = [...this.synthHands.values(), ...this.store.listHands({ limit: 50 }).filter((h) => !h.startedAt || h.startedAt <= at || h.wakeId === this.wakeId).map((h) => this.asThen(h))].slice(0, 10);
    return { ok: true, hands: hands.map((h) => ({ id: h.id, goalId: h.goalId, repo: h.repo, state: h.state, what: h.what, startedAt: h.startedAt, finishedAt: h.finishedAt, changes: summarizeChanges(h.changes as never), risk: (h.risk as { level?: string } | null)?.level ?? null, verified: h.verification ? (h.verification as { ok: boolean }).ok : null, tokensUsed: h.tokensUsed, disposed: h.disposed })) };
  }

  // 原唤醒结束之后才停的手，当时还在跑
  private asThen<H extends { wakeId: string | null; finishedAt: string | null }>(h: H): H {
    const cutoff = h.wakeId === this.wakeId ? this.endedAt : this.at.toISOString();
    return (h.finishedAt ?? '') > cutoff ? { ...h, state: 'working', finishedAt: null, report: null, changes: null, risk: null, verification: null } : h;
  }
}

// 心智给的 action 对应的配方轮廓：只要能比"同类、同目标"就够，不校验
function sketchRecipe(action: Record<string, unknown>): Recipe {
  const kind = String(action.kind);
  const repo = typeof action.repo === 'string' ? action.repo : '';
  if (kind === 'shell') return { kind: 'shell', cwd: typeof action.cwd === 'string' ? action.cwd : repo, cmd: String(action.cmd ?? ''), undoCmd: null, network: false, expect: null };
  if (kind === 'http') return { kind: 'http', method: String(action.method ?? 'GET'), url: String(action.url ?? 'http://invalid'), body: null, expectStatus: null };
  if (kind === 'git.push') return { kind: 'git.push', repo, remote: String(action.remote ?? 'origin'), branch: String(action.branch ?? ''), localSha: '', remoteSha: null, shared: true } as Recipe;
  if (kind === 'lark.send') return { kind: 'lark.send', to: String(action.chat_id ?? action.user_id ?? action.chat ?? ''), toName: '', toKind: 'chat', text: String(action.text ?? '') };
  if (kind === 'agent') return { kind: 'agent', app: String(action.app ?? ''), appName: String(action.app ?? ''), task: String(action.task ?? ''), expect: String(action.expect ?? ''), expectRole: null, maxSteps: 40, timeoutSec: 300 };
  return { kind: 'git.branch.delete', repo, branch: String(action.branch ?? ''), sha: '' } as Recipe;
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
  const guard = { authorityCeiling: '' as '' | Level, authorityCeilingUntil: '' };
  for (const e of store.listEpisodes({ until: at.toISOString(), kinds: ['system'], limit: 100_000 }).reverse()) {
    const key = e.meta.guardKey;
    if (key === 'authorityCeiling') guard.authorityCeiling = String(e.meta.value ?? '') as '' | Level;
    if (key === 'authorityCeilingUntil') guard.authorityCeilingUntil = String(e.meta.value ?? '');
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
    case 'propose_goal':
      return a.kind === 'top'
        ? { ok: true, itemId: fakeId('item', at), nudge: 1, badges: [] }
        : { ok: true, goal_id: fakeId('goal', at), state: 'trial', trial_until: new Date(at.getTime() + 3 * 86_400_000).toISOString() };
    case 'update_goal': {
      const patch = (a.patch ?? {}) as Record<string, unknown>;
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
    case 'request_guard_change': return { ok: true, pending_user: true, item_id: fakeId('item', at) };
    default: return { ok: false, rejected: `没有叫 ${tool} 的工具` };
  }
}
