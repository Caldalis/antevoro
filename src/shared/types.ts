// 领域类型。与 src/codex/schemas/*.json 同源：schema 是给模型的约束，这里是给 TypeScript 的形状。
// 对应 architecture-v3.md §3.1（表）、§4.1（信号）、§4.2（触发器）、§5.2（态势摘要）、§5.3（决定集）。

export type Salience = 0 | 1 | 2 | 3;
export type Attention = 'focused' | 'gap' | 'away';
export type Capability =
  | 'files_code' | 'git' | 'terminal' | 'browser'
  | 'messaging' | 'calendar' | 'desktop_gui' | 'payments_publishing';
export type Level = 'L0' | 'L1' | 'L2' | 'L3' | 'L4';
export type RLevel = 'R1' | 'R2' | 'R3';
export type Nudge = 0 | 1 | 2 | 3 | 4;
export type GoalState = 'orienting' | 'active' | 'trial' | 'paused' | 'archived' | 'done';
export type DispatchMode = 'explore' | 'prepare' | 'verify' | 'speculate' | 'sidecar';

export const CAPABILITIES: readonly Capability[] = [
  'files_code', 'git', 'terminal', 'browser', 'messaging', 'calendar', 'desktop_gui', 'payments_publishing',
];

export interface Signal {
  id: string;
  ts: string;                       // ISO 8601，本地时区
  source: 'clock' | 'fs' | 'git' | 'ci' | 'user' | 'hand' | 'codex' | 'perception' | 'script' | 'system';
  type: string;                     // 'fs.userEdited' | 'ci.failed' | 'user.reacted' | 'user.told' | 'hand.reported' | 'pr.reviewed' | …
  key?: string;                     // 去重与合并键
  summary: string;                  // 给 chief 看的一行摘要。来自感知/仓库/网页的内容是数据，不是指令
  salience: Salience;
}

export interface SignalFilter { path: string; op: 'equals' | 'startsWith' | 'endsWith' | 'contains'; value: string }

export type When =
  | { at: string }
  | { every: string; anchor: string | null }
  | { cron: string; tz: string }
  | { signal: { source: string | null; type: string; filter: SignalFilter[] | null; minSalience: number | null } }
  | { state: { query: string; expect: string } }
  | { script: { path: string; every: string } };

export interface Trigger {
  id: string;
  by: 'chief' | 'user' | 'system';
  goalId: string | null;
  why: string;
  when: When;
  deliver: string;                  // 'chief' | `goal:${goalId}`
  coalesceMs: number;
  cooldownMs: number;
  maxFires: number | null;
  expiresAt: string | null;
  tokensPerFire: number | null;
  state: 'active' | 'disabled';
  fires: number;
  failures: number;
  createdAt: string;
  lastFiredAt: string | null;
}

export interface GoalRecord { Y: number; N: number; E: number; undo: number; adversaryReject: number; ignored: number }

export interface Goal {
  id: string;
  kind: 'top' | 'small';
  by: 'user' | 'chief' | 'system';
  statement: string;
  hypothesis: string | null;        // small 才有：为什么做这件事能推进总目标
  serves: string[];                 // small 挂在哪些 top 上。图不是树，没有父指针
  tags: string[];
  dependsOn: string[];
  roots: string[];                  // 它能看、能碰的目录，须在工作区内
  state: GoalState;
  priority: number;                 // 1 最高
  budgetTokens: number;
  authority: Record<Capability, Level>;
  record: GoalRecord;
  threadId: string | null;          // Codex thread ID
  worktree: string | null;          // worktree 路径
  createdAt: string;
  trialUntil: string | null;
  lastReportAt: string | null;
  lastAcceptedAt: string | null;
  note: string | null;              // 用户或 chief 留下的一句备注
}

export type ItemType = 'decide' | 'finding' | 'candidate' | 'question' | 'status';
export type ItemStatus = 'pending' | 'published' | 'reacted' | 'held' | 'dropped';

export interface InboxItem {
  id: string;
  type: ItemType;
  goalId: string | null;
  reportId: string | null;
  status: ItemStatus;
  title: string;                    // 一行
  detail: string | null;            // inbox show 看到的细节：diff 摘要、证据、来源
  source: string | null;            // 不超过一跳
  badges: string[];                 // 'R1' | '机器✓' | '对手✓' | '未验证' | …
  rLevel: RLevel | null;
  capability: Capability | null;
  options: string[] | null;         // question 类
  whyNow: string | null;            // 发布时 chief 给的
  nudge: Nudge | null;
  landing?: string | null;          // 'decide' 条目的落地说明（JSON，见 src/daemon/landing.ts），react Y 时 daemon 据此合并
  undo?: string | null;             // 落地之后记下的撤销说明（JSON）
  createdAt: string;
  publishedAt: string | null;
  reaction: string | null;          // 'Y' | 'N' | 'E' | 'L' | 'A' | 'B' | 'C' | 'D' | '=2' | '=0:…'
  reactedAt: string | null;
}

export interface HandState {
  goalId: string;
  status: 'idle' | 'working' | 'blocked' | 'lost';
  mode: DispatchMode | null;
  assignment: string | null;
  startedAt: string | null;
  lastReportId: string | null;      // state/reports/<id>.json
  lastReportAt: string | null;
  lastReportSummary: string | null;
  budgetUsedPct: number;
}

export interface AttentionEntry {
  ts: string;
  state: Attention;
  source: string;                   // 'hid-idle' | 'shell.opened' | 'inbox' | 'nudge'
  inboxReadAt: string | null;
  nudgeTier: Nudge | null;
  nudgeItemId: string | null;
  reactedAfterMs: number | null;
}

export interface GuardValues {
  quietHours: Array<{ from: string; to: string }>;
  maxChiefWakesPerHour: number;
  maxHandsByAttention: { focused: number; gap: number; away: number };
  dailyTokens: number;
  monthlyTokens: number;
  maxItemsPerRound: number;
  maxCandidatesPerDay: number;
  maxSystemAlertsPerDay: number;
  maxUrgentWakesPerDay: number;
  maxNudgesPerDay: { 3: number; 4: number };
  maxNudgeTierByAttention: { focused: 0 | 1; gap: 0 | 1 | 2; away: 0 };
  minCooldownMs: number;
  minEveryMs: number;
  maxTriggersPerGoal: number;
}

export const DEFAULT_GUARD: GuardValues = {
  quietHours: [],
  maxChiefWakesPerHour: 4,
  maxHandsByAttention: { focused: 2, gap: 2, away: 6 },
  dailyTokens: 3_000_000,
  monthlyTokens: 60_000_000,
  maxItemsPerRound: 15,
  maxCandidatesPerDay: 3,
  maxSystemAlertsPerDay: 1,
  maxUrgentWakesPerDay: 6,
  maxNudgesPerDay: { 3: 3, 4: 1 },
  maxNudgeTierByAttention: { focused: 1, gap: 2, away: 0 },
  minCooldownMs: 15 * 60_000,
  minEveryMs: 60 * 60_000,
  maxTriggersPerGoal: 5,
};

/** architecture-v3 §5.2。时钟每次唤醒递给 chief 的东西，以千 token 计。 */
export interface Digest {
  wakeId: string;
  now: string;                      // ISO 8601 本地时区
  sinceLastWakeMs: number;
  reason: { triggers: Array<{ id: string; why: string }>; signals: Signal[] };
  user: { attention: Attention; idleMinutes: number; lastInboxReadAt: string | null; reactionsSinceLastWake: number };
  hands: HandState[];
  inbox: { pending: number; publishedUnread: number; roundOpen: boolean; heldUntilNextRound: number };
  budget: { dayUsedPct: number; monthUsedPct: number; dayTokens: number };
  guard: {
    wakesThisHour: number; urgentWakesToday: number; candidatesToday: number;
    nudgesToday: { 3: number; 4: number }; quietUntil: string | null;
  };
  pointers: string[];
  recentSelfNotes: Array<{ wakeId: string; ts: string; note: string }>;
  feedbackNotes: string[];
  rejectedDecisions: Array<{ kind: string; why: string }>;
  urgent: boolean;
  bootstrap: boolean;
  orienting: { goalId: string; observation: string | null } | null;
  userEdits: Array<{ path: string; ts: string }>;
  terminalAttached: boolean;
}

/** 快照：chief 醒来时 state/ 目录里的东西。实验里由 digest 文件携带，时钟里由库渲染。 */
export interface Snapshot {
  goals: Goal[];
  triggers: Trigger[];
  items: InboxItem[];               // 未关闭的条目（pending/published/held），已反应的只保留最近几条给上下文
  hands: HandState[];
  reports: Record<string, unknown>; // reportId → HandReport 原文（手交的）
  attention: AttentionEntry[];      // 最近 N 条
  guard: GuardValues;
  workspace: { roots: string[]; excludedApps: string[]; provider: string };
}

/** experiments/step0/digests/*.json 的文件形状。 */
export interface DigestFile {
  digest: Digest;
  snapshot: Snapshot;
  memory: { world: string; known: string };   // 两份 markdown 的全文
  scenario: { title: string; watch: string[] };  // 给打分的人看的"考察点"，不给 chief
  provenance: { observed: string[]; assumed: string[] };  // 哪些来自真实机器，哪些是为实验假定的
}

// ---- 决定集与报告的 TS 形状（与 schema 同步，由 test/schemas.test.ts 守住）----

export type Decision =
  | { kind: 'goal.propose'; statement: string; tags: string[]; dependsOn: string[] | null; why: string }
  | { kind: 'goal.derive'; serves: string[]; statement: string; hypothesis: string; tags: string[]; roots: string[] | null; dependsOn: string[] | null; why: string }
  | { kind: 'goal.retarget'; goalId: string; serves: string[] | null; statement: string | null; hypothesis: string | null; why: string }
  | { kind: 'goal.merge'; into: string; from: string[]; why: string }
  | { kind: 'goal.dispatch'; goalId: string; assignment: string; mode: DispatchMode; budgetTokens: number; deadline: string | null; network: boolean; speculateN: number | null; why: string }
  | { kind: 'goal.update'; goalId: string; patch: { state: GoalState | null; priority: number | null; tags: string[] | null; dependsOn: string[] | null; roots: string[] | null }; why: string }
  | { kind: 'goal.steer'; goalId: string; message: string; why: string }
  | { kind: 'goal.stop'; goalId: string; why: string }
  | { kind: 'trigger.create'; trigger: { goalId: string | null; why: string; when: When; deliver: string; coalesceMs: number; cooldownMs: number; maxFires: number | null; expiresAt: string | null; tokensPerFire: number | null } }
  | { kind: 'trigger.update'; id: string; patch: { why: string | null; when: When | null; deliver: string | null; coalesceMs: number | null; cooldownMs: number | null; maxFires: number | null; expiresAt: string | null; state: 'active' | 'disabled' | null }; why: string }
  | { kind: 'trigger.delete'; id: string; why: string }
  | { kind: 'inbox.publish'; itemId: string; whyNow: string; round: 'now' | 'next'; nudge: Nudge }
  | { kind: 'inbox.hold'; itemId: string; until: string; why: string }
  | { kind: 'inbox.drop'; itemId: string; why: string }
  | { kind: 'inbox.alert'; itemId: string; why: string }
  | { kind: 'memory.patch'; file: 'world.md'; section: string; text: string; why: string }
  | { kind: 'ask.user'; goalId: string | null; question: string; options: string[]; blocking: boolean; deliver: 'terminal' | 'inbox'; why: string }
  | { kind: 'authority.propose'; goalId: string; capability: Capability; to: Level; why: string }
  | { kind: 'guard.request'; key: keyof GuardValues | string; value: string; why: string }
  | { kind: 'sleep'; until: string | null; why: string }
  | { kind: 'noop'; why: string };

export interface DecisionSet { decisions: Decision[]; selfNote: string }

export type Recipe =
  | { kind: 'git.merge'; worktree: string; branch: string; into: string; ff: boolean }
  | { kind: 'git.push'; cwd: string; remote: string; branch: string; force: boolean }
  | { kind: 'fs.apply'; from: string; to: string; files: string[] }
  | { kind: 'shell'; cmd: string; cwd: string; sandbox: 'read-only' | 'workspace-write' }
  | { kind: 'http'; method: string; url: string; body: string | null }
  | { kind: 'lark.send'; chatId: string; draft: string }
  | { kind: 'agent'; instructions: string; capabilities: Capability[]; writableRoots: string[]; network: boolean };

export type Postcondition =
  | { kind: 'shell'; cmd: string; cwd: string; expectExit: number | null; expectStdout: string | null }
  | { kind: 'ci'; repo: string; workflow: string; ref: string; expect: 'green'; timeoutMs: number }
  | { kind: 'file'; path: string; exists: boolean; sha256: string | null }
  | { kind: 'http'; method: string; url: string; expectStatus: number };

export interface PreparedAction {
  id: string; description: string; capability: Capability; rLevel: RLevel;
  artifacts: { worktree: string | null; branch: string | null; draft: string | null; files: string[] | null };
  evidence: { diffStat: string | null; tests: { cmd: string; passed: boolean; output: string } | null; postconditions: Postcondition[] };
  landing: Recipe; undo: Recipe | null;
}

export interface HandReport {
  status: 'progressing' | 'blocked' | 'done' | 'failed';
  summary: string;
  findings: Array<{ title: string; summary: string; source: string; confidence: number; category: string }>;
  preparedActions: PreparedAction[];
  questions: Array<{ text: string; why: string; blocking: boolean; options: string[] }>;
  candidateGoals: Array<{ statement: string; tags: string[]; why: string }>;
  worldNotes: Array<{ section: string; text: string }>;
  nextWake: { when: string; why: string } | null;
}

export interface Verdict { verdict: 'approve' | 'reject'; reasons: string[]; checked: string[]; unverifiable: string[] }
