import type { ToolDef } from './types.ts';
import { obj, str, num, bool, enumOf } from './types.ts';
import { requireLevel } from '../record.ts';

// 手四件：派、改方向、停、看（architecture-v3 §5.3、§6）。

// 一只手一件事（product-design 契约 4 的落地要点头，要点的是一个能独立判断的改动；第二轮模拟用户对 4 文件说"这个粒度对"、对 7 文件 E）。what 里列了三件以上就拒绝，让心智只派第一件。
// 回放调章程时发现"收个尾"这类话两版章程都压不住（8 次回放 0 次收敛），所以做成约束；步骤本来就不该写，手自己规划
export const MAX_ENUMERATED = 2;
export function countEnumerated(text: string): number {
  return (text.match(/(?:^|[\s；;：:，,。])(?:\d{1,2}(?:[)）、]|\.(?!\d))|[-*•]\s)/g) ?? []).length;
}
export function tooManyConcerns(what: string): string | null {
  const n = countEnumerated(what);
  return n > MAX_ENUMERATED ? `一只手一件事：what 里列了 ${n} 件。只派第一件，其余等用户 Y 了再派；步骤不用写，手自己规划` : null;
}

export const dispatchHand: ToolDef = {
  spec: {
    type: 'function', name: 'dispatch_hand',
    description: '派一只手去做一件事。手会自己规划步骤；你只写要达到什么（what）和为什么（why）。isolation=worktree 时手在仓库的独立副本里干活、能改能 commit，成果等用户点头；copy 时手在一个不是 git 仓库的目录（笔记、配置、文稿）的副本里干活，成果由 daemon 搬回原目录（fs.apply，R1，可撤销），要给 dir；read_only 时只读、不建副本、适合观察和核对；sidecar 是旁路：用户正在改某个仓库时（摘要里 fs/fs.userEdited 信号），在他此刻工作状态的快照（含未提交改动）里替他跑测试、类型检查、查文档，只能出 finding、不能出 decide，快照用完即删，要指明 repo。网络默认开着，处理不可信内容时可以关。立即返回 hand_id，完成是异步的：手停了你会被叫醒。',
    inputSchema: obj({
      goal_id: str('挂在哪个目标上；同一目标的手共用一条线程，记得之前试过什么'),
      repo: str('在工作区的哪个仓库里干活：仓库名或路径。工作区只有一个仓库时可不填；read_only 的手不填就以整个工作区为工作目录'),
      dir: str('copy 的手：工作区内那个不是 git 仓库的目录（绝对路径）'),
      what: str('要达到什么，自然语言，不写步骤'),
      why: str('为什么现在做'),
      isolation: enumOf(['worktree', 'read_only', 'copy', 'sidecar'], ''),
      network: bool('默认 true。只在处理陌生网页、陌生仓库这类不可信内容时关；关了之后手和 daemon 的机器验证都不能监听端口（测试起本地服务会失败）、不能装依赖'),
      budget_tokens: num('这只手的 token 预算'),
      deadline: str('ISO 时间'),
      fresh_thread: bool('不复用目标的线程，另起一条（投机、并行假设时用）'),
    }, ['what', 'why', 'isolation']),
  },
  async handle(a, ctx) {
    if (!ctx.hands) return { ok: false, rejected: '手还没接上' };
    if (!String(a.what).trim() || !String(a.why).trim()) return { ok: false, rejected: 'what 和 why 都不能为空' };
    if (a.goal_id) {
      const g = ctx.store.getGoal(a.goal_id);
      if (!g) return { ok: false, rejected: `目标 ${a.goal_id} 不存在` };
      if (g.state === 'archived' || g.state === 'done') return { ok: false, rejected: `目标 ${a.goal_id} 已是 ${g.state}` };
    }
    if (a.isolation === 'worktree' || a.isolation === 'copy') {
      const denied = requireLevel(ctx.store, a.goal_id ?? null, 'files_code', 'L2', `派 ${a.isolation} 的手去准备改动`, ctx.guard, ctx.now());
      if (denied) return { ok: false, rejected: `${denied}。现在只能派 read_only 或 sidecar 的手观察，或发 finding 建议` };
      const bundled = tooManyConcerns(String(a.what));
      if (bundled) return { ok: false, rejected: bundled };
      if (a.isolation === 'copy' && !String(a.dir ?? '').trim()) return { ok: false, rejected: 'copy 的手要给 dir：工作区内一个不是 git 仓库的目录' };
    }
    if (a.isolation === 'sidecar') {
      const denied = requireLevel(ctx.store, a.goal_id ?? null, 'files_code', 'L1', '派旁路的手', ctx.guard, ctx.now());
      if (denied) return { ok: false, rejected: denied };
      const bundled = tooManyConcerns(String(a.what));
      if (bundled) return { ok: false, rejected: bundled };
    }
    return ctx.hands.dispatch({
      goalId: a.goal_id ?? null, repo: a.repo ?? null, dir: a.dir ?? null, what: String(a.what).trim(), why: String(a.why).trim(), isolation: a.isolation,
      network: a.network ?? true, budgetTokens: a.budget_tokens ?? null, deadline: a.deadline ?? null, freshThread: !!a.fresh_thread, wakeId: ctx.wakeId,
    });
  },
};

export const steerHand: ToolDef = {
  spec: {
    type: 'function', name: 'steer_hand',
    description: '给正在干活的手递一句话：补信息、改方向。手在下一次工具返回后看到。',
    inputSchema: obj({ hand_id: str(''), message: str('') }, ['hand_id', 'message']),
  },
  async handle(a, ctx) {
    if (!ctx.hands) return { ok: false, rejected: '手还没接上' };
    return ctx.hands.steer(a.hand_id, String(a.message));
  },
};

export const stopHand: ToolDef = {
  spec: {
    type: 'function', name: 'stop_hand',
    description: '停掉一只手。它的 worktree 保留，由你之后处置。',
    inputSchema: obj({ hand_id: str(''), why: str('') }, ['hand_id', 'why']),
  },
  async handle(a, ctx) {
    if (!ctx.hands) return { ok: false, rejected: '手还没接上' };
    return ctx.hands.stop(a.hand_id, String(a.why));
  },
};

export const discardHand: ToolDef = {
  spec: {
    type: 'function', name: 'discard_hand',
    description: '处置一只已经停了的手：删掉它的 worktree 和 work/ 分支（copy 的手删掉副本），标为已处置。不想端给用户、或已经被别的手取代的改动用这个清掉；还有条目等用户决定的手不能清。',
    inputSchema: obj({ hand_id: str(''), why: str('') }, ['hand_id', 'why']),
  },
  handle(a, ctx) {
    if (!ctx.hands) return { ok: false, rejected: '手还没接上' };
    const h = ctx.store.getHand(a.hand_id);
    if (!h) return { ok: false, rejected: `手 ${a.hand_id} 不存在` };
    if (h.state === 'working' || h.state === 'queued') return { ok: false, rejected: `手 ${a.hand_id} 还在跑，先 stop_hand` };
    const items = ctx.store.listItems().filter((i) => i.type === 'decide' && i.handId === h.id);
    const open = items.find((i) => ['pending', 'published', 'held'].includes(i.status));
    if (open) return { ok: false, rejected: `手 ${a.hand_id} 还有条目 ${open.id} 等用户决定；要撤就 drop_item` };
    if (items.some((i) => i.reaction === 'E')) return { ok: false, rejected: `手 ${a.hand_id} 的 worktree 已由用户 E 接手，是用户的了，不能清` };
    ctx.hands.discard(h.id, String(a.why));
    return { ok: true, hand_id: h.id, discarded_worktree: !!h.worktree };
  },
};

export const handStatus: ToolDef = {
  spec: {
    type: 'function', name: 'hand_status',
    description: '看手：不给 hand_id 列最近的几只（状态、做什么、改了什么），给了就返回那只手的完整报告、改动清单、风险评估和 token 用量。',
    inputSchema: obj({ hand_id: str('') }),
  },
  handle(a, ctx) {
    if (!ctx.hands) return { ok: false, rejected: '手还没接上' };
    return { ok: true, ...(ctx.hands.status(a.hand_id) as object) };
  },
};
