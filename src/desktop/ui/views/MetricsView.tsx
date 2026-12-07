import { useState } from 'react';
import { useQuery } from '../hooks.ts';
import { Button, Empty, Loading, Page, Section, Segmented, Stat } from '../components.tsx';
import { clock, num, percent, reactionLabel, tokens } from '../format.ts';
import { useLang, useT } from '../i18n/index.ts';

export function MetricsView() {
  const lang = useLang();
  const t = useT();
  const tm = t.metrics;
  const [range, setRange] = useState('7');
  const q = useQuery('metrics', { days: range === 'all' ? null : Number(range) }, ['wake', 'inbox']);
  const m = q.data;
  const reactions = Object.entries(m?.reactions ?? {}).sort((a, b) => b[1] - a[1]);
  const maxReaction = Math.max(1, ...reactions.map(([, n]) => n));
  const totalTokens = m ? m.tokens.chief + m.tokens.hands + m.tokens.adversary + m.tokens.replay : 0;
  const ranges = [
    { value: '1', label: tm.ranges.day },
    { value: '7', label: tm.ranges.week },
    { value: '30', label: tm.ranges.month },
    { value: 'all', label: tm.ranges.all },
  ];

  return (
    <Page title={tm.title} hint={m ? tm.since(clock(m.since, lang)) : undefined} actions={<Segmented value={range} onChange={setRange} options={ranges} />}>
      {q.loading && !m ? <Loading /> : !m ? <Empty title={tm.loadError} action={<Button onClick={q.reload}>{t.common.retry}</Button>}>{q.error}</Empty> : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label={tm.statWakesPerUseful} title={tm.statWakesPerUsefulTitle} value={num(m.wakesPerUsefulDecision)} sub={tm.statWakesPerUsefulSub} />
            <Stat label={tm.statWakes} value={m.wakes} sub={tm.statWakesSub(m.wakesWithoutDecision, m.urgentWakes)} />
            <Stat label={tm.statLanded} value={m.landed} sub={m.undone ? tm.statLandedUndone(m.undone) : tm.statLandedNoUndo} tone={m.undone ? 'warn' : undefined} />
            <Stat label={tm.statNods} value={num(m.nodsPerCompleted)} sub={tm.statNodsSub} />
          </div>

          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <Section title={tm.inboxTitle} hint={tm.inboxHint(m.items.published, m.items.reacted, m.items.ignoredOrDropped)}>
              {!reactions.length && <div className="py-1 text-sm text-mute">{tm.noReactions}</div>}
              {reactions.map(([k, n]) => <Bar key={k} label={k === '=k' ? tm.answeredQuestion : reactionLabel(k, lang)} ratio={n / maxReaction} value={String(n)} />)}
            </Section>

            <Section title={tm.tokensTitle} hint={tm.tokensHint(tokens(totalTokens))}>
              {([[tm.tokChief, m.tokens.chief], [tm.tokHands, m.tokens.hands], [tm.tokAdversary, m.tokens.adversary], [tm.tokReplay, m.tokens.replay]] as const).map(([label, n]) => (
                <Bar key={label} label={label} ratio={totalTokens ? n / totalTokens : 0} value={tokens(n)} />
              ))}
            </Section>
          </div>

          <Section title={tm.deliveryTitle} hint={tm.deliveryHint} flush>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[34rem] text-sm">
                <thead>
                  <tr className="border-b border-line bg-paper/45 text-left text-xs text-mute">
                    <th className="px-5 py-2.5 font-normal">{tm.colTier}</th>
                    <th className="px-4 py-2.5 text-right font-normal">{tm.colDelivered}</th>
                    <th className="px-4 py-2.5 text-right font-normal">{tm.colReacted}</th>
                    <th className="px-4 py-2.5 text-right font-normal">{tm.colRate}</th>
                    <th className="px-5 py-2.5 text-right font-normal">{tm.colMedianDelay}</th>
                  </tr>
                </thead>
                <tbody>
                  {m.tiers.map((tr) => (
                    <tr key={tr.tier} className="border-b border-line transition-colors last:border-b-0 hover:bg-hover/60">
                      <td className="px-5 py-2.5 text-ink-soft">{tm.tiers[tr.tier] ?? tm.tierFallback(tr.tier)}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums text-ink">{tr.delivered}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums text-ink">{tr.reacted}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums text-ink">{tr.delivered ? percent(tr.reacted / tr.delivered) : '—'}</td>
                      <td className="px-5 py-2.5 text-right tabular-nums text-ink">{tr.medianDelayMin === null ? '—' : tm.minUnit(tr.medianDelayMin)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Section>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <Stat label={tm.statKnownRatio} value={percent(m.aRatio)} sub={tm.statKnownRatioSub} />
            <Stat label={tm.statCandidateRate} value={percent(m.candidateConfirmRate)} sub={tm.statCandidateRateSub(m.smallGoalsSupported.supported, m.smallGoalsSupported.total)} />
            <Stat label={tm.statStreak} value={tm.statStreakVal(m.consolidation.streakDays)} sub={m.consolidation.lastOkAt ? tm.statStreakSub(clock(m.consolidation.lastOkAt, lang), m.consolidation.failed) : tm.statStreakNone} />
            <Stat label={tm.statFocusedLoud} value={m.focusedLoudDeliveries} sub={tm.statFocusedLoudSub} tone={m.focusedLoudDeliveries ? 'bad' : undefined} />
            <Stat label={tm.statSidecarBad} value={m.sidecar.reacted ? percent(m.sidecar.b / m.sidecar.reacted) : '—'} sub={tm.statSidecarSub(m.sidecar.findings)} />
            <Stat label={tm.statNoSleep} value={m.noSleepWakes} sub={tm.statNoSleepSub} tone={m.noSleepWakes ? 'warn' : undefined} />
          </div>
        </>
      )}
    </Page>
  );
}

function Bar({ label, ratio, value }: { label: string; ratio: number; value: string }) {
  return (
    <div className="flex items-center gap-3 py-1.5">
      <div className="w-28 shrink-0 truncate text-sm text-ink-soft">{label}</div>
      <div className="h-2 flex-1 overflow-hidden rounded-full bg-fill"><div className="h-full rounded-full bg-ink-soft/80 transition-[width] duration-500 ease-swift" style={{ width: `${ratio * 100}%` }} /></div>
      <div className="w-12 shrink-0 text-right text-sm tabular-nums text-ink">{value}</div>
    </div>
  );
}
