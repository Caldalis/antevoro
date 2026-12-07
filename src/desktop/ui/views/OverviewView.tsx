import { Badge, Button, Meter, PageHeader, Section, Stat, TextButton } from '../components.tsx';
import { Composer, TellEcho } from '../Composer.tsx';
import { TYPE_ORDER, ago, attentionLabel, clock, endedLabel, handStateLabel, num, span, tokens, typeLabel, until } from '../format.ts';
import { useLang, useT } from '../i18n/index.ts';
import type { TellState } from '../tell.ts';
import type { Overview } from '../../api.ts';

export function OverviewView({ o, go, tell, draft, setDraft, onSay }: { o: Overview; go: (to: string) => void; tell: TellState; draft: string; setDraft: (v: string) => void; onSay: (text: string) => void }) {
  const lang = useLang();
  const t = useT();
  const ov = t.overview;
  const listJoin = lang === 'zh' ? '、' : ', ';
  const byType = TYPE_ORDER.filter((tp) => o.inbox.byType[tp]).map((tp) => `${typeLabel(tp, lang)} ${o.inbox.byType[tp]}`).join(listJoin);
  const attention = `${attentionLabel(o.attention.state, lang)}${o.attention.idleMinutes !== null && o.attention.state !== 'focused' ? ov.idleMin(o.attention.idleMinutes) : ''}`;
  const headline = o.halt ? ov.headlineHalted : !o.daemon.up ? ov.headlineDown : o.inbox.open ? ov.headlineOpen(o.inbox.open) : ov.headlineClear;
  const next = o.halt || !o.daemon.up ? '' : o.chief.awake ? ov.nextThinking : o.nextWake ? ov.nextAt(clock(o.nextWake.at, lang), until(o.nextWake.at, lang)) : ov.nextCruise;
  const oldestSpan = o.inbox.oldestPublishedAt ? span(Date.now() - new Date(o.inbox.oldestPublishedAt).getTime(), lang) : '';

  return (
    <div className="flex h-full flex-col">
      <PageHeader title={ov.title}><div className="min-w-0 flex-1 truncate text-xs text-mute">{ov.youNow(attention)}</div></PageHeader>
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto max-w-4xl animate-rise space-y-7 px-7 pb-12 pt-8">
          <div className="mx-auto max-w-2xl" data-overview-composer>
            <h2 className="text-2xl font-semibold tracking-tight text-ink">{headline}</h2>
            <p className="mt-1.5 text-base text-mute">
              {next}{next && o.inbox.open > 0 ? (lang === 'zh' ? '　' : ' · ') : ''}{o.inbox.open > 0 && <TextButton onClick={() => go('inbox')}>{ov.goInbox}</TextButton>}
            </p>
            <div className="mt-5 space-y-4">
              <TellEcho state={tell} go={go} compact />
              <Composer draft={draft} setDraft={setDraft} onSay={onSay} waiting={tell.waiting} daemonUp={o.daemon.up} />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <button type="button" className="no-drag group h-full rounded-2xl text-left transition-transform duration-150 active:scale-[0.99]" onClick={() => go('inbox')}>
              <Stat interactive label={ov.statPending} value={o.inbox.open} sub={o.inbox.open ? `${byType}${oldestSpan ? ` · ${ov.statPendingOldest(oldestSpan)}` : ''}` : o.inbox.held ? ov.statPendingHeld(o.inbox.held) : ov.statPendingClear} />
            </button>
            <button type="button" className="no-drag group h-full rounded-2xl text-left transition-transform duration-150 active:scale-[0.99]" onClick={() => go('activity/hands')}>
              <Stat interactive label={ov.statRunning} value={o.hands.running.length} sub={o.hands.undisposed ? ov.statUndisposed(o.hands.undisposed) : ov.statRunningHint} />
            </button>
            <Stat label={ov.statTodayTokens} value={tokens(o.budget.dayTokens)} sub={<><span className="mb-1.5 mt-0.5 block"><Meter value={o.budget.dayTokens} max={o.budget.dailyTokens} /></span>{ov.statTokensSub(tokens(o.budget.dailyTokens), tokens(o.budget.monthTokens))}</>} />
            <Stat label={ov.statHourWakes} value={ov.statHourWakesVal(o.budget.wakesThisHour)} sub={<><span className="mb-1.5 mt-0.5 block"><Meter value={o.budget.wakesThisHour} max={o.budget.maxWakesPerHour} /></span>{ov.statHourWakesCap(o.budget.maxWakesPerHour)}</>} />
          </div>

          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <Section title={ov.nowTitle}>
              <Line label={ov.lastWake}>{o.chief.lastWake ? <>{clock(o.chief.lastWake.ts, lang)} · {o.chief.awake ? ov.stillThinking : endedLabel(o.chief.lastWake.endedWith ?? '', lang) || ov.interrupted}{o.chief.lastWake.outcome ? <span className="block text-mute">{o.chief.lastWake.outcome}</span> : null}</> : ov.neverWoke}</Line>
              <Line label={ov.nextWakeLabel}>{o.nextWake ? <>{clock(o.nextWake.at, lang)} ({until(o.nextWake.at, lang)})<span className="block text-mute">{o.nextWake.why}</span></> : ov.nextWakeNone}</Line>
              {o.ceiling && <Line label={ov.ceilingLabel}>{o.ceiling.level}{o.ceiling.until ? ov.ceilingUntil(clock(o.ceiling.until, lang)) : ov.ceilingManual}</Line>}
              {o.pending.length > 0 && <Line label={ov.queuedLabel}>{o.pending.slice(0, 4).map((p) => <span key={p.reason} className="block">{p.reason}<span className="text-mute"> ({p.tries ? ov.queuedRetries(p.tries, clock(p.notBefore, lang)) : p.why || ov.queuedRateLimit})</span></span>)}</Line>}
            </Section>

            <Section title={ov.activeHandsTitle} actions={<Button small variant="ghost" onClick={() => go('activity/hands')}>{t.common.all}</Button>}>
              {!o.hands.running.length && <div className="py-2 text-sm text-mute">{ov.noActiveHands}</div>}
              {o.hands.running.map((h) => (
                <div key={h.id} className="border-b border-line py-2.5 first:pt-0.5 last:border-b-0 last:pb-0.5">
                  <div className="flex items-center gap-2"><Badge tone="info">{handStateLabel(h.state, lang)}</Badge>{h.where && <span className="truncate text-xs text-mute">{h.where}</span>}<span className="ml-auto shrink-0 text-xs text-mute">{ov.startedAgo(ago(h.startedAt, lang))}</span></div>
                  <div className="selectable mt-1 text-sm leading-relaxed text-ink-soft">{h.what}</div>
                </div>
              ))}
            </Section>
          </div>

          <Section title={ov.last7Days} actions={<Button small variant="ghost" onClick={() => go('metrics')}>{ov.viewMetrics}</Button>}>
            <div className="grid grid-cols-2 gap-x-6 gap-y-4 py-1 sm:grid-cols-3 lg:grid-cols-5">
              <Figure label={ov.figWakes} value={o.week.wakes} sub={ov.figWakesNoDec(o.week.wakesWithoutDecision)} />
              <Figure label={ov.figWakesPerUseful} title={ov.figWakesPerUsefulTitle} value={num(o.week.wakesPerUsefulDecision)} sub={ov.figLowerBetter} />
              <Figure label={ov.figPublished} value={o.week.published} sub={ov.figReacted(o.week.reacted)} />
              <Figure label={ov.figLanded} value={o.week.landed} sub={o.week.undone ? ov.figUndone(o.week.undone) : ov.figNoUndo} />
              <Figure label={ov.figTokens} value={tokens(o.week.tokensChief + o.week.tokensHands)} sub={ov.figTokensSub(tokens(o.week.tokensChief), tokens(o.week.tokensHands))} />
            </div>
          </Section>

          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <Section title={ov.goalsTitle} actions={<Button small variant="ghost" onClick={() => go('goals')}>{ov.manage}</Button>}>
              <div className="text-sm leading-relaxed text-ink-soft">{ov.goalsSummary(o.goals.top, o.goals.small, o.goals.trial)}</div>
            </Section>
            <Section title={ov.workspaceTitle} actions={<Button small variant="ghost" onClick={() => go('settings/workspace')}>{ov.configure}</Button>}>
              <div className="selectable text-sm leading-relaxed text-ink-soft">{o.repos.length ? ov.reposSummary(o.repos.length, o.repos.slice(0, 12).join(listJoin), o.repos.length > 12) : ov.noRepos}</div>
            </Section>
          </div>

          <Section title={ov.sensesTitle} actions={<Button small variant="ghost" onClick={() => go('settings/perception')}>{ov.configure}</Button>}>
            <div className="selectable space-y-1 text-sm leading-relaxed text-ink-soft"><div>{o.perception}</div>{o.plugins.map((l, k) => <div key={k}>{l}</div>)}</div>
          </Section>
        </div>
      </div>
    </div>
  );
}

function Line({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-4 border-b border-line py-2.5 first:pt-0.5 last:border-b-0 last:pb-0.5">
      <div className="w-20 shrink-0 text-xs leading-[1.3125rem] text-mute">{label}</div>
      <div className="selectable min-w-0 flex-1 text-sm leading-relaxed text-ink-soft">{children}</div>
    </div>
  );
}

function Figure({ label, value, sub, title }: { label: string; value: React.ReactNode; sub?: string; title?: string }) {
  return (
    <div title={title}>
      <div className="truncate text-xs text-mute">{label}</div>
      <div className="mt-1 text-xl font-semibold tabular-nums tracking-tight text-ink">{value}</div>
      {sub && <div className="mt-0.5 text-xs text-mute">{sub}</div>}
    </div>
  );
}
