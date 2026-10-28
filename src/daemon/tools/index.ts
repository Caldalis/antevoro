import { Ajv } from 'ajv';
import type { DynamicToolCallParams, DynamicToolCallResponse, DynamicToolSpec } from '../../codex/types.ts';
import type { ToolContext, ToolDef, ToolResult } from './types.ts';
import { recall, remember, forget } from './memory.ts';
import { proposeGoal, updateGoal } from './goals.ts';
import { scheduleWake, cancelWake, sleep } from './wakes.ts';
import { dispatchHand, steerHand, stopHand, discardHand, handStatus } from './hands.ts';
import { publish, askUser, holdItem, dropItem } from './inbox.ts';
import { requestGuardChange } from './guard.ts';

// 心智的十八个工具（architecture-v3 §5.3）。每个要么读，要么请求身体做一件可审计的事。
export const CHIEF_TOOLS: ToolDef[] = [
  recall, remember, forget,
  proposeGoal, updateGoal,
  scheduleWake, cancelWake, sleep,
  dispatchHand, steerHand, stopHand, discardHand, handStatus,
  publish, askUser, holdItem, dropItem,
  requestGuardChange,
];

export const CHIEF_TOOL_SPECS: DynamicToolSpec[] = CHIEF_TOOLS.map((t) => t.spec);

const ajv = new Ajv({ allErrors: true, strict: false, coerceTypes: false });
const validators = new Map(CHIEF_TOOLS.map((t) => [t.spec.name, ajv.compile(t.spec.inputSchema as object)]));
const byName = new Map(CHIEF_TOOLS.map((t) => [t.spec.name, t]));

// 一次工具调用：找处理器、按 inputSchema 校验、执行、审计、回给模型。
// 被拒绝也回 success:true 加 {ok:false, rejected}：模型要读到原因再调整；success:false 留给 daemon 自己出错。
export async function dispatchToolCall(params: DynamicToolCallParams, ctx: ToolContext): Promise<DynamicToolCallResponse> {
  const t0 = Date.now();
  const tool = byName.get(params.tool);
  const args = (params.arguments ?? {}) as Record<string, unknown>;
  let result: ToolResult;
  let outcome: 'accepted' | 'rejected' | 'failed' = 'accepted';
  let success = true;

  if (!tool) {
    result = { ok: false, rejected: `没有叫 ${params.tool} 的工具` };
  } else if (ctx.asleep && params.tool !== 'sleep') {
    result = { ok: false, rejected: '你已经调过 sleep，这次唤醒结束了；不再执行工具' };
  } else if (ctx.toolCallCount >= ctx.guard.maxToolCallsPerWake && params.tool !== 'sleep') {
    result = { ok: false, rejected: `这次唤醒的工具调用已到上限 ${ctx.guard.maxToolCallsPerWake}（守卫 maxToolCallsPerWake）。请调 sleep 收尾，说明你本来还想做什么` };
  } else {
    const validate = validators.get(params.tool)!;
    if (!validate(args)) {
      result = { ok: false, rejected: `参数不合规：${ajv.errorsText(validate.errors, { separator: '；' })}` };
    } else {
      try {
        result = await tool.handle(args, ctx);
      } catch (e) {
        result = { ok: false, rejected: `daemon 执行出错：${e instanceof Error ? e.message : String(e)}` };
        outcome = 'failed';
        success = false;
      }
    }
  }
  if (result.ok === false && outcome !== 'failed') outcome = 'rejected';
  ctx.toolCallCount++;
  ctx.store.insertToolCall({
    id: `tc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    wakeId: ctx.wakeId, ts: ctx.now().toISOString(), tool: params.tool, args, outcome,
    result: trimForAudit(result), whyRejected: result.ok ? null : result.rejected, durationMs: Date.now() - t0,
  });
  return { contentItems: [{ type: 'inputText', text: JSON.stringify(result) }], success };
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
