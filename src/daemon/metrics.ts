import type { Store } from '../store/repo.ts';

// 效率指标（product-design §1.6、architecture §11）：从第一天起算，用户随时能看，心智整理时也读（自省的账）。
// 全是从库里数出来的，不估计。until 给自省比上周用。

export interface Metrics {
  since: string;
  wakes: number;
  wakesWithoutDecision: number;
  wakesPerUsefulDecision: number | null;
  urgentWakes: number;
  noSleepWakes: number;
  items: { published: number; reacted: number; ignoredOrDropped: number };
  reactions: Record<string, number>;
  nodsPerCompleted: number | null;        // 点头次数 / 完成的事数（Y 且落地）
  landed: number;
  undone: number;
  aRatio: number | null;                  // 发现里被标"已知"的比例
  candidateConfirmRate: number | null;
  smallGoalsSupported: { supported: number; total: number };
  tiers: Array<{ tier: number; delivered: number; reacted: number; medianDelayMin: number | null }>;
  focusedLoudDeliveries: number;                    // 阶段 III 判据：专注时第 2 档以上的投递，应为 0
  sidecar: { findings: number; reacted: number; b: number };   // 阶段 III 判据：旁路发现被标 B 的比例
  consolidation: { streakDays: number; lastOkAt: string | null; failed: number };   // 阶段 III 第二批判据：整理连续 7 天成功
  tokens: { chief: number; hands: number; adversary: number; replay: number };
}

export const DECISION_TOOLS = new Set(['publish', 'dispatch_hand', 'propose_goal', 'ask_user', 'remember', 'schedule_wake', 'update_goal', 'forget', 'nudge_item']);

export function computeMetrics(store: Store, since: string, until = '9999'): Metrics {
  const wakes = store.listWakes(100_000).filter((w) => w.ts >= since && w.ts <= until);
  const items = store.listItems().filter((i) => i.createdAt >= since && i.createdAt <= until);
  const reacted = items.filter((i) => i.status === 'reacted' && i.reaction && i.reaction !== 'seen');
  const useful = reacted.filter((i) => ['Y', 'C', 'D'].includes(i.reaction!) || i.reaction!.startsWith('='));
  const reactions: Record<string, number> = {};
  for (const i of reacted) { const k = i.reaction!.startsWith('=') ? '=k' : i.reaction!; reactions[k] = (reactions[k] ?? 0) + 1; }
  let withoutDecision = 0;
  for (const w of wakes) if (!madeDecision(store, w.id)) withoutDecision++;
  const landed = items.filter((i) => i.type === 'decide' && i.reaction === 'Y' && i.undo).length;
  const undone = items.filter((i) => i.undoneAt).length;
  const findings = reacted.filter((i) => i.type === 'finding');
  const candidates = reacted.filter((i) => i.type === 'candidate');
  const decideReactions = reacted.filter((i) => i.type === 'decide').length;
  const smalls = store.listGoals().filter((g) => g.kind === 'small' && g.createdAt >= since && g.createdAt <= until);
  const tiers: Metrics['tiers'] = [];
  const attention = store.listAttention(100_000).filter((a) => a.ts >= since && a.ts <= until && a.source === 'nudge' && a.nudgeTier);
  for (const tier of [1, 2, 3, 4]) {
    const rows = attention.filter((a) => a.nudgeTier === tier);
    const delays = rows.map((a) => a.reactedAfterMs).filter((d): d is number => d !== null).sort((a, b) => a - b);
    tiers.push({ tier, delivered: rows.length, reacted: delays.length, medianDelayMin: delays.length ? Math.round(delays[Math.floor(delays.length / 2)]! / 60_000) : null });
  }
  const tokens = store.tokensByRefKind(since, until);
  const consolidation = consolidationStreak(store.listWakes(100_000), wakes, until);
  const focusedLoud = attention.filter((a) => a.state === 'focused' && (a.nudgeTier ?? 0) >= 2).length;
  const sidecarItems = items.filter((i) => i.type === 'finding' && i.badges.includes('旁路'));
  const sidecarReacted = sidecarItems.filter((i) => i.status === 'reacted' && i.reaction && i.reaction !== 'seen');
  return {
    since,
    wakes: wakes.length,
    wakesWithoutDecision: withoutDecision,
    wakesPerUsefulDecision: useful.length ? Math.round((wakes.length / useful.length) * 10) / 10 : null,
    urgentWakes: wakes.filter((w) => w.urgent).length,
    noSleepWakes: wakes.filter((w) => w.endedWith === 'no_sleep' || w.endedWith === 'error').length,
    items: { published: items.filter((i) => i.type !== 'status').length, reacted: reacted.length, ignoredOrDropped: items.filter((i) => i.status === 'dropped' && i.type !== 'status').length },
    reactions,
    nodsPerCompleted: landed ? Math.round((decideReactions / landed) * 100) / 100 : null,
    landed, undone,
    aRatio: findings.length ? Math.round((findings.filter((i) => i.reaction === 'A').length / findings.length) * 100) / 100 : null,
    candidateConfirmRate: candidates.length ? Math.round((candidates.filter((i) => i.reaction === 'Y').length / candidates.length) * 100) / 100 : null,
    smallGoalsSupported: { supported: smalls.filter((g) => g.record.Y > 0).length, total: smalls.length },
    tiers,
    focusedLoudDeliveries: focusedLoud,
    sidecar: { findings: sidecarItems.length, reacted: sidecarReacted.length, b: sidecarReacted.filter((i) => i.reaction === 'B').length },
    consolidation,
    tokens: { chief: tokens.chief, hands: tokens.hand, adversary: tokens.adversary, replay: tokens.replay },
  };
}


export const madeDecision = (store: Store, wakeId: string): boolean => store.listToolCalls(wakeId).some((c) => c.outcome === 'accepted' && DECISION_TOOLS.has(c.tool));

// 整理连续成功的天数：按本地日期，从最近一次成功往回数，中间断一天就停。失败次数只数窗口内的
function consolidationStreak(all: Array<{ ts: string; flags: { consolidation?: boolean }; endedWith: string | null }>, inWindow: Array<{ flags: { consolidation?: boolean }; endedWith: string | null }>, until: string): Metrics['consolidation'] {
  const ok = all.filter((w) => w.flags.consolidation && w.endedWith === 'sleep' && w.ts <= until).map((w) => w.ts).sort();
  const day = (ts: string) => { const d = new Date(ts); return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000; };
  const days = [...new Set(ok.map(day))].sort((a, b) => b - a);
  let streak = 0;
  for (let i = 0; i < days.length; i++) { if (i === 0 || days[i - 1]! - days[i]! === 1) streak++; else break; }
  return { streakDays: streak, lastOkAt: ok.at(-1) ?? null, failed: inWindow.filter((w) => w.flags.consolidation && w.endedWith === 'error').length };
}
