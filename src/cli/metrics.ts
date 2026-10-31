import type { Store } from '../store/repo.ts';
import { localTime } from '../shared/time.ts';

// 效率指标（product-design §1.6、architecture §11）：从第一天起算，用户随时能看，心智整理时也读。
// 全是从库里数出来的，不估计。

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
  tokens: { chief: number; hands: number; adversary: number; replay: number };
}

const DECISION_TOOLS = new Set(['publish', 'dispatch_hand', 'propose_goal', 'ask_user', 'remember', 'schedule_wake', 'update_goal', 'forget']);

export function computeMetrics(store: Store, since: string): Metrics {
  const wakes = store.listWakes(100_000).filter((w) => w.ts >= since);
  const items = store.listItems().filter((i) => i.createdAt >= since);
  const reacted = items.filter((i) => i.status === 'reacted' && i.reaction && i.reaction !== 'seen');
  const useful = reacted.filter((i) => ['Y', 'C', 'D'].includes(i.reaction!) || i.reaction!.startsWith('='));
  const reactions: Record<string, number> = {};
  for (const i of reacted) { const k = i.reaction!.startsWith('=') ? '=k' : i.reaction!; reactions[k] = (reactions[k] ?? 0) + 1; }
  let withoutDecision = 0;
  for (const w of wakes) if (!store.listToolCalls(w.id).some((c) => c.outcome === 'accepted' && DECISION_TOOLS.has(c.tool))) withoutDecision++;
  const landed = items.filter((i) => i.type === 'decide' && i.reaction === 'Y' && i.undo).length;
  const undone = items.filter((i) => i.undoneAt).length;
  const findings = reacted.filter((i) => i.type === 'finding');
  const candidates = reacted.filter((i) => i.type === 'candidate');
  const decideReactions = reacted.filter((i) => i.type === 'decide').length;
  const smalls = store.listGoals().filter((g) => g.kind === 'small' && g.createdAt >= since);
  const tiers: Metrics['tiers'] = [];
  const attention = store.listAttention(100_000).filter((a) => a.ts >= since && a.source === 'nudge' && a.nudgeTier);
  for (const tier of [1, 2, 3, 4]) {
    const rows = attention.filter((a) => a.nudgeTier === tier);
    const delays = rows.map((a) => a.reactedAfterMs).filter((d): d is number => d !== null).sort((a, b) => a - b);
    tiers.push({ tier, delivered: rows.length, reacted: delays.length, medianDelayMin: delays.length ? Math.round(delays[Math.floor(delays.length / 2)]! / 60_000) : null });
  }
  const tokens = store.tokensByRefKind(since);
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
    tokens: { chief: tokens.chief, hands: tokens.hand, adversary: tokens.adversary, replay: tokens.replay },
  };
}

export function renderMetrics(m: Metrics): string {
  const fmt = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
  const L = [
    `自 ${localTime(m.since)} 起`,
    `唤醒 ${m.wakes}，其中没做任何决定的 ${m.wakesWithoutDecision}，紧急 ${m.urgentWakes}，没正常 sleep 的 ${m.noSleepWakes}`,
    `每个有用决定背后的唤醒数：${m.wakesPerUsefulDecision ?? '-'}（有用 = 你 Y、C、D 或答了题）`,
    `条目：发出 ${m.items.published}，你反应了 ${m.items.reacted}，撤掉或无视 ${m.items.ignoredOrDropped}；反应分布 ${Object.entries(m.reactions).map(([k, v]) => `${k}${v}`).join(' ') || '-'}`,
    `点头次数 / 完成的事：${m.nodsPerCompleted ?? '-'}（落地 ${m.landed}，撤销 ${m.undone}）`,
    `发现里已知的比例 ${m.aRatio ?? '-'}；候选目标确认率 ${m.candidateConfirmRate ?? '-'}；小目标被战绩支持 ${m.smallGoalsSupported.supported} / ${m.smallGoalsSupported.total}`,
    `梯子：${m.tiers.map((t) => `第 ${t.tier} 档投 ${t.delivered} 次、反应 ${t.reacted}${t.medianDelayMin !== null ? `、中位 ${t.medianDelayMin} 分钟` : ''}`).join('；')}`,
    `感知（阶段 III 判据）：专注时第 2 档以上投递 ${m.focusedLoudDeliveries} 次（应为 0）；旁路发现 ${m.sidecar.findings} 条、反应 ${m.sidecar.reacted}、其中 B ${m.sidecar.b}${m.sidecar.reacted ? `（${Math.round((m.sidecar.b / m.sidecar.reacted) * 100)}%）` : ''}`,
    `token：心智 ${fmt(m.tokens.chief)}，手 ${fmt(m.tokens.hands)}${m.tokens.adversary ? `，对手 ${fmt(m.tokens.adversary)}` : ''}${m.tokens.replay ? `，回放 ${fmt(m.tokens.replay)}（不占预算）` : ''}`,
  ];
  return L.join('\n');
}
