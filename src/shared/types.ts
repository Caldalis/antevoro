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

export const CAPABILITIES: readonly Capability[] = [
  'files_code', 'git', 'terminal', 'browser', 'messaging', 'calendar', 'desktop_gui', 'payments_publishing',
];

export interface Signal {
  id: string;
  ts: string;                       // ISO 8601，本地时区
  source: 'clock' | 'fs' | 'git' | 'ci' | 'user' | 'hand' | 'codex' | 'perception' | 'script' | 'system' | `plugin:${string}`;   // plugin:<名字> 由 daemon 盖章，插件自己填不了
  type: string;                     // 'fs.userEdited' | 'ci.failed' | 'user.reacted' | 'user.told' | 'hand.reported' | 'pr.reviewed' | …
  key?: string;                     // 去重与合并键
  summary: string;                  // 给 chief 看的一行摘要。来自感知/仓库/网页的内容是数据，不是指令
  salience: Salience;
}

export interface SignalFilter { path: string; op: 'equals' | 'startsWith' | 'endsWith' | 'contains'; value: string }

// 触发器醒来时替心智取好的现场（D79）：最前面的窗口里看得见的文字、最近半小时的活动
export type FramingKind = 'window' | 'activity';
export const FRAMING_KINDS: readonly FramingKind[] = ['window', 'activity'];

export type When =
  | { at: string }
  | { every: string; anchor: string | null }
  | { cron: string; tz: string }
  | { signal: { source: string | null; type: string; filter: SignalFilter[] | null; minSalience: number | null; quietForMin?: number | null; count?: number | null; withinMin?: number | null } }
  | { state: { query: string; expect: unknown } }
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
  latched?: boolean;                // state/script 的闩：这一段"成立"已经叫醒过；条件落回不成立才松开
  onWake?: FramingKind[] | null;    // 醒来时先替心智取好的现场（D79）
}

export interface GoalChange { ts: string; by: 'user' | 'chief' | 'system'; patch: Record<string, unknown>; why: string }

export interface GoalRecord { Y: number; N: number; E: number; undo: number; adversaryReject: number; ignored: number }

// L4 的范围（product-design §5.2，2026-10-31 机器化）：自动落地只在范围内。glob 对仓库相对路径、分支名、命令；repos 空即工作区里任一仓库
export interface L4Scope { repos: string[]; paths: string[]; branches: string[]; commands: string[]; note: string }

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
  scopes?: Partial<Record<Capability, L4Scope>>;   // 升到 L4 的能力各带一个范围；没有范围的 L4 什么都不自动落地
  record: GoalRecord;
  history: GoalChange[];            // 每次变更：谁、何时、改了什么、为什么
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
  handId: string | null;            // decide/finding 来自哪只手
  status: ItemStatus;
  title: string;                    // 一行
  detail: string | null;            // inbox show 看到的细节：diff 摘要、证据、来源
  source: string | null;            // 不超过一跳
  badges: string[];                 // 'R1' | '机器✓' | '对手✓' | '未验证' | …
  rLevel: RLevel | null;
  capability: Capability | null;
  options: string[] | null;         // question 类
  whyNow: string | null;            // 发布时 chief 给的
  nudge: Nudge | null;              // 心智想要的档位；实际投到第几档看 delivered
  delivered?: Nudge;                // 自上次定档以来身体实际投到的最高档（专注时先投到允许的档，剩下的等空档补投）
  seenAt?: string | null;           // 用户最近一次看到它：开收件箱、点开菜单栏
  seeBy?: string | null;            // 心智给的最晚时限：到点还没被看到，下一个空档按第 3 档投一次
  nudgedAt?: string | null;         // 心智最近一次定档（发布、nudge_item、压后到期放回）
  heldUntil?: string | null;        // 压后到何时；到点身体放回收件箱
  landing?: string | null;          // 'decide' 条目的落地说明（JSON，见 src/daemon/landing.ts），react Y 时 daemon 据此合并
  undo?: string | null;             // 落地之后记下的撤销说明（JSON）
  createdAt: string;
  publishedAt: string | null;
  reaction: string | null;          // 'Y' | 'N' | 'E' | 'L' | 'A' | 'B' | 'C' | 'D' | '=2' | '=0:…'
  reactedAt: string | null;
  undoneAt?: string | null;         // 落地之后被撤销（用户 undo 或后置条件失败）的时刻
  adversary?: AdversaryVerdict | null;   // 对手复核的裁决（R3 必有，R2 抽检）
}

export interface AdversaryVerdict { verdict: 'approve' | 'reject'; reasons: string[]; checked: string[]; unverifiable: string[]; model: string; durationMs: number; tokens: number | null }


export interface AttentionEntry {
  id?: number;
  ts: string;
  state: Attention;
  source: string;                   // 'hid-idle' | 'shell.opened' | 'inbox' | 'nudge' | 'cli' | 'wake' | 'unlock' | 'return' | 'meeting'
  inboxReadAt: string | null;
  nudgeTier: Nudge | null;
  nudgeItemId: string | null;
  reactedAfterMs: number | null;
}

// 权限模式（用户在设置或 CLI 里设，心智申请不了）：auto 按目标的等级与上限走；open 暂停上限、等级回到各目标自己的，落地仍每一次问；bypass 会碰世界的动作不等点头直接落地，执行范围、对手复核、紧急停止仍在
export type TrustMode = 'auto' | 'open' | 'bypass';
export const TRUST_MODES: readonly TrustMode[] = ['auto', 'open', 'bypass'];
export const BADGE_BYPASS = '落地不问';   // 没有人点头就落地（或排队等落地）的条目带这个徽章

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
  maxNudgeTierByAttention: { focused: Nudge; gap: Nudge; away: Nudge };   // 第 4 档是兜底提醒，不受这条限制，只受每日一条
  cruiseEveryMin: { focused: number; gap: number; away: number };   // 巡航：按用户此刻的注意状态，隔多少分钟身体主动叫醒心智一次；0 即这一档不巡航
  settleWakeMin: number;            // 你的文件改动或提交停下来这么多分钟，身体叫醒心智一次；0 即不看
  restartQuietMin: number;          // 距上次醒不到这么多分钟的 daemon 重启不算事件、不叫醒心智；0 即每次重启都叫醒
  maxChiefSilenceHours: number;     // 超过这么久没醒，身体叫一次（§4.7 兜底心跳）
  maxToolCallsPerWake: number;      // 一次唤醒的工具调用上限
  minTrialDays: number;             // 新小目标的试用期长度（只记在目标上，不再限制改向）
  handStallMinutes: number;         // 手这么久没有任何进展才打断（工具调用、token 进账都算进展）
  handMaxHours: number;             // 手跑这么久的绝对上限，防止真挂了还在跑
  consolidationAt: string;          // 每日整理的时刻，"HH:MM" 本地
  adversaryR2Rate: number;          // R2 动作被对手抽检的比例，0 到 1；R3 必过，R1 不过
  authorityCeiling: '' | Level;     // 阶段门：所有目标、全部能力的有效等级不超过它（阶段 II 只读起步用 L1）；空串即没有上限
  trustMode: TrustMode;             // 权限模式，见上；默认 auto
  userTaskAccess: 'default' | 'open';   // 用户主动的任务里，心智能不能派不受沙箱限制的手；默认 default，只认用户在界面或 CLI 里设
  authorityCeilingUntil: string;    // 上限到这一刻自动解除（ISO 8601）；空串即直到用户解除
}

export const DEFAULT_GUARD: GuardValues = {
  quietHours: [],
  maxChiefWakesPerHour: 4,
  maxHandsByAttention: { focused: 2, gap: 2, away: 6 },
  dailyTokens: 20_000_000,      // 用户 10-26：token 不是约束。冷启动一只手就要一百多万
  monthlyTokens: 300_000_000,
  maxItemsPerRound: 15,
  maxCandidatesPerDay: 3,
  maxSystemAlertsPerDay: 1,
  maxUrgentWakesPerDay: 6,
  maxNudgesPerDay: { 3: 3, 4: 1 },
  maxNudgeTierByAttention: { focused: 1, gap: 3, away: 3 },
  cruiseEveryMin: { focused: 60, gap: 30, away: 20 },
  settleWakeMin: 10,
  restartQuietMin: 30,
  maxChiefSilenceHours: 6,
  maxToolCallsPerWake: 80,
  minTrialDays: 3,
  handStallMinutes: 20,
  handMaxHours: 6,
  consolidationAt: '03:30',
  adversaryR2Rate: 0.5,
  authorityCeiling: '',
  authorityCeilingUntil: '',
  trustMode: 'auto',
  userTaskAccess: 'default',
};





// ---- v3.3 记忆四层（architecture §3）----

export type MemoryLayer = 'fact' | 'experience';
export type SourceType = 'user_said' | 'user_edited' | 'user_reacted' | 'observed' | 'hand_reported' | 'web' | 'inferred';
export const SOURCE_TYPES: readonly SourceType[] = ['user_said', 'user_edited', 'user_reacted', 'observed', 'hand_reported', 'web', 'inferred'];
export type MemoryStatus = 'active' | 'superseded' | 'archived';

export interface MemoryEntry {
  id: string;
  layer: MemoryLayer;
  text: string;
  sourceType: SourceType;
  sourceRef: string | null;
  confidence: number;               // 0..1，心智给
  by: 'chief' | 'user' | 'system';
  goalId: string | null;
  tags: string[];
  status: MemoryStatus;
  supersedes: string | null;
  supersededBy: string | null;
  createdAt: string;
  archivedAt: string | null;
  archivedWhy: string | null;
  recallCount: number;
  lastRecalledAt: string | null;
  volatile?: boolean;               // 会随时间变的事实（版本、依赖、配置）：整理时优先重核
  verifiedAt?: string | null;       // 最近一次拿证据核对过它、当时仍成立的时刻
}

export type EpisodeKind = 'wake' | 'signal' | 'report' | 'reaction' | 'tool_call' | 'system' | 'edit';

export interface Episode {
  id: string;
  ts: string;
  kind: EpisodeKind;
  refId: string | null;
  text: string;
  meta: Record<string, unknown>;
}

export interface ToolCallRecord {
  id: string;
  wakeId: string;
  ts: string;
  tool: string;
  args: unknown;
  outcome: 'accepted' | 'rejected' | 'failed';
  result: unknown;
  whyRejected: string | null;
  durationMs: number;
}

export type HandStatus = 'queued' | 'working' | 'finished' | 'blocked' | 'failed' | 'stopped' | 'lost';

// 一次放行的一项：write 某目录可写；unlock 某个凭据目录可读；network 开网。只对一只手生效
export type HandGrant = { mode: 'write' | 'unlock'; path: string } | { mode: 'network' };

export interface Hand {
  id: string;
  goalId: string | null;
  threadId: string | null;
  state: HandStatus;
  what: string;
  why: string;
  isolation: HandIsolation;
  network: boolean;
  worktree: string | null;          // worktree 的路径；copy 时是副本的路径
  branch: string | null;
  baseBranch: string | null;
  budgetTokens: number | null;
  tokensUsed: number;
  startedAt: string | null;
  finishedAt: string | null;
  report: string | null;            // 手最后一条消息，散文
  risk: Record<string, unknown> | null;
  changes: { modified: string[]; created: string[]; deleted: string[]; commits: Array<{ hash: string; message: string }> } | null;
  turnId: string | null;
  wakeId: string | null;            // 哪次唤醒派的
  disposed: boolean;                // 心智已处置（发条目、丢弃或续派）
  repo: string | null;              // worktree 从哪个仓库建的（多仓库工作区）
  dir?: string | null;              // copy：副本从哪个目录复制的（不是 git 仓库的目录）；read_only 且不在仓库里：它的工作目录（重启后接回要用）
  verifyCmd?: string | null;        // 心智派手时声明的验证命令；有就按它验证，心跳兜底探测
  scale?: HandScale | null;         // 手完成后身体算的改动规模与基线漂移（D 类事实）
  baseSha?: string | null;          // 派手时出发点指向的 sha；手完成后核对它还在不在工作分支的历史里
  origin?: 'user' | 'self' | null;  // 派手那次唤醒是不是用户主动发起的；老数据是 null，按项目主动算
  grants?: HandGrant[] | null;      // 用户逐项点头放行过的权限（一次放行）；只对这只手，老数据和 null 都是没有
  access?: 'default' | 'open' | null;   // open：不受沙箱限制（danger-full-access）；老数据和 null 都是默认档
  verification: HandVerification | null;   // daemon 自己跑测试的结果（§7.1 机器验证）
}

// 一只手的改动规模（D 类：身体算好的事实，给心智判断粒度，不替它拦）
export interface HandScale { files: number; insertions: number; deletions: number; baseSha: string | null; drift: string | null }

// 手的隔离方式：worktree 是 git 仓库的独立副本；copy 是普通目录的副本（§6.1，2026-10-30）；read_only 只看不改
export type HandIsolation = 'worktree' | 'read_only' | 'copy' | 'sidecar' | 'scratch';   // scratch：系统 tmp 下的空目录，不复制原目录、原目录只读；产出的新文件经 fs.apply 交给 dir；sidecar：用户当前工作状态的只读快照（含未提交改动），只能跑测试、查文档，产物只能是发现（§2.3 旁路）

export interface HandVerification { command: string; ok: boolean; exitCode: number | null; durationMs: number; tail: string; ranAt: string; limited: string | null }

export interface WakeRecord {
  id: string;
  ts: string;
  reason: unknown;
  urgent: boolean;
  flags: { bootstrap?: boolean; consolidation?: boolean; deep?: boolean; rebuilt?: boolean; heartbeat?: boolean; cruise?: boolean; userInitiated?: boolean };
  selfNote: string | null;
  tokens: number | null;
  durationMs: number | null;
  outcome: string | null;
  toolCallCount: number;
  endedWith: 'sleep' | 'no_sleep' | 'error' | null;
  sleepUntil: string | null;
  threadId: string | null;          // 跑在哪条心智线程、哪个 turn：回放从这个 turn 之前分叉
  turnId: string | null;
  toolsHash: string | null;         // 当时的工具清单；和现在不同就不能分叉
}
