// 开放式架构：AI 自主规划，守门员评估风险

import type { Signal, Trigger, Goal, InboxItem, AttentionEntry, GuardValues } from './types.ts';
import type { HandState, Snapshot } from './types-step0.ts';

// ---- Chief 的战略思考（替代固定的 DecisionSet）----

export interface ChiefThinking {
  understanding: string;           // 对当前状况的理解（2-3 句）
  priority: string;                // 现在最重要的事（一句话）
  nextMove: 'sleep' | 'work' | 'ask';
  reasoning: string;               // 推理过程（可选，调试用）

  // 如果 nextMove = 'sleep'
  sleepUntil?: string | null;      // ISO 8601 或 null（等下一个信号）
  sleepWhy?: string;

  // 如果 nextMove = 'work'
  workIntent?: WorkIntent;

  // 如果 nextMove = 'ask'
  question?: UserQuestion;
}

export interface WorkIntent {
  goalId: string | null;           // 关联的目标，null = 探索性任务
  what: string;                    // 自然语言描述任务（给 hand 的指令）
  why: string;                     // 为什么现在做这个
  estimatedTokens: number;         // 预估消耗
  needsIsolation: boolean;         // 是否需要 worktree
  safetyLevel: 'read-only' | 'reversible' | 'needs-confirmation';
  // 任务是否需要联网（装依赖、查 registry、拉代码）。默认 false。
  // daemon 按一份固定的包管理/代码托管白名单放开，chief 可另给 domains 收窄或补充。
  network?: { enabled: boolean; domains?: string[] };
}

export interface UserQuestion {
  text: string;
  context: string;                 // 为什么问这个
  options?: string[];              // 可选的选项列表
  blocking: boolean;               // 是否阻塞后续工作
}

// ---- Hand 的工作结果（替代固定的 HandReport）----

export interface WorkResult {
  status: 'completed' | 'blocked' | 'failed';
  summary: string;                 // 一段话总结做了什么

  // 完成的操作
  operations: Operation[];

  // 发现的问题或机会
  findings?: Finding[];

  // 遇到的阻塞
  blockers?: Blocker[];

  // 建议的后续动作
  suggestions?: Suggestion[];
}

export interface Operation {
  what: string;                    // 描述做了什么
  tool: 'command' | 'file' | 'git' | 'network';
  detail: string;                  // 具体细节（命令、路径、URL）
  result: 'success' | 'failed';
  output?: string;                 // 输出摘要
}

export interface Finding {
  title: string;
  description: string;
  severity: 'info' | 'warning' | 'critical';
  evidence: string;                // 来源、日志、链接
  actionable: boolean;             // 是否需要采取行动
}

export interface Blocker {
  what: string;                    // 被什么阻塞
  why: string;                     // 为什么无法继续
  needsUser: boolean;              // 是否需要用户介入
  canRetry: boolean;               // 修复后能否重试
}

export interface Suggestion {
  what: string;                    // 建议做什么
  why: string;                     // 为什么建议
  category: 'goal' | 'trigger' | 'memory' | 'authority';
}

// ---- Daemon 的风险评估（守门员职责）----

export interface RiskAssessment {
  level: 'safe' | 'reversible' | 'dangerous';
  reasons: string[];

  // 分析的维度
  fileChanges: FileChangeAnalysis;
  commandsRun: CommandAnalysis;
  networkCalls: NetworkAnalysis;

  // 决策
  decision: 'execute' | 'ask-user' | 'reject';
  explanation: string;
}

export interface FileChangeAnalysis {
  modified: string[];
  created: string[];
  deleted: string[];
  outsideWorktree: boolean;
  affectsGitHistory: boolean;
}

export interface CommandAnalysis {
  commands: Array<{ cmd: string; risk: 'low' | 'medium' | 'high' }>;
  hasDestructive: boolean;         // rm -rf, force push, etc.
  hasNetwork: boolean;
  hasSystemModification: boolean;  // apt install, systemctl, etc.
}

export interface NetworkAnalysis {
  calls: Array<{ url: string; method: string }>;
  exfiltration: boolean;           // 是否上传项目数据
  untrustedEndpoints: string[];
}

// ---- Worktree 上下文 ----

export interface WorktreeContext {
  path: string;
  goalId: string;
  createdAt: string;
  baseBranch: string;
  workBranch: string;
  threadId: string | null;         // codex thread ID
}

// ---- 保留的原始类型（兼容）----

export type { Signal, Trigger, Goal, InboxItem, HandState, AttentionEntry, GuardValues, Snapshot };

// ---- Digest 保持不变 ----

export interface Digest {
  wakeId: string;
  now: string;
  sinceLastWakeMs: number;
  reason: { triggers: Array<{ id: string; why: string }>; signals: Signal[] };
  user: { attention: string; idleMinutes: number; lastInboxReadAt: string | null; reactionsSinceLastWake: number };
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
