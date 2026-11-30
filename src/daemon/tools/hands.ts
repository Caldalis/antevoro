import type { ToolDef } from './types.ts';
import { obj, str, num, bool, enumOf } from './types.ts';

// 手四件：派、改方向、停、看（architecture-v3 §5.3、§6）。
// 不替心智判断一只手的任务大小：数 what 里的编号只是数描述文字，真实规模由身体在手完成后算给它（HandScale），
// 用用户的 Y/N/E 当反馈。派手也不再按权威拦：权威只管落地那一刻（reactions.ts）。

export const dispatchHand: ToolDef = {
  spec: {
    type: 'function', name: 'dispatch_hand',
    description: '派一只手去做一件事。手会自己规划步骤；你只写要达到什么（what）和为什么（why）。isolation=worktree 时手在仓库的独立副本里干活、能改能 commit，成果等用户点头；copy 时手在一个不是 git 仓库的目录（笔记、配置、文稿）的副本里干活，成果由 daemon 搬回原目录（fs.apply，R1，可撤销），要给 dir；read_only 时不能改工作区里的任何文件、不建副本，只在系统 tmp 里放中间产物，适合观察和核对；scratch 时手在系统临时目录下的一个空目录里干活：能写能跑代码、不复制原目录（原目录和别处直接读），适合处理图片、生成文件、做中间产物；要交付的新文件给 dir（工作区内已存在的目录），用户点头后 daemon 把新增的文件搬进去（publish 带 hand_id，fs.apply，R1，可撤销；只新增，那里已有同名文件时不落地），不给 dir 就只出报告、目录用完即删；要改原文件用 worktree 或 copy；sidecar 是旁路：用户正在改某个仓库时（摘要里 fs/fs.userEdited 信号），在他此刻工作状态的快照（含未提交改动）里替他跑测试、类型检查、查文档，只能出 finding、不能出 decide，快照用完即删，要指明 repo。网络默认开着，处理不可信内容时可以关。access=open 派不受沙箱限制的手（读写整个家目录和凭据、网络直连，等于用户自己在终端里用 codex）：只有用户开了「用户任务不设限」且这次是用户主动说的话、或权限模式是落地不问时才派得出去，否则会被拒并说明原因；普通任务不要用，默认档做不到、而用户要的事确实需要时才用（比如手报告了「权限没开」），不能同时关网。立即返回 hand_id，完成是异步的：手停了你会被叫醒。',
    inputSchema: obj({
      goal_id: str('挂在哪个目标上；这个目标上之前的手的报告摘要会写进这只手的任务，所以它知道之前试过什么'),
      repo: str('在工作区的哪个仓库里干活：仓库名或路径。工作区只有一个仓库时可不填；read_only 的手不填就以整个工作区为工作目录'),
      dir: str('copy 的手：工作区内那个不是 git 仓库的目录（绝对路径）；scratch 的手：新文件要送进的目录（工作区内、已存在，可不给）'),
      what: str('要达到什么，自然语言，不写步骤'),
      why: str('为什么现在做'),
      isolation: enumOf(['worktree', 'read_only', 'copy', 'sidecar', 'scratch'], ''),
      network: bool('默认 true。只在处理陌生网页、陌生仓库这类不可信内容时关；关了之后手和 daemon 的机器验证都不能监听端口（测试起本地服务会失败）、不能装依赖'),
      access: enumOf(['default', 'open'], '默认 default。open 是不设限的手，见工具说明；派不出去会被拒并说明原因'),
      budget_tokens: num('这只手的 token 预算'),
      deadline: str('ISO 时间'),
      fresh_thread: bool('不带这个目标上之前的手的报告。同一件事并行试几种做法时用：各做各的，互不读对方的产出'),
      verify_cmd: str('这只手完成后由 daemon 在它的 worktree 根目录下、同一个沙箱里跑的验证命令，用相对路径，如 "cd server && ./mvnw -q test"（写仓库的绝对路径会被拒：那样验的是用户的工作树）。不填就按仓库根目录的约定探测（package.json、Cargo、pytest、Makefile）；子目录的项目填上才验得到'),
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
    if (a.isolation === 'copy' && !String(a.dir ?? '').trim()) return { ok: false, rejected: 'copy 的手要给 dir：工作区内一个不是 git 仓库的目录' };
    if (a.isolation === 'sidecar' && !ctx.hands) return { ok: false, rejected: '旁路手还没接上' };
    return ctx.hands.dispatch({
      goalId: a.goal_id ?? null, repo: a.repo ?? null, dir: a.dir ?? null, what: String(a.what).trim(), why: String(a.why).trim(), isolation: a.isolation,
      network: a.network ?? true, budgetTokens: a.budget_tokens ?? null, deadline: a.deadline ?? null, freshThread: !!a.fresh_thread, wakeId: ctx.wakeId,
      verifyCmd: a.verify_cmd ? String(a.verify_cmd).trim() : null, access: a.access === 'open' ? 'open' : 'default',
      origin: ctx.turnOrigin ?? null,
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
