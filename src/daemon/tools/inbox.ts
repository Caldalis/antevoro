import type { ToolDef } from './types.ts';
import { obj, str, num, arr, bool, enumOf } from './types.ts';

// 收件箱四件：发、问、压、丢（architecture-v3 §5.3、§8）。落地配方由 daemon 附，心智造不出来。

export const publish: ToolDef = {
  spec: {
    type: 'function', name: 'publish',
    description: '往收件箱发一条。type=decide 要么带 hand_id（那只手的改动：worktree 的手附快进合并、copy 的手附 fs.apply 搬回原目录，都是 R1、可撤销），要么带 action（daemon 能直接执行的动作）：git.branch.delete 删分支（R1）；git.push 推分支到 remote（无人共享的分支 R2 可撤，主分支或远端有别人提交的 R3 无撤）；shell 在工作区某目录跑一条命令（给 undo_cmd 且对手认可是 R2，否则 R3）；http 请求（R3，主机要在用户的 allowed_hosts 里）。R2 要目标在那类能力上 ≥ L3，R3 还要对手复核通过、用户单独 confirm；对手否决会降权威，别拿没把握的动作去试。finding 是给用户辨认的发现（没有 hand_id 或 source 会带"未验证"）；candidate 是候选总目标，受每日上限；status 只是告诉用户，不用回应。why_now 必填，是你的时机判断，用户会看到并纠正。nudge 是梯子档位 0 到 4，守卫会按用户注意状态截断。；lark.send 以机器人身份给用户会话列表里的群或某个人发一段文字（messaging，R2，24 小时内可撤回；收件人用 chat 名、chat_id 或 user_id 之一）；agent 在一个桌面应用里经辅助功能树做一件事（desktop_gui，R3，无撤销；应用要在用户的 allowed_apps 里、感知助手要有辅助功能权限；task 写清在哪里做什么，expect 是做成之后界面上会出现的一段文字，daemon 据此判后置条件；只给能用按钮和文本框做完的小事，不给要判断页面内容的事；用户 confirm 后不一定立刻跑：他在电脑前就排队等他离开，回来就停手，条目带「等你离开」时别催别重发）',
    inputSchema: obj({
      type: enumOf(['decide', 'finding', 'candidate', 'status'], ''),
      title: str('一行'),
      detail: str('细节，inbox show 时看'),
      why_now: str('为什么现在端出来'),
      nudge: num('0 静默 1 环境 2 空档一行 3 投流 4 提醒', { minimum: 0, maximum: 4 }),
      goal_id: str(''),
      hand_id: str('decide 带手的改动时填'),
      action: obj({
        kind: enumOf(['git.branch.delete', 'git.push', 'shell', 'http', 'lark.send', 'agent'], ''),
        repo: str('哪个仓库：名字或路径，工作区只有一个仓库时可不填'), branch: str('git.*：分支名'), remote: str('git.push：remote 名，默认 origin'),
        cwd: str('shell：在哪个目录跑，须在工作区内，默认目标的仓库'), cmd: str('shell：命令'), undo_cmd: str('shell：能撤回它的命令'), network: bool('shell：要不要网'), expect: str('shell：输出里应含的一段文字，当后置条件'),
        method: str('http：GET/POST/PUT/PATCH/DELETE'), url: str('http：完整 URL'), body: str('http：请求体'), expect_status: num('http：期望的状态码'),
        app: str('agent：应用的 bundle id（com.apple.calculator）或名字'), task: str('agent：在这个应用里做什么，一件事，写清步骤会碰到的按钮或字段'), expect_role: str('agent：后置条件元素的角色，如 AXStaticText，可不填'), max_steps: num('agent：最多几步，默认 40'),
        chat: str('lark.send：用户会话列表里的群名'), chat_id: str('lark.send：群 id（oc_…）'), user_id: str('lark.send：收件人的 open_id（ou_…），或 me 表示发给用户自己'), text: str('lark.send：要发的文字，daemon 以机器人身份发，原样'),
      }, ['kind']),
      source: str('来源，不超过一跳'),
      memory_ids: arr(str(''), '依据的记忆 id'),
      replaces: str('这条取代收件箱里哪一条（item id）：落地失败后换个法子重端、或换个说法。旧的那条会被撤掉，收件箱里一个意图只留一条'),
    }, ['type', 'title', 'why_now', 'nudge']),
  },
  async handle(a, ctx) {
    if (!ctx.inbox) return { ok: false, rejected: '收件箱还没接上' };
    return ctx.inbox.publish({
      type: a.type, title: String(a.title).trim(), detail: a.detail ?? null, whyNow: String(a.why_now), nudge: Math.round(a.nudge),
      goalId: a.goal_id ?? null, handId: a.hand_id ?? null, source: a.source ?? null, memoryIds: a.memory_ids ?? [],
      action: a.action ?? null, replaces: a.replaces ?? null,
    });
  },
};

export const askUser: ToolDef = {
  spec: {
    type: 'function', name: 'ask_user',
    description: '问用户一个选择题。先看机器再问，选项来自你看到的东西；daemon 会固定追加"都不对"和"我自己说"。用户还在终端等时直接送到终端，否则进收件箱。同一目标的定向只问一轮。',
    inputSchema: obj({
      question: str(''),
      options: arr(str(''), '至少一个'),
      why: str('为什么要问'),
      nudge: num('0 到 4', { minimum: 0, maximum: 4 }),
      goal_id: str(''),
      blocking: bool('没答案就没法继续'),
    }, ['question', 'options', 'why']),
  },
  handle(a, ctx) {
    if (!ctx.inbox) return { ok: false, rejected: '收件箱还没接上' };
    const options = (a.options as unknown[]).map((o) => String(o).trim()).filter(Boolean);
    if (!options.length) return { ok: false, rejected: 'options 至少一个' };
    return ctx.inbox.ask({ question: String(a.question).trim(), options, why: String(a.why), nudge: a.nudge ?? 1, goalId: a.goal_id ?? null, blocking: !!a.blocking });
  },
};

export const holdItem: ToolDef = {
  spec: {
    type: 'function', name: 'hold_item',
    description: '把一条还没被反应的条目压到以后再端（until 之前不进收件箱）。',
    inputSchema: obj({ item_id: str(''), until: str('ISO 时间'), why: str('') }, ['item_id', 'until', 'why']),
  },
  handle(a, ctx) {
    if (!ctx.inbox) return { ok: false, rejected: '收件箱还没接上' };
    return ctx.inbox.hold(a.item_id, a.until, a.why);
  },
};

export const dropItem: ToolDef = {
  spec: {
    type: 'function', name: 'drop_item',
    description: '撤掉一条还没被反应的条目，记下为什么。',
    inputSchema: obj({ item_id: str(''), why: str('') }, ['item_id', 'why']),
  },
  handle(a, ctx) {
    if (!ctx.inbox) return { ok: false, rejected: '收件箱还没接上' };
    return ctx.inbox.drop(a.item_id, a.why);
  },
};
