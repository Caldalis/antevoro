// app-server 协议里本产品用到的那几个形状。完整协议由 `codex app-server generate-ts --experimental` 生成在 protocol/（不入库），
// test/protocol.lock.test.ts 守住这里引用的字段仍在 0.162.1 里。

export type JsonValue = number | string | boolean | JsonValue[] | { [k: string]: JsonValue | undefined } | null;

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type AskForApproval = 'untrusted' | 'on-request' | 'never';

export interface DynamicToolSpec {
  type: 'function';
  name: string;
  description: string;
  inputSchema: JsonValue;
}

export interface ThreadStartParams {
  model?: string | null;
  modelProvider?: string | null;
  cwd?: string | null;
  approvalPolicy?: AskForApproval | null;
  sandbox?: SandboxMode | null;
  permissions?: string | null;                 // 命名权限档，不能和 sandbox 同给
  config?: Record<string, JsonValue> | null;   // 点号键的配置覆盖
  developerInstructions?: string | null;
  ephemeral?: boolean | null;
  dynamicTools?: DynamicToolSpec[] | null;     // 需 initialize.capabilities.experimentalApi
}

export interface ThreadResumeParams {
  threadId: string;
  excludeTurns?: boolean;
  developerInstructions?: string | null;
  model?: string | null;
  modelProvider?: string | null;
  cwd?: string | null;
  approvalPolicy?: AskForApproval | null;
  sandbox?: SandboxMode | null;
  permissions?: string | null;
  config?: Record<string, JsonValue> | null;
}

// 从一条线程在某个 turn 之前分叉出新线程：前文一致、工具跟着线程走。ephemeral 的分叉必须 excludeTurns（0.162.1 实测）
export interface ThreadForkParams {
  threadId: string;
  beforeTurnId?: string | null;                // 不含这个 turn 及之后的
  lastTurnId?: string | null;                  // 含到这个 turn；不能与 beforeTurnId 同给
  model?: string | null;
  modelProvider?: string | null;
  cwd?: string | null;
  approvalPolicy?: AskForApproval | null;
  sandbox?: SandboxMode | null;
  permissions?: string | null;
  config?: Record<string, JsonValue> | null;
  developerInstructions?: string | null;
  ephemeral?: boolean;
  excludeTurns?: boolean;
}

export interface ThreadInfo { id: string; ephemeral?: boolean; cwd?: string; model?: string; status?: unknown; turns?: unknown[]; forkedFromId?: string | null }

export interface ThreadStartResponse {
  thread: ThreadInfo;
  model: string;
  modelProvider: string;
  sandbox: { type: string; writableRoots?: string[]; networkAccess?: boolean };
  approvalPolicy: AskForApproval | Record<string, unknown>;
  activePermissionProfile: { id: string; extends?: string } | null;
}

export interface UserInputText { type: 'text'; text: string; text_elements: unknown[] }

export interface TurnStartParams {
  threadId: string;
  input: UserInputText[];
  cwd?: string | null;
  permissions?: string | null;
  model?: string | null;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | null;
}

export type TurnStatus = 'completed' | 'interrupted' | 'failed' | 'inProgress';
export interface TurnError { message: string; additionalDetails?: string | null }
export interface Turn { id: string; status: TurnStatus; error?: TurnError | null; items?: ThreadItem[] }
export interface TurnStartResponse { turn: Turn }

export type ThreadItem =
  | { type: 'agentMessage'; id: string; text: string; phase?: string | null }
  | { type: 'userMessage'; id: string; content: unknown[] }
  | { type: 'reasoning'; id: string; summary: string[]; content: string[] }
  | { type: 'commandExecution'; id: string; command: string; cwd: string; status: string; exitCode: number | null; aggregatedOutput: string | null; durationMs: number | null }
  | { type: 'fileChange'; id: string; changes: unknown[]; status: string }
  | { type: 'dynamicToolCall'; id: string; tool: string; namespace: string | null; arguments: JsonValue; status: string; success: boolean | null; durationMs: number | null }
  | { type: 'mcpToolCall'; id: string; server: string; tool: string; status: string; arguments: JsonValue }
  | { type: string; id: string; [k: string]: unknown };

export interface TokenUsageBreakdown {
  totalTokens: number; inputTokens: number; cachedInputTokens: number;
  cacheWriteInputTokens: number; outputTokens: number; reasoningOutputTokens: number;
}

// ---- 通知 ----
export interface TurnStartedNotification { threadId: string; turn: Turn }
export interface TurnCompletedNotification { threadId: string; turn: Turn }
export interface ItemCompletedNotification { threadId: string; turnId: string; item: ThreadItem; completedAtMs: number }
export interface ThreadTokenUsageUpdatedNotification {
  threadId: string; turnId: string;
  tokenUsage: { total: TokenUsageBreakdown; last: TokenUsageBreakdown; modelContextWindow: number | null };
}
export interface ThreadStatusChangedNotification { threadId: string; status: { type: 'notLoaded' | 'idle' | 'systemError' | 'active' } }
export interface ErrorNotification { threadId: string; turnId: string; error: TurnError; willRetry: boolean }

// ---- 服务端发来的请求 ----
export interface DynamicToolCallParams {
  threadId: string; turnId: string; callId: string; namespace: string | null; tool: string; arguments: JsonValue;
}
import type { DynamicToolCallOutputContentItem } from './protocol/v2/DynamicToolCallOutputContentItem.ts';

export interface DynamicToolCallResponse {
  contentItems: Array<DynamicToolCallOutputContentItem>;
  success: boolean;
}
export interface ToolRequestUserInputParams {
  threadId: string; turnId: string; itemId: string; isBlocking: boolean;
  questions: Array<{ id: string; header: string; question: string; isOther: boolean; isSecret: boolean; options: Array<{ label: string; description: string }> | null }>;
}
export interface ToolRequestUserInputResponse { answers: Record<string, { answers: string[] }> }
