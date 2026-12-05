import { Ajv } from 'ajv';
import { createHash } from 'node:crypto';
import type { DynamicToolCallParams, DynamicToolCallResponse, DynamicToolSpec } from '../../codex/types.ts';
import type { ToolContext, ToolDef, ToolResult } from './types.ts';
import { recall, remember, verifyMemory, updateMemory, forget } from './memory.ts';
import { proposeGoal, updateGoal } from './goals.ts';
import { scheduleWake, cancelWake, sleep } from './wakes.ts';
import { dispatchHand, steerHand, stopHand, discardHand, handStatus } from './hands.ts';
import { publish, askUser, holdItem, dropItem, nudgeItem } from './inbox.ts';
import { requestGuardChange } from './guard.ts';
import { introspect } from './introspect.ts';
import { screenshot } from './screenshot.ts';
import { webSearch, webFetch } from './web.ts';
import { look } from './look.ts';
import { observe } from './observe.ts';
import { signals, triggers } from './signals.ts';
import { readDoc } from './docs.ts';
import { proposeWorkspaceDir } from './workspace.ts';
import { pluginQuery } from './plugins.ts';
import { requestHandGrant } from './grant.ts';

// 心智的工具（architecture-v3 §5.3）。每个要么读，要么请求身体做一件可审计的事。
export const CHIEF_TOOLS: ToolDef[] = [
  recall, remember, verifyMemory, updateMemory, forget,
  proposeGoal, updateGoal,
  scheduleWake, cancelWake, sleep,
  dispatchHand, steerHand, stopHand, discardHand, handStatus,
  publish, askUser, holdItem, dropItem, nudgeItem,
  requestGuardChange,
  introspect,
  screenshot, look, observe,
  webSearch, webFetch,
  signals, triggers,
  readDoc, proposeWorkspaceDir,
  pluginQuery,
  requestHandGrant,
];

export const CHIEF_TOOL_SPECS: DynamicToolSpec[] = CHIEF_TOOLS.map((t) => t.spec);

// 工具随线程持久化：清单变了心智要换线程，回放也不能从旧线程分叉
export const chiefToolsHash = (): string => createHash('sha256').update(JSON.stringify(CHIEF_TOOL_SPECS)).digest('hex').slice(0, 16);

const ajv = new Ajv({ allErrors: true, strict: false, coerceTypes: false });
const validators = new Map(CHIEF_TOOLS.map((t) => [t.spec.name, ajv.compile(t.spec.inputSchema as object)]));
const byName = new Map(CHIEF_TOOLS.map((t) => [t.spec.name, t]));

// 联网另有每天的次数上限（[web] max_calls_per_day），不占一次唤醒的工具调用上限：查一个问题读二三十页是常事，不该把它截在半路
export const countsTowardCap = (tool: string): boolean => tool !== 'web_search' && tool !== 'web_fetch';

// 模型偶尔把 when 里的字段直接放在最外层（{"at": ...} 而不是 {"when": {"at": ...}}）：
// 兼容这种写法，别让一次参数形状错误丢掉一次约醒
export function normalizeToolArgs(tool: string, args: Record<string, unknown>): Record<string, unknown> {
  if (tool !== 'schedule_wake' || args.when !== undefined) return args;
  const keys = ['at', 'every', 'cron', 'signal', 'state', 'script'] as const;
  const when: Record<string, unknown> = {};
  for (const k of keys) if (args[k] !== undefined) when[k] = args[k];
  if (!Object.keys(when).length) return args;
  const out = { ...args };
  for (const k of keys) delete out[k];
  out.when = when;
  return out;
}

// 门禁：工具存在、sleep 之后不再执行、一次唤醒的调用上限。回放的 dry-run 也走这一套
export function gateToolCall(tool: string, ctx: { asleep: boolean; toolCallCount: number; guard: Pick<ToolContext['guard'], 'maxToolCallsPerWake'> }): string | null {
  if (!byName.has(tool)) return `没有叫 ${tool} 的工具`;
  if (ctx.asleep && tool !== 'sleep') return '你已经调过 sleep，这次唤醒结束了；不再执行工具';
  if (ctx.toolCallCount >= ctx.guard.maxToolCallsPerWake && tool !== 'sleep' && countsTowardCap(tool)) return `这次唤醒的工具调用已到上限 ${ctx.guard.maxToolCallsPerWake}（守卫 maxToolCallsPerWake）。请调 sleep 收尾，说明你本来还想做什么`;
  return null;
}

export function validateToolArgs(tool: string, args: Record<string, unknown>): string | null {
  const validate = validators.get(tool);
  if (!validate) return `没有叫 ${tool} 的工具`;
  return validate(args) ? null : `参数不合规：${ajv.errorsText(validate.errors, { separator: '；' })}`;
}

// 一次工具调用：门禁、按 inputSchema 校验、执行、审计、回给模型。
// 被拒绝也回 success:true 加 {ok:false, rejected}：模型要读到原因再调整；success:false 留给 daemon 自己出错。
// 工具返回的 path 字段如果是图片，作为 vision content item 返回。
export async function dispatchToolCall(params: DynamicToolCallParams, ctx: ToolContext): Promise<DynamicToolCallResponse> {
  const t0 = Date.now();
  const args = normalizeToolArgs(params.tool, (params.arguments ?? {}) as Record<string, unknown>);
  let result: ToolResult;
  let outcome: 'accepted' | 'rejected' | 'failed' = 'accepted';
  let success = true;

  const gated = gateToolCall(params.tool, ctx) ?? validateToolArgs(params.tool, args);
  if (gated) {
    result = { ok: false, rejected: gated };
  } else {
    try {
      result = await byName.get(params.tool)!.handle(args, ctx);
    } catch (e) {
      result = { ok: false, rejected: `daemon 执行出错：${e instanceof Error ? e.message : String(e)}` };
      outcome = 'failed';
      success = false;
    }
  }
  if (result.ok === false && outcome !== 'failed') outcome = 'rejected';
  if (countsTowardCap(params.tool)) ctx.toolCallCount++;
  ctx.store.insertToolCall({
    id: `tc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    wakeId: ctx.wakeId, ts: ctx.now().toISOString(), tool: params.tool, args, outcome,
    result: trimForAudit(result), whyRejected: result.ok ? null : result.rejected, durationMs: Date.now() - t0,
  });

  return { contentItems: outputContentItems(result, ctx.vision === true), success };
}

// 工具结果怎么回到模型：文字总带上；图片只在模型收图时作为 vision 内容发。
// 文本模型（deepseek 这类）收到 inputImage 会被上游 400，整条线程坏掉——默认不发，[models.chief] vision = true 才发
export function outputContentItems(result: ToolResult, vision: boolean): Array<{ type: 'inputText'; text: string } | { type: 'inputImage'; imageUrl: string }> {
  const contentItems: Array<{ type: 'inputText'; text: string } | { type: 'inputImage'; imageUrl: string }> = [];
  if (vision && result.ok && typeof result.path === 'string' && /\.(png|jpe?g|gif|webp)$/i.test(result.path)) {
    contentItems.push({ type: 'inputImage', imageUrl: `file://${result.path}` });
  }
  contentItems.push({ type: 'inputText', text: JSON.stringify(result) });
  return contentItems;
}

function trimForAudit(r: ToolResult): unknown {
  const s = JSON.stringify(r);
  return s.length > 4000 ? { truncated: s.slice(0, 4000) } : r;
}

export function describeToolCalls(calls: Array<{ tool: string; outcome: string; whyRejected: string | null }>): string {
  const counts = new Map<string, number>();
  for (const c of calls) counts.set(c.tool, (counts.get(c.tool) ?? 0) + 1);
  const seq = [...counts.entries()].map(([t, n]) => (n > 1 ? `${t}×${n}` : t)).join('、');
  const rejected = calls.filter((c) => c.outcome !== 'accepted').map((c) => `${c.tool}：${c.whyRejected ?? '失败'}`);
  return `${seq || '（没有调工具）'}${rejected.length ? `\n被拒绝或失败的调用：\n- ${rejected.join('\n- ')}` : ''}`;
}
