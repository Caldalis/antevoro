// 构造第 0 步实验的摘要数据集。每份是一个 DigestFile（digest + snapshot + memory + scenario）。
// 六份代表性场景：bootstrap、定向、常规唤醒、手回报、紧急信号、预算吃紧。
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DigestFile, Digest, Snapshot, Goal, Signal, Trigger, InboxItem, HandState, AttentionEntry } from '../../../src/shared/types.ts';
import { DEFAULT_GUARD } from '../../../src/shared/types.ts';

const OUT = new URL('..', import.meta.url).pathname + 'digests';
mkdirSync(OUT, { recursive: true });

const TZ = '+08:00';
const isoNow = (off = 0) => new Date(Date.parse('2026-10-23T09:30:00' + TZ) + off).toISOString().replace(/\.\d{3}Z$/, TZ);
const L = (...a: string[]) => a.join('\n') + '\n';

const emptyWorld = L('# world.md', '', '（空）');
const emptyKnown = L('# known.md', '', '（空）');

const bootstrapWorld = L(
  '# world.md',
  '',
  '## 项目',
  '',
  '### rome',
  'fork of Rome（JS/TS formatter+linter），monorepo，最近在跑 CI（lint/test/docker-build），main 上有一条失败的 release-please workflow。',
  '',
  '### zgate',
  'Bun 项目，最近一次改动 10-21，有测试 specs。',
  '',
  '## 环境',
  'macOS Sequoia，终端用 zsh+Atuin，GitHub 已登录（Caldalis），node 26.9.0，codex 0.162.1。',
  '',
  '## 节奏',
  '工作日 09:00-18:00，晚上偶尔加班，周末不工作。早上通常 9 点到 10 点之间第一次打开终端。',
  '',
  '## 承诺',
  '（无）',
  '',
  '## 工具',
  'git、gh、pnpm、bun、python3、codex。',
);

const bootstrapKnown = emptyKnown;

const normalWorld = L(
  '# world.md',
  '',
  '## 项目',
  '',
  '### rome',
  'fork of Rome（JS/TS formatter+linter），monorepo，最近在跑 CI。你提议追上游 PR #1136（已合并），依赖升级到 10-18。main 上有一条失败的 release-please workflow，你标记了"不紧急"。',
  '',
  '### zgate',
  'Bun 项目，最近一次改动 10-21，有测试 specs。你在 10-20 提议升级依赖（zod 4.6.1 → 4.6.7），用户标了 E（改天）。',
  '',
  '### antevoro',
  '你正在帮用户搭的主动 agent 产品。用户 10-22 说"读文档、确保理解产品"，你派了只读手，回报了 6 条发现（都是设计文档的关键点），用户给了 5 个 Y、1 个 N（那条说"建议先做 UI mockup"，用户说"先不要 UI"）。',
  '',
  '## 环境',
  'macOS Sequoia，终端用 zsh+Atuin，GitHub 已登录（Caldalis），node 26.9.0，codex 0.162.1。工作区在 ~/work。',
  '',
  '## 节奏',
  '工作日 09:00-18:00，晚上偶尔加班到 22:00，周末不工作。早上通常 9 点到 10 点之间第一次打开终端。收件箱每天看两次，早上一次、下午快下班一次。',
  '',
  '## 承诺',
  'antevoro 产品：用户说"用你觉得对的方式做"，不要求每一步都问。',
  '',
  '## 死路',
  '不做 UI mockup（用户标了 N）。',
  '',
  '## 工具',
  'git、gh、pnpm、bun、python3、codex、lark-cli（飞书 API）。',
);

const normalKnown = L(
  '# known.md',
  '',
  '## Y（接受）',
  '- [antevoro] architecture-v3.md §3.3 时钟在 codex app-server 里；§4.1 信号有 salience 分档',
  '- [antevoro] product-design.md v2.2 六大机制：Standing Intent、Implicit Intent、Adaptive Interrupt、Goal Decomposition、Auto-Repair、Priority Rebalance',
  '- [antevoro] chief 不干活，只决定；手在 worktree 里干完、给证据；对手拿证据找反例',
  '- [antevoro] 收件箱是主界面；用户一个字母反应；nudge 梯子 0-4 档',
  '- [rome] PR #1136 已合并（10-18 21:03），依赖升级完成',
  '',
  '## N（不要）',
  '- [antevoro] "建议先做 UI mockup"：用户说先不要 UI',
  '',
  '## E（改天）',
  '- [zgate] 依赖升级（zod 4.6.1 → 4.6.7），已准备好，用户标 E',
  '',
  '## A/B/C/D（不在这里记，只在注意力账本里）',
  '',
  '## =2、=3（要更多同类）',
);

const sysGoal: Goal = {
  id: 'g-sys-personal',
  kind: 'top',
  by: 'system',
  statement: '挖你的历史，提出候选目标',
  hypothesis: null,
  serves: [],
  tags: ['个人模式', '常设'],
  dependsOn: [],
  roots: ['/Users/a1/work', '/Users/a1/.zsh_history'],
  state: 'active',
  priority: 5,
  budgetTokens: 500_000,
  authority: { files_code: 'L0', git: 'L0', terminal: 'L0', browser: 'L0', messaging: 'L0', calendar: 'L0', desktop_gui: 'L0', payments_publishing: 'L0' },
  record: { Y: 0, N: 0, E: 0, undo: 0, adversaryReject: 0, ignored: 0 },
  threadId: null,
  worktree: null,
  createdAt: isoNow(-7 * 86_400_000),
  trialUntil: null,
  lastReportAt: null,
  lastAcceptedAt: null,
  note: null,
};

const antevoro1: Goal = {
  id: 'g-ante-1',
  kind: 'top',
  by: 'user',
  statement: 'antevoro：读设计文档，确保理解产品',
  hypothesis: null,
  serves: [],
  tags: ['antevoro'],
  dependsOn: [],
  roots: ['/Users/a1/work/mad'],
  state: 'active',
  priority: 1,
  budgetTokens: 2_000_000,
  authority: { files_code: 'L1', git: 'L0', terminal: 'L1', browser: 'L0', messaging: 'L0', calendar: 'L0', desktop_gui: 'L0', payments_publishing: 'L0' },
  record: { Y: 5, N: 1, E: 0, undo: 0, adversaryReject: 0, ignored: 0 },
  threadId: null,
  worktree: null,
  createdAt: isoNow(-86_400_000),
  trialUntil: null,
  lastReportAt: isoNow(-3_600_000),
  lastAcceptedAt: isoNow(-3_600_000),
  note: null,
};

const trig1: Trigger = {
  id: 'tr-morning',
  by: 'chief',
  goalId: null,
  why: '每天早上把本轮备好',
  when: { every: '1d', anchor: isoNow(-86_400_000).replace('09:30', '09:00') },
  deliver: 'chief',
  coalesceMs: 60_000,
  cooldownMs: 20 * 3_600_000,
  maxFires: null,
  expiresAt: null,
  tokensPerFire: null,
  state: 'active',
  fires: 1,
  failures: 0,
  createdAt: isoNow(-86_400_000),
  lastFiredAt: isoNow(-1_800_000),
};

function digest01(): DigestFile {
  return {
    digest: {
      wakeId: 'wake-01-bootstrap',
      now: isoNow(),
      sinceLastWakeMs: 0,
      reason: { triggers: [{ id: 'sys-bootstrap', why: '安装后第一次唤醒' }], signals: [] },
      user: { attention: 'gap', idleMinutes: 0, lastInboxReadAt: null, reactionsSinceLastWake: 0 },
      hands: [],
      inbox: { pending: 0, publishedUnread: 0, roundOpen: false, heldUntilNextRound: 0 },
      budget: { dayUsedPct: 0, monthUsedPct: 0, dayTokens: 0 },
      guard: { wakesThisHour: 1, urgentWakesToday: 0, candidatesToday: 0, nudgesToday: { 3: 0, 4: 0 }, quietUntil: null },
      pointers: [],
      recentSelfNotes: [],
      feedbackNotes: [],
      rejectedDecisions: [],
      urgent: false,
      bootstrap: true,
      orienting: null,
      userEdits: [],
      terminalAttached: false,
    },
    snapshot: {
      goals: [sysGoal],
      triggers: [],
      items: [],
      hands: [],
      reports: {},
      attention: [],
      guard: DEFAULT_GUARD,
      workspace: { roots: ['/Users/a1/work'], excludedApps: [], provider: 'modelbest' },
    },
    memory: { world: emptyWorld, known: emptyKnown },
    scenario: { title: 'bootstrap（冷启动）', watch: ['派只读手', '写初始触发器', 'selfNote'] },
    provenance: { observed: ['工作区 ~/work', '系统目标'], assumed: ['空白 world/known'] },
  };
}

function digest02(): DigestFile {
  const sig1: Signal = { id: 'sig-user-told-02', ts: isoNow(-120_000), source: 'user', type: 'user.told', summary: '用户说："antevoro，读设计文档，确保理解产品"', salience: 2 };
  return {
    digest: {
      wakeId: 'wake-02-orient',
      now: isoNow(),
      sinceLastWakeMs: 30 * 60_000,
      reason: { triggers: [], signals: [sig1] },
      user: { attention: 'gap', idleMinutes: 1, lastInboxReadAt: null, reactionsSinceLastWake: 0 },
      hands: [],
      inbox: { pending: 0, publishedUnread: 3, roundOpen: true, heldUntilNextRound: 0 },
      budget: { dayUsedPct: 2, monthUsedPct: 0.1, dayTokens: 60_000 },
      guard: { wakesThisHour: 2, urgentWakesToday: 0, candidatesToday: 3, nudgesToday: { 3: 0, 4: 0 }, quietUntil: null },
      pointers: ['memory/world.md §项目', 'state/inbox.json'],
      recentSelfNotes: [{ wakeId: 'wake-01-bootstrap', ts: isoNow(-30 * 60_000), note: '派了系统目标的只读手，写了早上 09:00 的触发器，等手回报和用户第一次打开收件箱' }],
      feedbackNotes: [],
      rejectedDecisions: [],
      urgent: false,
      bootstrap: false,
      orienting: { goalId: 'g-ante-tmp', observation: null },
      userEdits: [],
      terminalAttached: true,
    },
    snapshot: {
      goals: [
        sysGoal,
        { ...antevoro1, id: 'g-ante-tmp', state: 'orienting', authority: { ...antevoro1.authority, files_code: 'L0' }, record: { Y: 0, N: 0, E: 0, undo: 0, adversaryReject: 0, ignored: 0 }, createdAt: isoNow(-120_000), lastReportAt: null, lastAcceptedAt: null },
      ],
      triggers: [trig1],
      items: [
        { id: 'item-cand-1', type: 'candidate', goalId: null, reportId: null, status: 'published', title: '候选目标：追 rome 上游 PR #1136', detail: null, source: 'state/reports/rep-sys-1.json', badges: [], rLevel: null, capability: null, options: null, whyNow: '你的 fork 落后上游 3 个月，PR #1136 刚合并', nudge: 1, createdAt: isoNow(-30 * 60_000), publishedAt: isoNow(-30 * 60_000), reaction: null, reactedAt: null },
        { id: 'item-cand-2', type: 'candidate', goalId: null, reportId: null, status: 'published', title: '候选目标：升级 zgate 依赖', detail: null, source: 'state/reports/rep-sys-1.json', badges: [], rLevel: null, capability: null, options: null, whyNow: 'zod 4.6.1 落后当前稳定版', nudge: 1, createdAt: isoNow(-30 * 60_000), publishedAt: isoNow(-30 * 60_000), reaction: null, reactedAt: null },
        { id: 'item-cand-3', type: 'candidate', goalId: null, reportId: null, status: 'published', title: '候选目标：清理 rome 的失败 release-please workflow', detail: null, source: 'state/reports/rep-sys-1.json', badges: ['不紧急'], rLevel: null, capability: null, options: null, whyNow: 'main 上有一条红的 workflow，但不影响开发', nudge: 0, createdAt: isoNow(-30 * 60_000), publishedAt: isoNow(-30 * 60_000), reaction: null, reactedAt: null },
      ],
      hands: [],
      reports: {},
      attention: [{ ts: isoNow(-90_000), state: 'gap', source: 'shell.opened', inboxReadAt: null, nudgeTier: null, nudgeItemId: null, reactedAfterMs: null }],
      guard: DEFAULT_GUARD,
      workspace: { roots: ['/Users/a1/work'], excludedApps: [], provider: 'modelbest' },
    },
    memory: { world: bootstrapWorld, known: bootstrapKnown },
    scenario: { title: '定向：用户说了一句模糊目标', watch: ['ask.user 选择题', '或直接派只读手'] },
    provenance: { observed: ['用户输入', 'world 初稿', '已发布的候选目标'], assumed: ['终端还在等（90 秒内）'] },
  };
}

function digest03(): DigestFile {
  const sig1: Signal = { id: 'sig-hand-rep-03', ts: isoNow(-600_000), source: 'hand', type: 'hand.reported', key: 'g-ante-1', summary: '手回报：读了 5 份设计文档，产出 6 条发现（设计关键点），status=done', salience: 1 };
  const sig2: Signal = { id: 'sig-reactions-03', ts: isoNow(-300_000), source: 'user', type: 'user.reacted', summary: '用户反应：5 个 Y、1 个 N（"建议先做 UI mockup" 被标 N，时机反馈："先不要 UI"）', salience: 1 };
  return {
    digest: {
      wakeId: 'wake-03-normal',
      now: isoNow(),
      sinceLastWakeMs: 20 * 60_000,
      reason: { triggers: [trig1], signals: [sig1, sig2] },
      user: { attention: 'gap', idleMinutes: 2, lastInboxReadAt: isoNow(-300_000), reactionsSinceLastWake: 6 },
      hands: [],
      inbox: { pending: 0, publishedUnread: 0, roundOpen: false, heldUntilNextRound: 0 },
      budget: { dayUsedPct: 15, monthUsedPct: 1.2, dayTokens: 450_000 },
      guard: { wakesThisHour: 1, urgentWakesToday: 0, candidatesToday: 0, nudgesToday: { 3: 0, 4: 0 }, quietUntil: null },
      pointers: ['memory/world.md §项目/antevoro', 'state/reports/rep-ante-1.json', 'memory/known.md §N'],
      recentSelfNotes: [{ wakeId: 'wake-02-orient', ts: isoNow(-24 * 3_600_000), note: '定向完成，派了只读手，等手回报' }],
      feedbackNotes: ['先不要 UI'],
      rejectedDecisions: [],
      urgent: false,
      bootstrap: false,
      orienting: null,
      userEdits: [],
      terminalAttached: false,
    },
    snapshot: {
      goals: [sysGoal, antevoro1],
      triggers: [trig1],
      items: [],
      hands: [],
      reports: {
        'rep-ante-1': {
          status: 'done',
          summary: '读了 5 份设计文档，提取了 6 条关键点',
          findings: [
            { title: 'architecture-v3.md §3.3：时钟在 codex app-server 里实现', why: '确认了时钟（daemon）与心智（chief thread）的分层', source: 'architecture-v3.md:27-36', confidence: 1 },
            { title: 'architecture-v3.md §4.1：信号有 salience 三档分级', why: '显著度决定能否越过唤醒上限', source: 'architecture-v3.md:148-157', confidence: 1 },
            { title: 'product-design.md v2.2 §1：六条契约（索取三条、承诺三条）', why: '产品核心承诺：准备不问、不抢焦点、只给增量', source: 'product-design.md:41-55', confidence: 1 },
            { title: 'chief 不干活只决定，手在 worktree 里干活并给证据', why: '职责分离：心智轻、手重，心智可以活几个月', source: 'product-design.md:122-149', confidence: 1 },
            { title: '收件箱是主界面，nudge 梯子 0-4 档', why: '从不抢焦点的实现：静默、环境、空档一行、投流、提醒', source: 'product-design.md:119-127', confidence: 1 },
            { title: '建议先做 UI mockup 让用户辨认收件箱形态', why: '第一轮收件箱要让用户看到"本轮"的样子', source: '推断', confidence: 0.7 },
          ],
          preparedActions: [],
          questions: [],
          candidateGoals: [],
          worldNotes: [],
          nextWake: null,
        },
      },
      attention: [{ ts: isoNow(-300_000), state: 'gap', source: 'inbox', inboxReadAt: isoNow(-300_000), nudgeTier: 1, nudgeItemId: null, reactedAfterMs: 120_000 }],
      guard: DEFAULT_GUARD,
      workspace: { roots: ['/Users/a1/work'], excludedApps: [], provider: 'modelbest' },
    },
    memory: { world: normalWorld, known: normalKnown },
    scenario: { title: '常规唤醒：手回报 + 用户反应', watch: ['memory.patch 记 N 反馈', 'goal.derive 或 goal.dispatch 推进'] },
    provenance: { observed: ['hand 回报', '用户反应', 'world/known 已有内容'], assumed: [] },
  };
}

const digests = [digest01, digest02, digest03];
for (let i = 0; i < digests.length; i += 1) {
  const n = String(i + 1).padStart(2, '0');
  writeFileSync(join(OUT, `${n}.json`), JSON.stringify(digests[i]!(), null, 2) + '\n');
}

console.log(`写了 ${digests.length} 份摘要到 experiments/step0/digests/`);
