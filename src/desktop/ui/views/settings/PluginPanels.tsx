import { call } from '../../bridge.ts';
import { useQuery } from '../../hooks.ts';
import { Button, Notice, NumberInput, Row, Section, TextInput } from '../../components.tsx';
import { useT } from '../../i18n/index.ts';
import { useToast } from '../../overlays.tsx';
import { Bool, List } from './ConfigSettings.tsx';
import type { ConfigDraft } from './common.tsx';
import type { PluginBrief } from '../../../api.ts';

export function useStatusOf() {
  const t = useT();
  const tp = t.plugins;
  return (b: PluginBrief | undefined): string => (b ? b.line || (b.enabled ? tp.statusStarting : tp.statusOff) : t.common.loading);
}

function Num({ c, name, section, fallback, min, max }: { c: ConfigDraft; name: string; section: string; fallback: number; min: number; max: number }) {
  return <NumberInput value={c.get<number>(section, name) ?? fallback} min={min} max={max} onChange={(v) => c.set(section, name, Math.round(v))} />;
}

export function LarkPanel({ c }: { c: ConfigDraft }) {
  const t = useT();
  const tp = t.plugins;
  const l = useQuery('lark.get', null);
  const toast = useToast();
  const S = 'plugins.lark';
  const on = c.get<boolean>(S, 'enabled') !== false;
  const grant = async () => {
    try { const r = await call('lark.grant', null); toast({ tone: r.ok ? 'info' : 'bad', title: r.ok ? tp.larkGrantToastOk : tp.larkGrantToastFail, detail: r.detail }); } catch (e) { toast({ tone: 'bad', title: tp.larkGrantToastFail, detail: (e as Error).message }); }
  };
  const missing = l.data?.missingScopes ?? [];
  return (
    <>
      <Section title={tp.statusTitle} actions={<Button onClick={() => void grant()}>{missing.length ? tp.larkAuthorize : tp.larkReauthorize}</Button>}>
        <div className="selectable space-y-1 text-sm leading-relaxed text-ink-soft">{(l.data?.lines ?? [t.common.loading]).map((line, k) => <div key={k}>{line}</div>)}</div>
        {missing.length > 0 && <div className="mt-2"><Notice tone="warn" title={tp.larkMissingTitle}>{tp.larkMissingBody}</Notice></div>}
      </Section>
      <Section title={tp.larkReadTitle} hint={tp.larkReadHint}>
        <Row label={tp.larkEnable}><Bool c={c} section={S} name="enabled" /></Row>
        <Row label={tp.larkCalendar} hint={tp.larkCalendarHint}><Bool c={c} section={S} name="calendar" disabled={!on} /></Row>
        <Row label={tp.larkMeetings} hint={tp.larkMeetingsHint}><Bool c={c} section={S} name="meetings" disabled={!on} /></Row>
        <Row label={tp.larkMentions} hint={tp.larkMentionsHint}><Bool c={c} section={S} name="mentions" disabled={!on} /></Row>
        <Row label={tp.larkAllowTell} hint={tp.larkAllowTellHint}><Bool c={c} section={S} name="allow_tell" disabled={!on} /></Row>
        <Row label={tp.larkLookahead}><Num c={c} section={S} name="calendar_lookahead_hours" fallback={36} min={1} max={720} /></Row>
      </Section>
      <Section title={tp.larkPollTitle} hint={tp.larkPollHint}>
        <Row label={tp.larkCalendar} hint={tp.larkPollMin}><Num c={c} section={S} name="calendar_every_min" fallback={15} min={1} max={240} /></Row>
        <Row label={tp.larkMeetings} hint={tp.larkPollMeetingsSec}><Num c={c} section={S} name="meetings_every_sec" fallback={120} min={30} max={3600} /></Row>
        <Row label={tp.larkMentions} hint={tp.larkPollMin}><Num c={c} section={S} name="mentions_every_min" fallback={5} min={1} max={60} /></Row>
      </Section>
      <Section title={tp.larkRateTitle} hint={tp.larkRateHint}>
        <Row label={tp.larkMaxPerHour}><Num c={c} section={S} name="max_per_hour" fallback={30} min={1} max={600} /></Row>
        <Row stack label={tp.larkExcludeLabel} hint={tp.larkExcludeHint}>
          <List c={c} section={S} name="exclude" placeholder={tp.larkExcludePlaceholder} mono={false} />
        </Row>
      </Section>
    </>
  );
}

export function GmailPanel({ c, brief }: { c: ConfigDraft; brief: PluginBrief | undefined }) {
  const tp = useT().plugins;
  const statusOf = useStatusOf();
  const S = 'plugins.gmail';
  return (
    <>
      <Section title={tp.statusTitle}><div className="selectable text-sm leading-relaxed text-ink-soft">{statusOf(brief)}</div></Section>
      <Section title={tp.tabGmail} hint={tp.gmailHint}>
        <Row label={tp.tabGmail} hint={tp.gmailEnableHint}><Bool c={c} section={S} name="enabled" /></Row>
        <Row label={tp.gmailTokenLabel} hint={tp.gmailTokenHint}>
          <TextInput mono className="w-full sm:w-64" value={c.get<string>(S, 'token_file') ?? ''} onChange={(v) => c.set(S, 'token_file', v.trim())} />
        </Row>
        <Row label={tp.gmailPollLabel}><Num c={c} section={S} name="poll_every_min" fallback={5} min={1} max={60} /></Row>
        <Row label={tp.gmailMaxPerHourLabel} hint={tp.gmailMaxPerHourHint}><Num c={c} section={S} name="max_per_hour" fallback={30} min={1} max={600} /></Row>
        <Row stack label={tp.gmailExcludeLabel} hint={tp.gmailExcludeHint}>
          <List c={c} section={S} name="exclude" placeholder="newsletter@example.com" mono={false} />
        </Row>
      </Section>
    </>
  );
}
