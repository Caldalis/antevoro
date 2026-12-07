import { useState } from 'react';
import { call } from '../../bridge.ts';
import { Button, FIELD, Loading, Notice, NumberInput, Row, Section, Select, TextInput } from '../../components.tsx';
import { useToast } from '../../overlays.tsx';
import { ceilingHelp, ceilingLabel, clock, cx } from '../../format.ts';
import { useLang, useT } from '../../i18n/index.ts';
import { SaveBar, useConfigDraft, useGuardDraft, RestartHint, type GuardDraft } from './common.tsx';
import type { GuardValues, Level } from '../../../api.ts';
import { trustCopy } from '../../../../shared/trust.ts';

type Attention = 'focused' | 'gap' | 'away';
const ATTENTION_KEYS: Attention[] = ['focused', 'gap', 'away'];
const DURATION_KEYS = ['forever', '1', '7', '30', 'at'] as const;

const TimeInput = ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
  <input type="time" value={value} onChange={(e) => { if (e.target.value) onChange(e.target.value); }} className={cx(FIELD, 'tabular-nums')} />
);

function Triple({ g, field, min, max }: { g: GuardDraft; field: 'maxHandsByAttention' | 'maxNudgeTierByAttention' | 'cruiseEveryMin'; min: number; max: number }) {
  const tg = useT().guard;
  const v = g.get(field) as Record<Attention, number>;
  return (
    <div className="flex flex-wrap gap-4">
      {ATTENTION_KEYS.map((key) => (
        <label key={key} className="flex items-center gap-2 text-sm text-ink-soft">{tg.attention[key]}
          <NumberInput value={v[key]} min={min} max={max} className="w-16" onChange={(n) => g.set(field, { ...v, [key]: Math.round(n) } as GuardValues[typeof field])} />
        </label>
      ))}
    </div>
  );
}

const localInput = (d: Date): string => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

export function CeilingSettings() {
  const lang = useLang();
  const t = useT();
  const tg = t.guard;
  const g = useGuardDraft();
  const toast = useToast();
  const [level, setLevel] = useState<Level>('L1');
  const [duration, setDuration] = useState('7');
  const [at, setAt] = useState(() => localInput(new Date(Date.now() + 7 * 86_400_000)));
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  if (g.loading || !g.values) return <Loading />;
  const current = g.values.authorityCeiling;
  const until = g.values.authorityCeilingUntil;
  const active = !!current && (!until || new Date(until).getTime() > Date.now());
  const durations = DURATION_KEYS.map((value) => ({ value, label: tg.durations[value] }));
  const apply = async (values: Pick<GuardValues, 'authorityCeiling' | 'authorityCeilingUntil'>, why: string) => {
    setBusy(true);
    try {
      const r = await call('guard.set', { values, note: why });
      toast({ tone: r.ok ? 'ok' : r.queued ? 'info' : 'bad', title: r.ok ? (values.authorityCeiling ? tg.ceilingSetToast(values.authorityCeiling) : tg.ceilingClearedToast) : r.queued ? t.common.queued : t.common.notApplied, detail: r.ok ? undefined : r.detail });
    } catch (e) { toast({ tone: 'bad', title: t.common.notApplied, detail: (e as Error).message }); }
    setBusy(false);
    g.reload();
  };
  const set = () => {
    const end = duration === 'forever' ? '' : duration === 'at' ? new Date(at).toISOString() : new Date(Date.now() + Number(duration) * 86_400_000).toISOString();
    void apply({ authorityCeiling: level, authorityCeilingUntil: end }, note.trim());
  };
  return (
    <Section title={tg.ceilingTitle} hint={tg.ceilingHint}>
      {active && g.values.trustMode !== 'auto' && <div className="mb-3"><Notice tone="warn" title={tg.ceilingPausedTitle}>{tg.ceilingPausedBody(trustCopy(lang).label[g.values.trustMode])}</Notice></div>}
      {active
        ? <Notice tone="warn" title={tg.ceilingCurrentTitle(ceilingLabel(current as Level, lang))} action={<Button small busy={busy} onClick={() => void apply({ authorityCeiling: '', authorityCeilingUntil: '' }, tg.ceilingClearNote)}>{tg.ceilingClearBtn}</Button>}>{until ? tg.ceilingUntil(clock(until, lang)) : tg.ceilingManual}</Notice>
        : <Notice tone="neutral" title={tg.ceilingNoneTitle}>{tg.ceilingNoneBody}</Notice>}
      <div className="mt-3">
        <Row label={tg.ceilingSetTo} hint={ceilingHelp(level, lang)}>
          <Select value={level} onChange={setLevel} className="w-52" options={(['L0', 'L1', 'L2', 'L3'] as Level[]).map((l) => ({ value: l, label: ceilingLabel(l, lang) }))} />
        </Row>
        <Row label={tg.ceilingDuration}>
          {duration === 'at' && <input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} className={cx(FIELD, 'tabular-nums')} />}
          <Select value={duration} onChange={setDuration} className="w-44" options={durations} />
        </Row>
        <Row label={tg.ceilingWhy} hint={tg.ceilingWhyHint}>
          <TextInput value={note} onChange={setNote} placeholder={tg.ceilingWhyPlaceholder} className="w-full sm:w-64" />
        </Row>
      </div>
      <div className="mt-3 flex justify-end"><Button variant="primary" busy={busy} disabled={duration === 'at' && Number.isNaN(new Date(at).getTime())} onClick={set}>{active ? tg.ceilingUpdateBtn : tg.ceilingSetBtn}</Button></div>
    </Section>
  );
}

export function RhythmSettings() {
  const t = useT();
  const tg = t.guard;
  const g = useGuardDraft();
  if (g.loading || !g.values) return <Loading />;
  const quiet = g.get('quietHours');
  const n = (key: 'maxChiefWakesPerHour' | 'maxUrgentWakesPerDay' | 'maxChiefSilenceHours' | 'maxToolCallsPerWake' | 'maxCandidatesPerDay' | 'minTrialDays' | 'handStallMinutes' | 'handMaxHours' | 'restartQuietMin' | 'settleWakeMin', min: number, max: number) => <NumberInput value={g.get(key)} min={min} max={max} onChange={(v) => g.set(key, Math.round(v))} />;
  return (
    <>
      <Section title={tg.wakeTitle} hint={tg.wakeHint}>
        <Row stack label={tg.quietLabel} hint={tg.quietHint}>
          <div className="space-y-2">
            {quiet.map((q, k) => (
              <div key={k} className="flex flex-wrap items-center gap-2 text-sm text-ink-soft">
                {tg.from} <TimeInput value={q.from} onChange={(v) => g.set('quietHours', quiet.map((x, i) => (i === k ? { ...x, from: v } : x)))} />
                {tg.to} <TimeInput value={q.to} onChange={(v) => g.set('quietHours', quiet.map((x, i) => (i === k ? { ...x, to: v } : x)))} />
                <Button small variant="ghost" onClick={() => g.set('quietHours', quiet.filter((_, i) => i !== k))}>{t.common.remove}</Button>
              </div>
            ))}
            <Button small onClick={() => g.set('quietHours', [...quiet, { from: '23:00', to: '07:00' }])}>{tg.addQuiet}</Button>
          </div>
        </Row>
        <Row label={tg.maxWakesHourLabel} hint={tg.maxWakesHourHint}>{n('maxChiefWakesPerHour', 1, 60)}</Row>
        <Row label={tg.maxUrgentDayLabel} hint={tg.maxUrgentDayHint}>{n('maxUrgentWakesPerDay', 0, 100)}</Row>
        <Row stack label={tg.cruiseLabel} hint={tg.cruiseHint}><Triple g={g} field="cruiseEveryMin" min={0} max={1440} /></Row>
        <Row label={tg.restartQuietLabel} hint={tg.restartQuietHint}>{n('restartQuietMin', 0, 240)}</Row>
        <Row label={tg.settleWakeLabel} hint={tg.settleWakeHint}>{n('settleWakeMin', 0, 240)}</Row>
        <Row label={tg.silenceHoursLabel} hint={tg.silenceHoursHint}>{n('maxChiefSilenceHours', 1, 168)}</Row>
        <Row label={tg.consolidationLabel} hint={tg.consolidationHint}><TimeInput value={g.get('consolidationAt')} onChange={(v) => g.set('consolidationAt', v)} /></Row>
      </Section>

      <Section title={tg.budgetTitle}>
        <Row label={tg.dailyTokensLabel} hint={tg.dailyTokensHint(g.get('dailyTokens').toLocaleString())}><NumberInput value={g.get('dailyTokens') / 1_000_000} min={0.1} max={100_000} className="w-24" onChange={(v) => g.set('dailyTokens', Math.round(v * 1_000_000))} /><span className="text-sm text-mute">{tg.millionUnit}</span></Row>
        <Row label={tg.monthlyTokensLabel} hint={tg.monthlyTokensHint(g.get('monthlyTokens').toLocaleString())}><NumberInput value={g.get('monthlyTokens') / 1_000_000} min={0.1} max={1_000_000} className="w-24" onChange={(v) => g.set('monthlyTokens', Math.round(v * 1_000_000))} /><span className="text-sm text-mute">{tg.millionUnit}</span></Row>
        <Row label={tg.maxToolsLabel} hint={tg.maxToolsHint}>{n('maxToolCallsPerWake', 5, 1000)}</Row>
      </Section>

      <Section title={tg.handsTitle} hint={tg.handsHint}>
        <Row stack label={tg.maxHandsLabel} hint={tg.maxHandsHint}><Triple g={g} field="maxHandsByAttention" min={0} max={32} /></Row>
        <Row label={tg.handStallLabel} hint={tg.handStallHint}>{n('handStallMinutes', 1, 600)}</Row>
        <Row label={tg.handMaxHoursLabel} hint={tg.handMaxHoursHint}>{n('handMaxHours', 1, 72)}</Row>
      </Section>

      <Section title={tg.goalsReviewTitle}>
        <Row label={tg.maxCandidatesLabel} hint={tg.maxCandidatesHint}>{n('maxCandidatesPerDay', 0, 50)}</Row>
        <Row label={tg.minTrialLabel} hint={tg.minTrialHint}>{n('minTrialDays', 1, 90)}</Row>
        <Row label={tg.r2RateLabel} hint={tg.r2RateHint}>
          <NumberInput value={Math.round(g.get('adversaryR2Rate') * 100)} min={0} max={100} className="w-20" onChange={(v) => g.set('adversaryR2Rate', Math.round(v) / 100)} /><span className="text-sm text-mute">%</span>
        </Row>
      </Section>
      <SaveBar dirty={g.dirty} saving={g.saving} onSave={() => void g.save()} onDiscard={g.discard} hint={t.settings.saveBar.immediate} />
    </>
  );
}

export function NudgeSettings() {
  const lang = useLang();
  const t = useT();
  const tg = t.guard;
  const g = useGuardDraft();
  const c = useConfigDraft();
  if (g.loading || !g.values || c.loading || !c.data) return <Loading />;
  const perDay = g.get('maxNudgesPerDay');
  const tier3 = c.get<string>('nudge', 'tier3');
  const totalDirty = g.dirty + c.dirty;
  const saveAll = async () => {
    if (g.dirty) await g.save();
    if (c.dirty) await c.save();
  };
  const discardAll = () => { g.discard(); c.discard(); };
  const hint = g.dirty && c.dirty ? t.settings.saveBar.nudgeBoth : c.dirty ? t.settings.saveBar.afterRestart : t.settings.saveBar.immediate;
  const sp = lang === 'zh' ? '　' : ' — ';

  return (
    <>
      <RestartHint />
      <Section title={tg.nudgeHowTitle} hint={tg.nudgeHowHint}>
        <div className="space-y-1.5 text-sm leading-relaxed text-ink-soft">
          <div><span className="font-medium text-ink">{tg.nudgeTier1}</span>{sp}{tg.nudgeTier1Desc}</div>
          <div><span className="font-medium text-ink">{tg.nudgeTier2}</span>{sp}{tg.nudgeTier2Desc}</div>
          <div><span className="font-medium text-ink">{tg.nudgeTier3}</span>{sp}{tg.nudgeTier3Desc}</div>
          <div><span className="font-medium text-ink">{tg.nudgeTier4}</span>{sp}{tg.nudgeTier4Desc}</div>
        </div>
      </Section>
      <Section title={tg.nudgeLimitsTitle} hint={t.settings.saveBar.immediate}>
        <Row stack label={tg.nudgeMaxTierLabel} hint={tg.nudgeMaxTierHint}><Triple g={g} field="maxNudgeTierByAttention" min={0} max={3} /></Row>
        <Row label={tg.nudgeTier3CapLabel}><NumberInput value={perDay[3]} min={0} max={50} onChange={(v) => g.set('maxNudgesPerDay', { ...perDay, 3: Math.round(v) })} /></Row>
        <Row label={tg.nudgeTier4CapLabel}><NumberInput value={perDay[4]} min={0} max={10} onChange={(v) => g.set('maxNudgesPerDay', { ...perDay, 4: Math.round(v) })} /></Row>
      </Section>
      <Section title={tg.nudgeDestTitle} hint={t.settings.saveBar.afterRestart}>
        {c.data.error && <Notice tone="bad" title={t.config.readErrorTitle}>{c.data.error}</Notice>}
        <Row label={tg.nudgeMethodLabel}><Select value={tier3} onChange={(v) => c.set('nudge', 'tier3', v)} options={[{ value: 'notification', label: tg.nudgeSystemNotif }, { value: 'lark', label: tg.nudgeLarkDm }]} /></Row>
        {tier3 === 'lark' && (
          <>
            <Row label={tg.nudgeLarkUserLabel} hint={tg.nudgeLarkUserHint}><TextInput mono value={c.get<string>('nudge', 'lark_user_id') ?? ''} onChange={(v) => c.set('nudge', 'lark_user_id', v.trim())} placeholder="ou_xxx" /></Row>
            <Row label={tg.nudgeLarkChatLabel} hint={tg.nudgeLarkChatHint}><TextInput mono value={c.get<string>('nudge', 'lark_chat_id') ?? ''} onChange={(v) => c.set('nudge', 'lark_chat_id', v.trim())} placeholder="oc_xxx" /></Row>
          </>
        )}
      </Section>
      <SaveBar dirty={totalDirty} saving={g.saving || c.saving} onSave={() => void saveAll()} onDiscard={discardAll} hint={hint} />
    </>
  );
}
