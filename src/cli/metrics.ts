import { localTime } from '../shared/time.ts';
import { computeMetrics, type Metrics } from '../daemon/metrics.ts';
export { computeMetrics, type Metrics };

// 渲染给 `antevoro metrics`；计算在 daemon/metrics.ts（心智的自省也用）。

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
    `每日整理：${m.consolidation.streakDays ? `连续 ${m.consolidation.streakDays} 天成功` : '还没有连续成功的记录'}${m.consolidation.lastOkAt ? `，上次成功 ${localTime(m.consolidation.lastOkAt)}` : ''}${m.consolidation.failed ? `，失败 ${m.consolidation.failed} 次` : ''}（阶段 III 第二批判据：连续 7 天）`,
    `token：心智 ${fmt(m.tokens.chief)}，手 ${fmt(m.tokens.hands)}${m.tokens.adversary ? `，对手 ${fmt(m.tokens.adversary)}` : ''}${m.tokens.replay ? `，回放 ${fmt(m.tokens.replay)}（不占预算）` : ''}`,
  ];
  return L.join('\n');
}
