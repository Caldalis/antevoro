import type { ToolDef, ToolContext, ToolResult } from './types.ts';
import { obj, str, num, arr, enumOf } from './types.ts';
import type { Goal, GoalState, Capability, Level } from '../../shared/types.ts';
import { CAPABILITIES } from '../../shared/types.ts';
import type { Workspace } from '../workspace.ts';
import { levelRank, levelUp, consecutiveAccepts } from '../record.ts';
import { parseScope, scopeRequirement, describeScope } from '../scope.ts';

// 目标两件：提、改（architecture-v3 §5.3）。图不是树：small 以 serves 挂在 top 上，无父指针（D41）。

const DEFAULT_SMALL_BUDGET = 500_000;

function lowestAuthority(tops: Goal[]): Goal['authority'] {
  const out = {} as Goal['authority'];
  for (const c of CAPABILITIES) {
    const ranks = tops.map((t) => levelRank(t.authority[c] ?? 'L0'));
    out[c] = `L${Math.min(...ranks)}` as Goal['authority'][typeof c];
  }
  return out;
}

export function defaultAuthority(): Goal['authority'] {
  return {
    files_code: 'L2', git: 'L2', terminal: 'L2', browser: 'L2',
    messaging: 'L1', calendar: 'L1', desktop_gui: 'L0', payments_publishing: 'L0',
  };
}

function checkRoots(roots: string[], workspace: Workspace): string | null {
  for (const r of roots) if (!workspace.contains(r)) return `roots 里的 ${r} 不在工作区 ${workspace.describe()} 内`;
  return null;
}

export const proposeGoal: ToolDef = {
  spec: {
    type: 'function', name: 'propose_goal',
    description: '提一个目标。kind=top 是候选总目标：进收件箱，用户 Y 才建，受每日上限；kind=small 是你推进某个总目标的假设：直接建为 trial，用 serves 挂在一个或多个 top 上，必须带 hypothesis。',
    inputSchema: obj({
      kind: enumOf(['top', 'small'], ''),
      statement: str('一句话目标'),
      hypothesis: str('small 必填：为什么做这件事能推进它服务的总目标'),
      serves: arr(str(''), 'small 必填：服务于哪些 top 目标的 id'),
      tags: arr(str(''), ''),
      roots: arr(str(''), '它能碰的目录，须在工作区内；留空继承'),
      why: str('为什么现在提'),
    }, ['kind', 'statement', 'why']),
  },
  async handle(a, ctx) {
    const statement = String(a.statement).trim();
    if (!statement) return { ok: false, rejected: 'statement 不能为空' };
    const now = ctx.now();
    if (a.kind === 'top') {
      if (!ctx.inbox) return { ok: false, rejected: '收件箱还没接上' };
      return ctx.inbox.publish({
        type: 'candidate', title: statement, detail: a.why, whyNow: a.why, nudge: 1, goalId: null, handId: null, source: 'chief', memoryIds: [],
      });
    }
    const serves: string[] = Array.isArray(a.serves) ? a.serves : [];
    if (!serves.length) return { ok: false, rejected: 'small 必须用 serves 挂在至少一个 top 目标上' };
    if (!a.hypothesis?.trim()) return { ok: false, rejected: 'small 必须带 hypothesis' };
    const tops: Goal[] = [];
    for (const id of serves) {
      const g = ctx.store.getGoal(id);
      if (!g) return { ok: false, rejected: `serves 里的 ${id} 不存在` };
      if (g.kind !== 'top') return { ok: false, rejected: `${id} 不是 top 目标，small 只能服务于 top` };
      if (g.state !== 'active') return { ok: false, rejected: `${id} 的状态是 ${g.state}，不是 active` };
      tops.push(g);
    }
    const roots: string[] = Array.isArray(a.roots) ? a.roots : [];
    const rootErr = checkRoots(roots, ctx.workspace);
    if (rootErr) return { ok: false, rejected: rootErr };
    const id = `goal-${now.getTime().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
    const trialDays = Math.max(ctx.guard.minTrialDays, 1);
    const goal: Goal = {
      id, kind: 'small', by: 'chief', statement, hypothesis: String(a.hypothesis).trim(), serves,
      tags: Array.isArray(a.tags) ? a.tags : [], dependsOn: [], roots, state: 'trial', priority: 50,
      budgetTokens: DEFAULT_SMALL_BUDGET, authority: lowestAuthority(tops),
      record: { Y: 0, N: 0, E: 0, undo: 0, adversaryReject: 0, ignored: 0 },
      history: [{ ts: now.toISOString(), by: 'chief', patch: { state: 'trial' }, why: String(a.why) }],
      createdAt: now.toISOString(), trialUntil: new Date(now.getTime() + trialDays * 86_400_000).toISOString(),
      lastReportAt: null, lastAcceptedAt: null, note: null,
    };
    ctx.store.insertGoal(goal);
    ctx.store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: id, text: `心智提出小目标 ${id}：${statement}（假设：${goal.hypothesis}）`, meta: { why: a.why } });
    await ctx.inbox?.publish({ type: 'status', title: `新的小目标：${statement}`, detail: `假设：${goal.hypothesis}\n服务于：${serves.join('、')}\n为什么：${a.why}`, whyNow: a.why, nudge: 0, goalId: id, handId: null, source: 'chief', memoryIds: [] });
    return { ok: true, goal_id: id, state: 'trial', trial_until: goal.trialUntil };
  },
};

const PATCHABLE = ['state', 'statement', 'hypothesis', 'serves', 'priority', 'roots'] as const;
const STATES: GoalState[] = ['active', 'trial', 'paused', 'archived', 'done'];
const PROMOTE_AFTER = 5;

export const updateGoal: ToolDef = {
  spec: {
    type: 'function', name: 'update_goal',
    description: '改一个目标。small 目标直接改；top 目标改 statement、或把 state 改成 archived/done，会变成一条要用户决定的条目，用户 Y 才生效。试用期内的 small 不能改 serves 和 hypothesis（守卫 minTrialDays）。patch.authority 是提议把某类能力升一级，永远变成要用户决定的条目：升到 L2（准备）或 L3（你点头后执行 R2、R3）用户 Y 就行；升到 L4（不问就做）要连续 5 次被 Y 且无 E/N/撤销，还要给 scope：机器能核对的范围（files_code 要 paths 的 glob，git 要 branches 的 glob），自动落地只在范围内，范围外照常端给用户。权限不够做用户点名的事时，用这个申请，不要用 ask_user 问、也不要让用户自己敲命令。',
    inputSchema: obj({
      id: str('目标 id'),
      patch: obj({
        state: enumOf(STATES, ''), statement: str(''), hypothesis: str(''), serves: arr(str(''), ''), priority: num('1 最高'), roots: arr(str(''), ''),
        authority: { type: 'object', description: '{"files_code":"L3"} 之类，能力 → 新等级，只能比现在高一级', additionalProperties: true },
      }),
      scope: obj({ paths: arr(str(''), 'files_code 的 L4：允许自动落地的文件路径 glob（仓库相对路径），如 "docs/**"、"src/i18n/*.json"'), branches: arr(str(''), 'git 的 L4：允许自动删的分支 glob，如 "work/*"'), commands: arr(str(''), 'terminal：允许的命令 glob'), repos: arr(str(''), '只在这些仓库（名字或路径）；空即工作区里任一'), note: str('一句话给用户看：这个范围是什么意思') }),
      why: str('为什么改'),
    }, ['id', 'patch', 'why']),
  },
  async handle(a, ctx) {
    const g = ctx.store.getGoal(a.id);
    if (!g) return { ok: false, rejected: `目标 ${a.id} 不存在` };
    if (a.patch.authority) return proposePromotion(a, g, ctx);
    const patch: Record<string, unknown> = {};
    for (const k of PATCHABLE) if (a.patch[k] !== undefined) patch[k] = a.patch[k];
    if (!Object.keys(patch).length) return { ok: false, rejected: 'patch 为空' };
    if (patch.roots) { const e = checkRoots(patch.roots as string[], ctx.workspace); if (e) return { ok: false, rejected: e }; }
    if (patch.serves) {
      for (const id of patch.serves as string[]) {
        const t = ctx.store.getGoal(id);
        if (!t || t.kind !== 'top') return { ok: false, rejected: `serves 里的 ${id} 不是存在的 top 目标` };
      }
    }
    const now = ctx.now();
    if (g.kind === 'top' && (patch.statement !== undefined || patch.state === 'archived' || patch.state === 'done')) {
      if (!ctx.inbox) return { ok: false, rejected: '收件箱还没接上' };
      const r = await ctx.inbox.publish({
        type: 'decide', title: `改总目标「${g.statement.slice(0, 40)}」：${Object.entries(patch).map(([k, v]) => `${k} → ${JSON.stringify(v)}`).join('，')}`,
        detail: `为什么：${a.why}`, whyNow: a.why, nudge: 1, goalId: g.id, handId: null, source: 'chief', memoryIds: [],
        landing: JSON.stringify({ kind: 'goal.patch', goalId: g.id, patch }),
      });
      if (!r.ok) return r;
      return { ok: true, pending_user: true, item_id: r.itemId, note: '总目标的这类改动要用户 Y' };
    }
    if (g.kind === 'small' && g.state === 'trial' && g.trialUntil && g.trialUntil > now.toISOString() && (patch.serves !== undefined || patch.hypothesis !== undefined)) {
      return { ok: false, rejected: `${g.id} 还在试用期（到 ${g.trialUntil.slice(0, 10)}），不能改向；守卫 minTrialDays=${ctx.guard.minTrialDays}` };
    }
    ctx.store.updateGoal(g.id, { ...patch, history: [...g.history, { ts: now.toISOString(), by: 'chief', patch, why: String(a.why) }] } as Partial<Goal>);
    ctx.store.appendEpisode({ ts: now.toISOString(), kind: 'system', refId: g.id, text: `心智改了目标 ${g.id}：${JSON.stringify(patch)}。为什么：${a.why}`, meta: {} });
    return { ok: true, goal_id: g.id, applied: patch };
  },
};

// 升级要用户点头（product-design §5.3）：战绩够、只升一级、不越过所服务的总目标、支付发布永远不到 L4
// 升回 L2 只是恢复默认的"准备"能力，用户 Y 一下就够；L3、L4 才要战绩
async function proposePromotion(a: any, g: Goal, ctx: ToolContext): Promise<ToolResult> {
  const want = a.patch.authority as Record<string, unknown>;
  const accepts = consecutiveAccepts(ctx.store, g.id);
  const next: Record<string, Level> = { ...g.authority };
  const scopes: Partial<Record<Capability, import('../../shared/types.ts').L4Scope>> = {};
  const changes: string[] = [];
  for (const [cap, lvl] of Object.entries(want)) {
    if (!CAPABILITIES.includes(cap as Capability)) return { ok: false, rejected: `没有叫 ${cap} 的能力类别` };
    const cur = g.authority[cap as Capability] ?? 'L0';
    if (lvl !== levelUp(cur)) return { ok: false, rejected: `${cap} 现在是 ${cur}，只能提议升到 ${levelUp(cur)}` };
    // L3 仍是每个动作都要用户点头，提议本身就是一条 decide，不要战绩；L4 把用户从环里拿掉，要连续 5 次 Y 且无否定
    if (lvl === 'L4') {
      if (accepts < PROMOTE_AFTER) return { ok: false, rejected: `升到 L4 要战绩：${g.id} 连续被 Y 只有 ${accepts} 次（期间无 E/N/撤销），要满 ${PROMOTE_AFTER} 次。升到 L3 不用` };
      if (g.record.undo > 0 && !g.lastAcceptedAt) return { ok: false, rejected: '有过撤销且之后没有被接受的产出，不能提议升到 L4' };
    }
    if (cap === 'payments_publishing' && lvl === 'L4') return { ok: false, rejected: '支付与发布永远不能到 L4' };
    if (lvl === 'L4') {
      const sc = parseScope(a.scope);
      if (!sc.ok) return { ok: false, rejected: sc.why };
      const need = scopeRequirement(cap as Capability, sc.scope);
      if (need) return { ok: false, rejected: need };
      scopes[cap as Capability] = sc.scope;
    }
    if (g.kind === 'small') {
      for (const id of g.serves) {
        const t = ctx.store.getGoal(id);
        if (t && levelRank(lvl as Level) > levelRank(t.authority[cap as Capability] ?? 'L0')) return { ok: false, rejected: `小目标的 ${cap} 不能高于它服务的 ${id}（${t.authority[cap as Capability]}）；先给总目标提议` };
      }
    }
    next[cap] = lvl as Level;
    changes.push(`${cap} ${cur} → ${lvl}`);
  }
  if (!changes.length) return { ok: false, rejected: 'authority 为空' };
  if (!ctx.inbox) return { ok: false, rejected: '收件箱还没接上' };
  const scopeText = Object.entries(scopes).map(([c, s]) => `${c}：${describeScope(s)}`).join('；');
  const r = await ctx.inbox.publish({
    type: 'decide', title: `给「${g.statement.slice(0, 30)}」升权限：${changes.join('，')}${scopeText ? `；范围：${scopeText}` : ''}`,
    detail: `战绩：连续 ${accepts} 次被 Y，Y${g.record.Y} N${g.record.N} E${g.record.E} undo${g.record.undo}\n为什么：${a.why}${scopeText ? `\n范围（机器核对，范围外照常问你）：${scopeText}` : ''}\n${Object.values(next).includes('L4') ? 'L4 的意思：这类动作在这个范围内它不再问你，做完报告，收件箱留一条带 undo 提示的状态。' : changes.some((c) => /→ L2$/.test(c)) ? 'L2 的意思：它可以在 worktree 里准备好改动，落地仍要你点头。' : ''}`.trim(),
    whyNow: a.why, nudge: 1, goalId: g.id, handId: null, source: 'chief', memoryIds: [],
    landing: JSON.stringify({ kind: 'goal.patch', goalId: g.id, patch: { authority: next, ...(Object.keys(scopes).length ? { scopes } : {}) } }),
  });
  if (!r.ok) return r;
  return { ok: true, pending_user: true, item_id: r.itemId, note: '权限升级要用户 Y' };
}

export function applyGoalPatch(ctx: Pick<ToolContext, 'store' | 'now'>, goalId: string, patch: Record<string, unknown>, by: 'user' | 'chief' | 'system', why: string): void {
  const g = ctx.store.getGoal(goalId);
  if (!g) return;
  ctx.store.updateGoal(goalId, { ...patch, history: [...g.history, { ts: ctx.now().toISOString(), by, patch, why }] } as Partial<Goal>);
}
