import { useQuery } from '../../hooks.ts';
import { Badge, Row, Section, Tabs } from '../../components.tsx';
import { Frame } from './ConfigSettings.tsx';
import { GmailPanel, LarkPanel, statusOf } from './PluginPanels.tsx';
import { useConfigDraft } from './common.tsx';
import type { PluginBrief } from '../../../api.ts';

// 插件：一页里按插件分类，每个插件一个页签。各页签共用一份配置草稿和保存条，页签之间切换不丢没保存的改动

const KNOWN = [{ id: 'lark', label: '飞书' }, { id: 'gmail', label: 'Gmail' }];

// 页签间切换不走离开提示：草稿在这一页上，没有离开
const goTab = (id: string): void => { window.location.hash = `settings/plugins/${id}`; };

function Overview({ lines }: { lines: string[] | undefined }) {
  return (
    <>
      <Section title="现在的状态" hint="每个插件在不在跑、上次什么时候来过信。状态由插件自己报。">
        <div className="selectable space-y-1 text-sm leading-relaxed text-ink-soft">{(lines ?? ['读取中…']).map((line, k) => <div key={k}>{line}</div>)}</div>
      </Section>
      <Section title="边界">
        <div className="space-y-2 text-sm leading-relaxed text-ink-soft">
          <div>插件不碰库，也不能自己叫醒它；来信只是一条信号，看不看、做什么由它自己判断。</div>
          <div>插件能做的动作走同一条落地：存草稿算小事，发出去收不回的要你在收件箱点头，哪怕开着「落地不问」也绕不过。</div>
          <div>新接进来的插件（QQ、微信、QQ 邮箱等）放在 ~/.antevoro/plugins/名字/ 下，重启后在上面多出一个页签。</div>
        </div>
      </Section>
    </>
  );
}

function OtherPanel({ b }: { b: PluginBrief }) {
  const tags = (list: string[]) => (list.length ? <div className="flex flex-wrap gap-1.5">{list.map((x) => <Badge key={x}>{x}</Badge>)}</div> : <span className="text-sm text-mute">没有</span>);
  return (
    <Section title={b.label} hint={`这个插件的设置写在配置文件的 [plugins.${b.name}]，界面里还没有它专用的面板。`}>
      <Row label="状态">{statusOf(b)}</Row>
      <Row stack label="能查">{tags(b.queries)}</Row>
      <Row stack label="能做" hint="动作都要走收件箱，发出去收不回的要你点头">{tags(b.actions)}</Row>
    </Section>
  );
}

export function PluginSettings({ sub }: { sub: string | null }) {
  const c = useConfigDraft();
  const p = useQuery('plugins.get', null, ['signal']);
  const found = p.data?.plugins ?? [];
  const tabs = [{ id: 'overview', label: '总览' }, ...KNOWN, ...found.filter((x) => !KNOWN.some((k) => k.id === x.name)).map((x) => ({ id: x.name, label: x.label }))];
  const tab = tabs.find((t) => t.id === sub)?.id ?? 'overview';
  const brief = found.find((x) => x.name === tab);
  return (
    <Frame c={c}>
      <div className="h-10 border-b border-line">
        <Tabs value={tab} onChange={goTab} options={tabs.map((t) => ({ value: t.id, label: t.label }))} />
      </div>
      {tab === 'overview' ? <Overview lines={p.data?.lines} /> : tab === 'lark' ? <LarkPanel c={c} /> : tab === 'gmail' ? <GmailPanel c={c} brief={brief} /> : brief ? <OtherPanel b={brief} /> : null}
    </Frame>
  );
}
