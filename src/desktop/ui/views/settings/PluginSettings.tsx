import { useQuery } from '../../hooks.ts';
import { Badge, Row, Section, Tabs } from '../../components.tsx';
import { useT } from '../../i18n/index.ts';
import { Frame } from './ConfigSettings.tsx';
import { GmailPanel, LarkPanel, useStatusOf } from './PluginPanels.tsx';
import { useConfigDraft } from './common.tsx';
import type { PluginBrief } from '../../../api.ts';

const goTab = (id: string): void => { window.location.hash = `settings/plugins/${id}`; };

function Overview({ lines }: { lines: string[] | undefined }) {
  const t = useT();
  const tp = t.plugins;
  return (
    <>
      <Section title={tp.statusTitle} hint={tp.statusHint}>
        <div className="selectable space-y-1 text-sm leading-relaxed text-ink-soft">{(lines ?? [t.common.loading]).map((line, k) => <div key={k}>{line}</div>)}</div>
      </Section>
      <Section title={tp.boundariesTitle}>
        <div className="space-y-2 text-sm leading-relaxed text-ink-soft">
          {tp.boundariesLines.map((line, k) => <div key={k}>{line}</div>)}
        </div>
      </Section>
    </>
  );
}

function OtherPanel({ b }: { b: PluginBrief }) {
  const t = useT();
  const tp = t.plugins;
  const statusOf = useStatusOf();
  const tags = (list: string[]) => (list.length ? <div className="flex flex-wrap gap-1.5">{list.map((x) => <Badge key={x}>{x}</Badge>)}</div> : <span className="text-sm text-mute">{t.common.none}</span>);
  return (
    <Section title={b.label} hint={tp.otherHint(b.name)}>
      <Row label={tp.otherStatus}>{statusOf(b)}</Row>
      <Row stack label={tp.otherQueries}>{tags(b.queries)}</Row>
      <Row stack label={tp.otherActions} hint={tp.otherActionsHint}>{tags(b.actions)}</Row>
    </Section>
  );
}

export function PluginSettings({ sub }: { sub: string | null }) {
  const tp = useT().plugins;
  const c = useConfigDraft();
  const p = useQuery('plugins.get', null, ['signal']);
  const found = p.data?.plugins ?? [];
  const known = [{ id: 'lark', label: tp.tabLark }, { id: 'gmail', label: tp.tabGmail }];
  const tabs = [{ id: 'overview', label: tp.tabOverview }, ...known, ...found.filter((x) => !known.some((k) => k.id === x.name)).map((x) => ({ id: x.name, label: x.label }))];
  const tab = tabs.find((tb) => tb.id === sub)?.id ?? 'overview';
  const brief = found.find((x) => x.name === tab);
  return (
    <Frame c={c}>
      <div className="h-10 border-b border-line">
        <Tabs value={tab} onChange={goTab} options={tabs.map((tb) => ({ value: tb.id, label: tb.label }))} />
      </div>
      {tab === 'overview' ? <Overview lines={p.data?.lines} /> : tab === 'lark' ? <LarkPanel c={c} /> : tab === 'gmail' ? <GmailPanel c={c} brief={brief} /> : brief ? <OtherPanel b={brief} /> : null}
    </Frame>
  );
}
