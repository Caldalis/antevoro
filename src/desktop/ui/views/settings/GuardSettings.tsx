import { useState } from 'react';
import { call } from '../../bridge.ts';
import { Button, FIELD, Loading, Notice, NumberInput, Row, Section, Select, TextInput } from '../../components.tsx';
import { useToast } from '../../overlays.tsx';
import { CEILING_HELP, CEILING_LABEL, clock, cx } from '../../format.ts';
import { SaveBar, useConfigDraft, useGuardDraft, RestartHint, type GuardDraft } from './common.tsx';
import type { GuardValues, Level } from '../../../api.ts';
import { TRUST_LABEL } from '../../../../shared/trust.ts';

// 权限上限、节奏与预算、提醒：守卫值立刻生效，配置文件需重启生效。提醒页合并为单一保存条避免双浮条冲突。

type Attention = 'focused' | 'gap' | 'away';
const ATTENTION: Array<{ key: Attention; label: string }> = [{ key: 'focused', label: '你专注时' }, { key: 'gap', label: '你有空档时' }, { key: 'away', label: '你不在时' }];

const TimeInput = ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
  <input type="time" value={value} onChange={(e) => { if (e.target.value) onChange(e.target.value); }} className={cx(FIELD, 'tabular-nums')} />
);

function Triple({ g, field, min, max }: { g: GuardDraft; field: 'maxHandsByAttention' | 'maxNudgeTierByAttention' | 'cruiseEveryMin'; min: number; max: number }) {
  const v = g.get(field) as Record<Attention, number>;
  return (
    <div className="flex flex-wrap gap-4">
      {ATTENTION.map((a) => (
        <label key={a.key} className="flex items-center gap-2 text-sm text-ink-soft">{a.label}
          <NumberInput value={v[a.key]} min={min} max={max} className="w-16" onChange={(n) => g.set(field, { ...v, [a.key]: Math.round(n) } as GuardValues[typeof field])} />
        </label>
      ))}
    </div>
  );
}

const DURATIONS = [{ value: 'forever', label: '直到我解除' }, { value: '1', label: '1 天' }, { value: '7', label: '7 天' }, { value: '30', label: '30 天' }, { value: 'at', label: '到指定时刻' }];
const localInput = (d: Date): string => new Date(d.getTime() - d.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);

export function CeilingSettings() {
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
  const apply = async (values: Pick<GuardValues, 'authorityCeiling' | 'authorityCeilingUntil'>, why: string) => {
    setBusy(true);
    try {
      const r = await call('guard.set', { values, note: why });
      toast({ tone: r.ok ? 'ok' : r.queued ? 'info' : 'bad', title: r.ok ? (values.authorityCeiling ? `权限上限已设为 ${values.authorityCeiling}` : '权限上限已解除') : r.queued ? '已排队' : '没有生效', detail: r.ok ? undefined : r.detail });
    } catch (e) { toast({ tone: 'bad', title: '没有生效', detail: (e as Error).message }); }
    setBusy(false);
    g.reload();
  };
  const set = () => {
    const end = duration === 'forever' ? '' : duration === 'at' ? new Date(at).toISOString() : new Date(Date.now() + Number(duration) * 86_400_000).toISOString();
    void apply({ authorityCeiling: level, authorityCeilingUntil: end }, note.trim());
  };
  return (
    <Section title="权限上限" hint="一个总开关：不管哪个目标、哪类动作，它被信任的程度都不超过这一档。刚开始用、或者想让它只看不动的时候设上。上限压着的动作，你点了同意也不会落地。">
      {active && g.values.trustMode !== 'auto' && <div className="mb-3"><Notice tone="warn" title="这条上限现在暂停着">权限模式是{TRUST_LABEL[g.values.trustMode]}，上限不生效；切回自动后恢复。</Notice></div>}
      {active
        ? <Notice tone="warn" title={`现在的上限：${CEILING_LABEL[current as Level] ?? current}`} action={<Button small busy={busy} onClick={() => void apply({ authorityCeiling: '', authorityCeilingUntil: '' }, '在桌面端解除')}>解除上限</Button>}>{until ? `到 ${clock(until)} 自动解除` : '一直有效，直到你解除'}</Notice>
        : <Notice tone="neutral" title="现在没有上限">每个目标按它自己的等级来。</Notice>}
      <div className="mt-3">
        <Row label="设为" hint={CEILING_HELP[level]}>
          <Select value={level} onChange={setLevel} className="w-52" options={(['L0', 'L1', 'L2', 'L3'] as Level[]).map((l) => ({ value: l, label: CEILING_LABEL[l] }))} />
        </Row>
        <Row label="持续多久">
          {duration === 'at' && <input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} className={cx(FIELD, 'tabular-nums')} />}
          <Select value={duration} onChange={setDuration} className="w-44" options={DURATIONS} />
        </Row>
        <Row label="为什么（可以不写）" hint="会记进它的经历，它醒来能看到">
          <TextInput value={note} onChange={setNote} placeholder="比如：第一周先只读" className="w-full sm:w-64" />
        </Row>
      </div>
      <div className="mt-3 flex justify-end"><Button variant="primary" busy={busy} disabled={duration === 'at' && Number.isNaN(new Date(at).getTime())} onClick={set}>{active ? '改成这个上限' : '设上限'}</Button></div>
    </Section>
  );
}

export function RhythmSettings() {
  const g = useGuardDraft();
  if (g.loading || !g.values) return <Loading />;
  const quiet = g.get('quietHours');
  const n = (key: 'maxChiefWakesPerHour' | 'maxUrgentWakesPerDay' | 'maxChiefSilenceHours' | 'maxToolCallsPerWake' | 'maxCandidatesPerDay' | 'minTrialDays' | 'handStallMinutes' | 'handMaxHours' | 'restartQuietMin' | 'settleWakeMin', min: number, max: number) => <NumberInput value={g.get(key)} min={min} max={max} onChange={(v) => g.set(key, Math.round(v))} />;
  return (
    <>
      <Section title="什么时候可以醒" hint="有事发生、到了约好的时间、或到了巡航的间隔，它就醒来想一次。">
        <Row stack label="安静时段" hint="这段时间里一律不叫醒它，你对它说话也一样：话会记下，但要等它之后醒来才看到。已经在排队的事留到时段结束。">
          <div className="space-y-2">
            {quiet.map((q, k) => (
              <div key={k} className="flex flex-wrap items-center gap-2 text-sm text-ink-soft">
                从 <TimeInput value={q.from} onChange={(v) => g.set('quietHours', quiet.map((x, i) => (i === k ? { ...x, from: v } : x)))} />
                到 <TimeInput value={q.to} onChange={(v) => g.set('quietHours', quiet.map((x, i) => (i === k ? { ...x, to: v } : x)))} />
                <Button small variant="ghost" onClick={() => g.set('quietHours', quiet.filter((_, i) => i !== k))}>移除</Button>
              </div>
            ))}
            <Button small onClick={() => g.set('quietHours', [...quiet, { from: '23:00', to: '07:00' }])}>加一段</Button>
          </div>
        </Row>
        <Row label="每小时最多醒几次" hint="超过的推到下一个小时">{n('maxChiefWakesPerHour', 1, 60)}</Row>
        <Row label="每天最多插队几次" hint="你说话、你的反应这类急事可以不排队，一天这么多次">{n('maxUrgentWakesPerDay', 0, 100)}</Row>
        <Row stack label="巡航：隔多久主动醒一次" hint="分钟，0 即这一档不巡航。不管有没有事发生，它按你此刻的状态隔这么久主动看一眼、备点东西：你不在时放手做，你在用电脑时也做，只是不抢键鼠和焦点。"><Triple g={g} field="cruiseEveryMin" min={0} max={1440} /></Row>
        <Row label="重启后多久内不叫醒" hint="分钟。刚醒过不久就重启（比如你在改它）不算事件；0 即每次重启都叫醒">{n('restartQuietMin', 0, 240)}</Row>
        <Row label="你停手后多久叫醒它" hint="分钟。你的文件改动或提交停下来这么久，它醒一次，趁一段活干完备东西；0 即不看">{n('settleWakeMin', 0, 240)}</Row>
        <Row label="太久没醒就自己醒一次" hint="小时。确认它还在、没有漏掉什么">{n('maxChiefSilenceHours', 1, 168)}</Row>
        <Row label="每天整理的时刻" hint="它每天整理一次记忆和账，挑你不在的时候"><TimeInput value={g.get('consolidationAt')} onChange={(v) => g.set('consolidationAt', v)} /></Row>
      </Section>

      <Section title="预算">
        <Row label="每天 token 上限" hint={`用完后这一天不再醒来。现在 ${g.get('dailyTokens').toLocaleString()}`}><NumberInput value={g.get('dailyTokens') / 1_000_000} min={0.1} max={100_000} className="w-24" onChange={(v) => g.set('dailyTokens', Math.round(v * 1_000_000))} /><span className="text-sm text-mute">百万</span></Row>
        <Row label="每月 token 上限" hint={`用完后这个月不再醒来。现在 ${g.get('monthlyTokens').toLocaleString()}`}><NumberInput value={g.get('monthlyTokens') / 1_000_000} min={0.1} max={1_000_000} className="w-24" onChange={(v) => g.set('monthlyTokens', Math.round(v * 1_000_000))} /><span className="text-sm text-mute">百万</span></Row>
        <Row label="每次醒来最多调用几次工具" hint="防止一次想太久">{n('maxToolCallsPerWake', 5, 1000)}</Row>
      </Section>

      <Section title="后台任务（手）" hint="手是它派出去在隔离副本里干活的进程。">
        <Row stack label="同时最多几只" hint="你在用电脑时少派一些，不抢你的机器"><Triple g={g} field="maxHandsByAttention" min={0} max={32} /></Row>
        <Row label="多久没进展就打断" hint="分钟">{n('handStallMinutes', 1, 600)}</Row>
        <Row label="一只手最长跑多久" hint="小时">{n('handMaxHours', 1, 72)}</Row>
      </Section>

      <Section title="目标与复核">
        <Row label="每天最多提几个候选目标" hint="它觉得值得做的新方向，要你点头才立">{n('maxCandidatesPerDay', 0, 50)}</Row>
        <Row label="新的小目标试用几天" hint="试用期过后它会回头看这个方向值不值">{n('minTrialDays', 1, 90)}</Row>
        <Row label="有代价的动作抽检比例" hint="撤销有代价的动作端给你之前，按这个比例先过一遍复核。不可撤销的一定复核">
          <NumberInput value={Math.round(g.get('adversaryR2Rate') * 100)} min={0} max={100} className="w-20" onChange={(v) => g.set('adversaryR2Rate', Math.round(v) / 100)} /><span className="text-sm text-mute">%</span>
        </Row>
      </Section>
      <SaveBar dirty={g.dirty} saving={g.saving} onSave={() => void g.save()} onDiscard={g.discard} hint="保存后立刻生效" />
    </>
  );
}

export function NudgeSettings() {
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
  const hint = g.dirty && c.dirty ? '提醒上限立刻生效，投递方式重启后生效' : c.dirty ? '重启后生效' : '保存后立刻生效';

  return (
    <>
      <RestartHint />
      <Section title="它怎么提醒你" hint="按打扰程度分四档，它会挑最轻的那一档。">
        <div className="space-y-1.5 text-sm leading-relaxed text-ink-soft">
          <div><span className="font-medium text-ink">第 1 档</span>　只更新收件箱里的条数，不打断你</div>
          <div><span className="font-medium text-ink">第 2 档</span>　在终端里提示一行（要装终端钩子，见 运行 → 体检）</div>
          <div><span className="font-medium text-ink">第 3 档</span>　一条静默通知，或一条飞书私聊</div>
          <div><span className="font-medium text-ink">第 4 档</span>　横幅加声音：重要的事一直没被看到时的兜底</div>
        </div>
      </Section>
      <Section title="上限" hint="保存后立刻生效">
        <Row stack label="不同状态下最高用到第几档" hint="第 4 档不受这条限制，只受每天条数限制"><Triple g={g} field="maxNudgeTierByAttention" min={0} max={3} /></Row>
        <Row label="第 3 档每天最多几条"><NumberInput value={perDay[3]} min={0} max={50} onChange={(v) => g.set('maxNudgesPerDay', { ...perDay, 3: Math.round(v) })} /></Row>
        <Row label="第 4 档每天最多几条"><NumberInput value={perDay[4]} min={0} max={10} onChange={(v) => g.set('maxNudgesPerDay', { ...perDay, 4: Math.round(v) })} /></Row>
      </Section>
      <Section title="第 3 档发到哪里" hint="重启后生效">
        {c.data.error && <Notice tone="bad" title="配置文件读不了">{c.data.error}</Notice>}
        <Row label="方式"><Select value={tier3} onChange={(v) => c.set('nudge', 'tier3', v)} options={[{ value: 'notification', label: '系统通知（静默）' }, { value: 'lark', label: '飞书私聊' }]} /></Row>
        {tier3 === 'lark' && (
          <>
            <Row label="你的飞书用户 ID" hint="ou_ 开头。填了就发给你自己"><TextInput mono value={c.get<string>('nudge', 'lark_user_id') ?? ''} onChange={(v) => c.set('nudge', 'lark_user_id', v.trim())} placeholder="ou_xxx" /></Row>
            <Row label="或者一个会话 ID" hint="oc_ 开头。两个都填时用会话"><TextInput mono value={c.get<string>('nudge', 'lark_chat_id') ?? ''} onChange={(v) => c.set('nudge', 'lark_chat_id', v.trim())} placeholder="oc_xxx" /></Row>
          </>
        )}
      </Section>
      <SaveBar dirty={totalDirty} saving={g.saving || c.saving} onSave={() => void saveAll()} onDiscard={discardAll} hint={hint} />
    </>
  );
}
