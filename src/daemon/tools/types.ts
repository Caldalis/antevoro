import type { DynamicToolSpec, JsonValue } from '../../codex/types.ts';
import type { Store } from '../../store/repo.ts';
import type { Memory } from '../memory.ts';
import type { GuardValues, HandGrant, HandIsolation } from '../../shared/types.ts';
import type { Workspace } from '../workspace.ts';
import type { WebPort } from '../web/index.ts';
import type { LookPort } from '../look.ts';
import type { ObservePort } from '../observe.ts';

// 工具的上下文：每次唤醒一份。home 给自省看通道状态用（banner/spool 在数据目录里）
export interface ToolContext {
  store: Store;
  memory: Memory;
  guard: GuardValues;
  wakeId: string;
  turnId?: string | null;           // 当前工具调用所在的 turn，由 daemon 填
  turnOrigin?: 'user' | 'self' | null;   // 这个 turn 是谁驱动的，由 daemon 判；工具自己声明不了
  now: () => Date;
  workspace: Workspace;
  terminalAttached: boolean;
  vision?: boolean;                 // 当前模型收不收图片（[models.chief] vision，默认 false）：拒收的模型绝不能收到 inputImage
  home?: string;
  // 下面几项在后面的步骤里接上；没接上时工具会被拒绝并说明
  hands?: HandsPort;
  inbox?: InboxPort;
  wakes?: WakesPort;
  web?: WebPort;
  look?: LookPort;
  observe?: ObservePort;
  docs?: DocsPort;
  plugins?: PluginsPort;
  endWake?: (until: string | null, why: string) => void;
  toolCallCount: number;
  asleep: boolean;
}

// 读文档的口子：daemon 接上 readers，心智经 read_doc 用
export interface DocsPort { read(a: { path?: string | null; max_chars?: number | null; offset?: number | null }): Promise<ToolResult> }

// 感知插件的口子：daemon 接上插件宿主，心智经 plugin_query 用
export interface PluginsPort {
  catalog(): Array<{ name: string; label: string; about: string; queries: Array<{ op: string; about: string }> }>;
  query(name: string, op: string, params: Record<string, unknown>): Promise<ToolResult>;
  // 插件能做的动作与它们的效果（draft、send、other）和可否撤回；publish 校验时用
  actions(): Array<{ name: string; label: string; actions: Array<{ op: string; about: string; effect: 'draft' | 'send' | 'other'; reversible: boolean }> }>;
}

export interface HandsPort {
  dispatch(intent: { goalId: string | null; repo: string | null; dir: string | null; what: string; why: string; isolation: HandIsolation; network: boolean; budgetTokens: number | null; deadline: string | null; freshThread: boolean; wakeId: string; verifyCmd?: string | null; access?: 'default' | 'open' | null; grants?: HandGrant[] | null; origin?: 'user' | 'self' | null }): Promise<{ ok: true; handId: string } | { ok: false; rejected: string }>;
  steer(handId: string, message: string): Promise<{ ok: true } | { ok: false; rejected: string }>;
  stop(handId: string, why: string): Promise<{ ok: true } | { ok: false; rejected: string }>;
  status(handId?: string): unknown;
  workingCount(): number;
  discard(handId: string, why: string): void;    // 删 worktree 与分支，手标为已处置
}

// 心智能请求 daemon 做的动作（architecture-v3 §7.3）：删分支、推送、命令、请求、插件动作。档位与能力由 daemon 定，心智只能把档位往上调
export interface DecideAction {
  kind: 'git.branch.delete' | 'git.push' | 'shell' | 'http' | 'lark.send' | 'agent' | 'plugin.action';
  app?: string | null; task?: string | null; expect_role?: string | null; max_steps?: number | null;
  repo?: string | null; branch?: string | null; remote?: string | null;
  chat_id?: string | null; user_id?: string | null; chat?: string | null; text?: string | null;
  plugin?: string | null; op?: string | null; params?: Record<string, unknown> | null;
  cwd?: string | null; cmd?: string | null; undo_cmd?: string | null; network?: boolean | null; expect?: string | null;
  method?: string | null; url?: string | null; body?: string | null; expect_status?: number | null;
}

// landing：daemon 自己的工具（update_goal 改总目标、升权限、request_guard_change）附的配方 JSON；chief 的 publish 工具不暴露这个字段
export interface InboxPort {
  publish(input: { type: 'decide' | 'finding' | 'candidate' | 'status'; title: string; detail: string | null; whyNow: string; nudge: number; goalId: string | null; handId: string | null; source: string | null; memoryIds: string[]; action?: DecideAction | null; landing?: string | null; replaces?: string | null; seeBy?: string | null; files?: string[] | null }): Promise<{ ok: true; itemId: string; [k: string]: unknown } | { ok: false; rejected: string; [k: string]: unknown }>;
  ask(input: { question: string; options: string[]; why: string; nudge: number; goalId: string | null; blocking: boolean; seeBy?: string | null }): { ok: true; itemId: string; deliveredTo: 'terminal' | 'inbox'; [k: string]: unknown } | { ok: false; rejected: string };
  hold(itemId: string, until: string, why: string): { ok: true; [k: string]: unknown } | { ok: false; rejected: string };
  nudge(itemId: string, nudge: number, seeBy: string | null | undefined, why: string): { ok: true; [k: string]: unknown } | { ok: false; rejected: string };
  drop(itemId: string, why: string): { ok: true } | { ok: false; rejected: string };
}

export interface WakesPort {
  schedule(input: { when: unknown; why: string; goalId: string | null; expiresAt: string | null; maxFires: number | null; cooldownMs: number | null; onWake?: string[] | null }): { ok: true; triggerId: string; warning?: string } | { ok: false; rejected: string };
  cancel(triggerId: string, why: string): { ok: true } | { ok: false; rejected: string };
}

export type ToolResult = { ok: true; [k: string]: unknown } | { ok: false; rejected: string };

export interface ToolDef {
  spec: DynamicToolSpec;
  handle(args: any, ctx: ToolContext): Promise<ToolResult> | ToolResult;
}

// 可选参数接受 null：模型常把"没有"写成 null 而不是省略。
// additionalProperties: true——模型多带一个字段不该被拒（17 天里 5 次拒绝有 2 次是这个），多余的字段 tool 自己不认识会忽略
export const obj = (props: Record<string, JsonValue>, required: string[] = []): JsonValue => {
  const properties: Record<string, JsonValue> = {};
  for (const [k, v] of Object.entries(props)) {
    const p = v as { type?: JsonValue };
    const e = (v as { enum?: JsonValue[] }).enum;
    properties[k] = !required.includes(k) && typeof p.type === 'string' && p.type !== 'null'
      ? { ...(v as object), type: [p.type, 'null'], ...(e ? { enum: [...e, null] } : {}) } as JsonValue
      : v;
  }
  return { type: 'object', properties, required, additionalProperties: true };
};
export const str = (description: string, extra: Record<string, JsonValue> = {}): JsonValue => ({ type: 'string', description, ...extra });
export const num = (description: string, extra: Record<string, JsonValue> = {}): JsonValue => ({ type: 'number', description, ...extra });
export const bool = (description: string): JsonValue => ({ type: 'boolean', description });
export const arr = (items: JsonValue, description: string): JsonValue => ({ type: 'array', items, description });
export const enumOf = (values: string[], description: string): JsonValue => ({ type: 'string', enum: values, description });
