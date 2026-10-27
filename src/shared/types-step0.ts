// 只给 experiments/step0 用的类型：第 0 步实验的决定集、报告、态势摘要文件。运行路径不再用（D47、D50）。
import type { Capability, Level, RLevel, Nudge, GoalState, When, Signal, Attention, Goal, Trigger, InboxItem, AttentionEntry, GuardValues } from './types.ts';
export type DispatchMode = 'explore' | 'prepare' | 'verify' | 'speculate' | 'sidecar';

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


/** experiments/step0/digests/*.json 的文件形状。 */
export interface DigestFile {
  digest: Digest;
  snapshot: Snapshot;
  memory: { world: string; known: string };   // 两份 markdown 的全文
  scenario: { title: string; watch: string[] };  // 给打分的人看的"考察点"，不给 chief
  provenance: { observed: string[]; assumed: string[] };  // 哪些来自真实机器，哪些是为实验假定的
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
