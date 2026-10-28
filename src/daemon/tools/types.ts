import type { DynamicToolSpec, JsonValue } from '../../codex/types.ts';
import type { Store } from '../../store/repo.ts';
import type { Memory } from '../memory.ts';
import type { GuardValues } from '../../shared/types.ts';
import type { Workspace } from '../workspace.ts';

// 心智工具的运行环境：每次唤醒一份。身体的各部件通过它暴露给工具处理器。
export interface ToolContext {
  store: Store;
  memory: Memory;
  guard: GuardValues;
  wakeId: string;
  now: () => Date;
  workspace: Workspace;
  terminalAttached: boolean;
  // 下面几项在后面的步骤里接上；没接上时工具会被拒绝并说明
  hands?: HandsPort;
  inbox?: InboxPort;
  wakes?: WakesPort;
  endWake?: (until: string | null, why: string) => void;
  toolCallCount: number;
  asleep: boolean;
}

export interface HandsPort {
  dispatch(intent: { goalId: string | null; repo: string | null; what: string; why: string; isolation: 'worktree' | 'read_only'; network: boolean; budgetTokens: number | null; deadline: string | null; freshThread: boolean; wakeId: string }): Promise<{ ok: true; handId: string } | { ok: false; rejected: string }>;
  steer(handId: string, message: string): Promise<{ ok: true } | { ok: false; rejected: string }>;
  stop(handId: string, why: string): Promise<{ ok: true } | { ok: false; rejected: string }>;
  status(handId?: string): unknown;
  workingCount(): number;
  discard(handId: string, why: string): void;    // 删 worktree 与分支，手标为已处置
}

export type DecideAction = { kind: 'git.branch.delete'; repo?: string | null; branch: string };

// landing：daemon 自己的工具（update_goal 改总目标、升权限、request_guard_change）附的配方 JSON；chief 的 publish 工具不暴露这个字段
export interface InboxPort {
  publish(input: { type: 'decide' | 'finding' | 'candidate' | 'status'; title: string; detail: string | null; whyNow: string; nudge: number; goalId: string | null; handId: string | null; source: string | null; memoryIds: string[]; action?: DecideAction | null; landing?: string | null }): { ok: true; itemId: string } | { ok: false; rejected: string };
  ask(input: { question: string; options: string[]; why: string; nudge: number; goalId: string | null; blocking: boolean }): { ok: true; itemId: string; deliveredTo: 'terminal' | 'inbox' } | { ok: false; rejected: string };
  hold(itemId: string, until: string, why: string): { ok: true } | { ok: false; rejected: string };
  drop(itemId: string, why: string): { ok: true } | { ok: false; rejected: string };
}

export interface WakesPort {
  schedule(input: { when: unknown; why: string; goalId: string | null; expiresAt: string | null; maxFires: number | null; cooldownMs: number | null }): { ok: true; triggerId: string } | { ok: false; rejected: string };
  cancel(triggerId: string, why: string): { ok: true } | { ok: false; rejected: string };
}

export type ToolResult = { ok: true; [k: string]: unknown } | { ok: false; rejected: string };

export interface ToolDef {
  spec: DynamicToolSpec;
  handle(args: any, ctx: ToolContext): Promise<ToolResult> | ToolResult;
}

// 可选参数接受 null：模型常把"没有"写成 null 而不是省略
export const obj = (props: Record<string, JsonValue>, required: string[] = []): JsonValue => {
  const properties: Record<string, JsonValue> = {};
  for (const [k, v] of Object.entries(props)) {
    const p = v as { type?: JsonValue };
    const e = (v as { enum?: JsonValue[] }).enum;
    properties[k] = !required.includes(k) && typeof p.type === 'string' && p.type !== 'null'
      ? { ...(v as object), type: [p.type, 'null'], ...(e ? { enum: [...e, null] } : {}) } as JsonValue
      : v;
  }
  return { type: 'object', properties, required, additionalProperties: false };
};
export const str = (description: string, extra: Record<string, JsonValue> = {}): JsonValue => ({ type: 'string', description, ...extra });
export const num = (description: string, extra: Record<string, JsonValue> = {}): JsonValue => ({ type: 'number', description, ...extra });
export const bool = (description: string): JsonValue => ({ type: 'boolean', description });
export const arr = (items: JsonValue, description: string): JsonValue => ({ type: 'array', items, description });
export const enumOf = (values: string[], description: string): JsonValue => ({ type: 'string', enum: values, description });
