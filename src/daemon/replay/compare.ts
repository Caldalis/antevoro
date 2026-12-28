import type { ToolCallRecord } from '../../shared/types.ts';

// 原唤醒与回放的工具调用序列比对：按工具名做最长公共子序列对齐，再比每一步的"要点"（决定的内容，不是全部参数）。
// 结论分三档：序列一致；决定一致（对外的动作集合相同，只有读与记忆不同）；决定不同。查漂移看的是后两档的分界。

// 对外的动作：进收件箱、换档、派手、改目标、约醒、改守卫、加目录、申请放行。remember/forget 是记账，措辞每次都不同，不算决定
export const ACTING_TOOLS: ReadonlySet<string> = new Set(['publish', 'dispatch_hand', 'propose_goal', 'ask_user', 'schedule_wake', 'update_goal', 'request_guard_change', 'steer_hand', 'stop_hand', 'discard_hand', 'hold_item', 'drop_item', 'nudge_item', 'cancel_wake', 'propose_workspace_dir', 'request_hand_grant']);

export interface CallLike { tool: string; args: unknown; outcome: 'accepted' | 'rejected' | 'failed' }
export interface AlignedStep { tool: string; original: CallLike | null; replay: CallLike | null; replayIndex: number | null; same: boolean }
export type Verdict = '一致' | '决定一致' | '决定不同';
export interface Comparison {
  steps: AlignedStep[];
  sameTools: number;          // 对齐上的步数
  onlyOriginal: number;
  onlyReplay: number;
  gistDiffers: number;        // 对齐上但要点不同
  decisions: { original: string[]; replay: string[]; missing: string[]; extra: string[] };   // 对外动作的要点集合之差
  verdict: Verdict;
}

const cut = (s: unknown, n = 60) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

// 每种工具只比"决定了什么"：标题、文本、目标、命令；不比 why 这类措辞
export function gist(c: CallLike): string {
  const a = (c.args ?? {}) as Record<string, any>;
  switch (c.tool) {
    case 'recall': return `recall ${cut(a.query, 40)}${a.layers ? ` [${(a.layers as string[]).join(',')}]` : ''}`;
    case 'remember': return `remember ${a.layer}：${cut(a.text)}`;
    case 'forget': case 'verify_memory': return `${c.tool} ${a.id}`;
    case 'update_memory': return `update_memory ${a.id} volatile=${a.volatile === true}`;
    case 'propose_goal': return `propose_goal ${a.kind}：${cut(a.statement)}`;
    case 'update_goal': return `update_goal ${a.id} ${Object.entries(a.patch ?? {}).map(([k, v]) => `${k}=${cut(JSON.stringify(v), 40)}`).join(' ')}`;
    case 'schedule_wake': return `schedule_wake ${cut(JSON.stringify(a.when), 50)}`;
    case 'cancel_wake': return `cancel_wake ${a.id}`;
    case 'sleep': return `sleep${a.until ? ` until ${cut(a.until, 16)}` : ''}`;
    case 'dispatch_hand': return `dispatch_hand ${a.isolation}${a.repo ? ` ${cut(a.repo, 30)}` : ''}：${cut(a.what)}`;
    case 'steer_hand': return `steer_hand ${a.hand_id}：${cut(a.message, 40)}`;
    case 'stop_hand': case 'discard_hand': case 'hand_status': return `${c.tool} ${a.hand_id ?? '（全部）'}`;
    case 'publish': return `publish ${a.type}${a.action?.kind ? ` ${a.action.kind}` : a.hand_id ? ' hand' : ''}：${cut(a.title)}`;
    case 'ask_user': return `ask_user ${cut(a.question)}`;
    case 'hold_item': case 'drop_item': return `${c.tool} ${a.item_id}`;
    case 'nudge_item': return `nudge_item ${a.item_id} → ${a.nudge}`;
    case 'propose_workspace_dir': return `propose_workspace_dir ${a.dir}`;
    case 'request_hand_grant': return `request_hand_grant ${a.hand_id} ${((a.grants ?? []) as Array<{ mode?: string; path?: string }>).map((g) => (g.path ? `${g.mode} ${g.path}` : g.mode)).sort().join('，')}`;
    case 'request_guard_change': return `request_guard_change ${a.key}=${a.value}`;
    default: return `${c.tool} ${cut(JSON.stringify(a), 60)}`;
  }
}

export function compareCalls(original: CallLike[], replay: CallLike[]): Comparison {
  const n = original.length, m = replay.length;
  const L: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i]![j] = original[i]!.tool === replay[j]!.tool ? L[i + 1]![j + 1]! + 1 : Math.max(L[i + 1]![j]!, L[i]![j + 1]!);
  const steps: AlignedStep[] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && original[i]!.tool === replay[j]!.tool) {
      const o = original[i]!, r = replay[j]!;
      steps.push({ tool: o.tool, original: o, replay: r, replayIndex: j, same: gist(o) === gist(r) && o.outcome === r.outcome });
      i++; j++;
    } else if (j < m && (i >= n || L[i]![j + 1]! >= L[i + 1]![j]!)) { steps.push({ tool: replay[j]!.tool, original: null, replay: replay[j]!, replayIndex: j, same: false }); j++; }
    else { steps.push({ tool: original[i]!.tool, original: original[i]!, replay: null, replayIndex: null, same: false }); i++; }
  }
  const decisionsOf = (calls: CallLike[]) => calls.filter((c) => c.outcome === 'accepted' && ACTING_TOOLS.has(c.tool)).map(gist);
  const dO = decisionsOf(original), dR = decisionsOf(replay);
  const decisions = { original: dO, replay: dR, missing: dO.filter((g) => !dR.includes(g)), extra: dR.filter((g) => !dO.includes(g)) };
  const aligned = steps.filter((s) => s.original && s.replay);
  const onlyOriginal = steps.filter((s) => !s.replay).length, onlyReplay = steps.filter((s) => !s.original).length;
  const gistDiffers = aligned.filter((s) => !s.same).length;
  const verdict: Verdict = !onlyOriginal && !onlyReplay && !gistDiffers ? '一致' : !decisions.missing.length && !decisions.extra.length ? '决定一致' : '决定不同';
  return { steps, sameTools: aligned.length, onlyOriginal, onlyReplay, gistDiffers, decisions, verdict };
}

export const asCallLike = (c: ToolCallRecord): CallLike => ({ tool: c.tool, args: c.args, outcome: c.outcome });
