import type { ToolDef } from './types.ts';
import { obj, str, num, arr, bool, enumOf } from './types.ts';
import { encodeOption, RECOMMEND_MARK, MAX_PLANS } from '../../shared/options.ts';

// 收件箱五件：发、问、压、丢、重新定档（architecture-v3 §5.3、§8）。落地配方由 daemon 附，心智造不出来。

export const publish: ToolDef = {
  spec: {
    type: 'function', name: 'publish',
    description: '往收件箱发一条。type=decide 要么带 hand_id（那只手的改动：worktree 的手附快进合并、copy 的手附 fs.apply 搬回原目录、scratch 的手附 fs.apply 把新文件送进它的 dir（默认搬目录里全部新增文件，只要其中几个就给 files，生成源和中间产物别交付），都是 R1、可撤销），要么带 action（daemon 能直接执行的动作）：git.branch.delete 删分支（R1）；git.push 推分支到 remote（无人共享的分支 R2 可撤，主分支或远端有别人提交的 R3 无撤）；shell 在工作区某目录跑一条命令（给 undo_cmd 且对手认可是 R2，否则 R3）；http 请求（R3，主机要在用户的 allowed_hosts 里）。用户点头就是授权，不用先申请权限；这个目标第一次做这类动作（等级还不够）时端出来之前先过对手，R3 一律要对手复核通过、用户单独 confirm；对手否决会降一级，别拿没把握的动作去试。finding 是给用户辨认的发现（没有 hand_id 或 source 会带"未验证"）；candidate 是候选总目标，受每日上限；status 只是告诉用户，不用回应。why_now 必填，是你的时机判断，用户会看到并纠正。nudge 是你想要的梯子档位 0 到 4：此刻用户专注时身体先投到允许的档，差的那截记着，在下一个空档（他回来、解锁、开终端）补投，他看过就不再投；返回里的 delivered 是此刻实际投到的档。；lark.send 以机器人身份给用户会话列表里的群或某个人发一段文字（messaging，R2，24 小时内可撤回；收件人用 chat 名、chat_id 或 user_id 之一）；agent 在一个桌面应用里经辅助功能树做一件事（desktop_gui，R3，无撤销；应用要在用户的 allowed_apps 里、感知助手要有辅助功能权限；task 写清在哪里做什么，expect 是做成之后界面上会出现的一段文字，daemon 据此判后置条件；只给能用按钮和文本框做完的小事，不给要判断页面内容的事；用户 confirm 后不一定立刻跑：他在电脑前就排队等他离开，回来就停手，条目带「等你离开」时别催别重发）；plugin.action 让一个感知插件执行它声明过的动作（如存邮件草稿、发邮件）：效果和能否撤回由插件声明、daemon 定档——存草稿这类 R1；可撤回的发送 R2；收不回的发送（如发到外部邮箱）R3，必须用户单独 confirm，落地不问也不自动做。先用 plugin_query 不带参数看有哪些插件、各自能做什么，params 按那个动作的说明填；插件没在跑或没声明这个动作会被拒',
    inputSchema: obj({
      type: enumOf(['decide', 'finding', 'candidate', 'status'], ''),
      title: str('一行'),
      detail: str('细节，inbox show 时看'),
      why_now: str('为什么现在端出来'),
      nudge: num('想要的档：0 只进收件箱（菜单栏不亮） 1 菜单栏的数字 2 终端空档一行 3 投进他的流（飞书或通知中心，每天有上限） 4 横幅加声音（每天一条）', { minimum: 0, maximum: 4 }),
      see_by: str('ISO 时间。到这一刻用户还没看到这条，身体在之后第一个空档按第 3 档投一次。有截止时间的东西给它；不给就只按 nudge 投'),
      goal_id: str('挂在哪个目标上：用户对这条点头、否决、接手的反应会记进这个目标的战绩，目标的试用和权限都按战绩走。带 hand_id 时默认就是那只手的目标；和某个小目标有关就挂上，它的战绩才会有数；不填就记在默认总目标「帮助我」上'),
      hand_id: str('decide 带手的改动时填'),
      action: obj({
        kind: enumOf(['git.branch.delete', 'git.push', 'shell', 'http', 'lark.send', 'agent', 'plugin.action'], ''),
        repo: str('哪个仓库：名字或路径，工作区只有一个仓库时可不填'), branch: str('git.*：分支名'), remote: str('git.push：remote 名，默认 origin'),
        cwd: str('shell：在哪个目录跑，须在工作区内，默认目标的仓库'), cmd: str('shell：命令'), undo_cmd: str('shell：能撤回它的命令'), network: bool('shell：要不要网'), expect: str('shell：输出里应含的一段文字，当后置条件'),
        method: str('http：GET/POST/PUT/PATCH/DELETE'), url: str('http：完整 URL'), body: str('http：请求体'), expect_status: num('http：期望的状态码'),
        app: str('agent：应用的 bundle id（com.apple.calculator）或名字'), task: str('agent：在这个应用里做什么，一件事，写清步骤会碰到的按钮或字段'), expect_role: str('agent：后置条件元素的角色，如 AXStaticText，可不填'), max_steps: num('agent：最多几步，默认 40'),
        chat: str('lark.send：用户会话列表里的群名'), chat_id: str('lark.send：群 id（oc_…）'), user_id: str('lark.send：收件人的 open_id（ou_…），或 me 表示发给用户自己'), text: str('lark.send：要发的文字，daemon 以机器人身份发，原样'),
        plugin: str('plugin.action：插件名，如 gmail（先用 plugin_query 不带参数看谁在跑、能做什么）'), op: str('plugin.action：动作名，必须是插件声明过的'), params: { type: 'object', description: 'plugin.action：动作参数，按该动作的说明填（如 to、subject、body）' },
      }, ['kind']),
      files: arr(str(''), 'scratch 的手：只交付临时目录里的这几个文件（相对路径），其余留在临时目录不搬；不给就搬全部新增文件。生成源、中间产物别交付'),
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
      action: a.action ?? null, replaces: a.replaces ?? null, seeBy: a.see_by ?? null,
      files: Array.isArray(a.files) ? a.files.map((f: unknown) => String(f)) : null,
    });
  },
};

export const askUser: ToolDef = {
  spec: {
    type: 'function', name: 'ask_user',
    description: '问用户一个选择题。方向拿不准、有几种都说得通的做法时先问，别替用户猜：用 plans 给 2 到 4 个方案（名字、说明、可标推荐），界面按 A、B、C、D 排，用户直接点一个，也可以附一句备注；没有方案可比、只是并列选项时用 options。用户的答案和备注会原话出现在下一份摘要里。先看机器再问，选项来自你看到的东西；daemon 会固定在末尾追加"暂时不用"（用户这次不想定，别很快又问同一件事）。用户还在终端等时直接送到终端，否则进收件箱。同一目标的定向只问一轮。',
    inputSchema: obj({
      question: str(''),
      plans: arr(obj({ label: str('方案名，短'), detail: str('这个方案是什么、代价、什么情况下选它'), recommended: bool('你推荐这个') }, ['label']), '方案，2 到 4 个，按 A、B、C、D 排；和 options 二选一'),
      options: arr(str(''), '并列选项，最多 4 个；和 plans 二选一'),
      why: str('为什么要问'),
      nudge: num('想要的档 0 到 4，同 publish', { minimum: 0, maximum: 4 }),
      see_by: str('ISO 时间：到这一刻还没被看到，下一个空档按第 3 档投一次'),
      goal_id: str('这个问题服务于哪个目标；用户的回答会记进它的战绩。不填就记在默认总目标「帮助我」上'),
      blocking: bool('没答案就没法继续'),
    }, ['question', 'why']),
  },
  handle(a, ctx) {
    if (!ctx.inbox) return { ok: false, rejected: '收件箱还没接上' };
    const plans = Array.isArray(a.plans) ? (a.plans as Array<{ label?: unknown; detail?: unknown; recommended?: unknown }>) : [];
    const options = plans.length
      ? plans.filter((p) => String(p?.label ?? '').trim()).map((p) => encodeOption(`${String(p.label).trim()}${p.recommended ? RECOMMEND_MARK : ''}`, p.detail == null ? null : String(p.detail)))
      : (Array.isArray(a.options) ? (a.options as unknown[]) : []).map((o) => String(o).trim()).filter(Boolean);
    if (!options.length) return { ok: false, rejected: 'plans 或 options 至少给一个' };
    if (options.length > MAX_PLANS) return { ok: false, rejected: `最多 ${MAX_PLANS} 个（A 到 D）：挑最值得比的几个，别把选择题变成填空` };
    return ctx.inbox.ask({ question: String(a.question).trim(), options, why: String(a.why), nudge: a.nudge ?? 1, goalId: a.goal_id ?? null, blocking: !!a.blocking, seeBy: a.see_by ?? null });
  },
};

export const holdItem: ToolDef = {
  spec: {
    type: 'function', name: 'hold_item',
    description: '把一条还没被反应的条目压到以后再端：until 之前不在收件箱里，到点身体自动放回并按原来的档重新投。',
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

export const nudgeItem: ToolDef = {
  spec: {
    type: 'function', name: 'nudge_item',
    description: '给收件箱里一条还开着的条目重新定档：换档位、给或改最晚时限、把压后的（含用户说"以后再说"的）端回来。算一次新的投递：之前他看没看过不作数，身体按新档位在允许的时刻投。摘要里标着"没被看到"的条目不是被无视，是没送到：该用它往上调，而不是撤掉或降档。',
    inputSchema: obj({ item_id: str(''), nudge: num('想要的档 0 到 4', { minimum: 0, maximum: 4 }), see_by: str('ISO 时间；不给保持原样，给空串清掉'), why: str('为什么现在换档，会显示成这条的"为什么现在"') }, ['item_id', 'nudge', 'why']),
  },
  handle(a, ctx) {
    if (!ctx.inbox) return { ok: false, rejected: '收件箱还没接上' };
    return ctx.inbox.nudge(a.item_id, Math.round(a.nudge), a.see_by === undefined ? undefined : a.see_by, String(a.why ?? ''));
  },
};
