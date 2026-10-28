import type { ToolDef } from './types.ts';
import { obj, str, num, bool, enumOf } from './types.ts';

// 手四件：派、改方向、停、看（architecture-v3 §5.3、§6）。

export const dispatchHand: ToolDef = {
  spec: {
    type: 'function', name: 'dispatch_hand',
    description: '派一只手去做一件事。手会自己规划步骤；你只写要达到什么（what）和为什么（why）。isolation=worktree 时手在仓库的独立副本里干活、能改能 commit，成果等用户点头；read_only 时只读、不建副本、适合观察和核对。网络默认开着，处理不可信内容时可以关。立即返回 hand_id，完成是异步的：手停了你会被叫醒。',
    inputSchema: obj({
      goal_id: str('挂在哪个目标上；同一目标的手共用一条线程，记得之前试过什么'),
      repo: str('在工作区的哪个仓库里干活：仓库名或路径。工作区只有一个仓库时可不填；read_only 的手不填就以整个工作区为工作目录'),
      what: str('要达到什么，自然语言，不写步骤'),
      why: str('为什么现在做'),
      isolation: enumOf(['worktree', 'read_only'], ''),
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
    return ctx.hands.dispatch({
      goalId: a.goal_id ?? null, repo: a.repo ?? null, what: String(a.what).trim(), why: String(a.why).trim(), isolation: a.isolation,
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
