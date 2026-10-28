import type { ToolDef } from './types.ts';
import { obj, str, num, arr, bool, enumOf } from './types.ts';

// 收件箱四件：发、问、压、丢（architecture-v3 §5.3、§8）。落地配方由 daemon 附，心智造不出来。

export const publish: ToolDef = {
  spec: {
    type: 'function', name: 'publish',
    description: '往收件箱发一条。type=decide 要么带 hand_id（那只手的改动，daemon 附快进合并），要么带 action（daemon 能直接执行的动作，目前只有 {"kind":"git.branch.delete","branch":"…"} 删工作区仓库里的一条分支）；用户 Y 才落地；finding 是给用户辨认的发现（没有 hand_id 或 source 会带"未验证"）；candidate 是候选总目标，受每日上限；status 只是告诉用户，不用回应。why_now 必填，是你的时机判断，用户会看到并纠正。nudge 是梯子档位 0 到 4，守卫会按用户注意状态截断。',
    inputSchema: obj({
      type: enumOf(['decide', 'finding', 'candidate', 'status'], ''),
      title: str('一行'),
      detail: str('细节，inbox show 时看'),
      why_now: str('为什么现在端出来'),
      nudge: num('0 静默 1 环境 2 空档一行 3 投流 4 提醒', { minimum: 0, maximum: 4 }),
      goal_id: str(''),
      hand_id: str('decide 带手的改动时填'),
      action: obj({ kind: enumOf(['git.branch.delete'], ''), repo: str('哪个仓库：名字或路径，工作区只有一个仓库时可不填'), branch: str('分支名') }, ['kind', 'branch']),
      source: str('来源，不超过一跳'),
      memory_ids: arr(str(''), '依据的记忆 id'),
    }, ['type', 'title', 'why_now', 'nudge']),
  },
  handle(a, ctx) {
    if (!ctx.inbox) return { ok: false, rejected: '收件箱还没接上' };
    return ctx.inbox.publish({
      type: a.type, title: String(a.title).trim(), detail: a.detail ?? null, whyNow: String(a.why_now), nudge: Math.round(a.nudge),
      goalId: a.goal_id ?? null, handId: a.hand_id ?? null, source: a.source ?? null, memoryIds: a.memory_ids ?? [],
      action: a.action ?? null,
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
