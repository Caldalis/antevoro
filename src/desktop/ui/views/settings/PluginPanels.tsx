import { call } from '../../bridge.ts';
import { useQuery } from '../../hooks.ts';
import { Button, Notice, NumberInput, Row, Section, TextInput } from '../../components.tsx';
import { useToast } from '../../overlays.tsx';
import { Bool, List } from './ConfigSettings.tsx';
import type { ConfigDraft } from './common.tsx';
import type { PluginBrief } from '../../../api.ts';

// 各插件自己的设置面板：只管表单，草稿和保存条由外面的插件页统一提供

export const statusOf = (b: PluginBrief | undefined): string => (b ? b.line || (b.enabled ? '启动中' : '没开') : '读取中…');

function Num({ c, name, section, fallback, min, max }: { c: ConfigDraft; name: string; section: string; fallback: number; min: number; max: number }) {
  return <NumberInput value={c.get<number>(section, name) ?? fallback} min={min} max={max} onChange={(v) => c.set(section, name, Math.round(v))} />;
}

export function LarkPanel({ c }: { c: ConfigDraft }) {
  const l = useQuery('lark.get', null);
  const toast = useToast();
  const S = 'plugins.lark';
  const on = c.get<boolean>(S, 'enabled') !== false;
  const grant = async () => {
    try { const r = await call('lark.grant', null); toast({ tone: r.ok ? 'info' : 'bad', title: r.ok ? '去终端里完成授权' : '没有打开', detail: r.detail }); } catch (e) { toast({ tone: 'bad', title: '没有打开', detail: (e as Error).message }); }
  };
  const missing = l.data?.missingScopes ?? [];
  return (
    <>
      <Section title="现在的状态" actions={<Button onClick={() => void grant()}>{missing.length ? '去授权' : '重新授权'}</Button>}>
        <div className="selectable space-y-1 text-sm leading-relaxed text-ink-soft">{(l.data?.lines ?? ['读取中…']).map((line, k) => <div key={k}>{line}</div>)}</div>
        {missing.length > 0 && <div className="mt-2"><Notice tone="warn" title="缺授权的那一路现在不跑">点“去授权”会打开终端，按提示在飞书里点一次同意。授权完半小时内自动接上。</Notice></div>}
      </Section>
      <Section title="从飞书读什么" hint="只读，用你自己的身份。要先装好并登录 lark-cli。设置写在 [plugins.lark]。">
        <Row label="飞书"><Bool c={c} section={S} name="enabled" /></Row>
        <Row label="日程" hint="知道你接下来有什么安排，提前准备"><Bool c={c} section={S} name="calendar" disabled={!on} /></Row>
        <Row label="会议" hint="你在开会时算专注，不打扰"><Bool c={c} section={S} name="meetings" disabled={!on} /></Row>
        <Row label="有人 @ 你" hint="作为一条信号告诉它"><Bool c={c} section={S} name="mentions" disabled={!on} /></Row>
        <Row label="私聊指令" hint="你给飞书机器人发的私聊当作对它说一句，它想完把结果发回同一个私聊。只认你本人的文字消息，别人和群里的一律丢掉。默认关"><Bool c={c} section={S} name="allow_tell" disabled={!on} /></Row>
        <Row label="日程往后看多少小时"><Num c={c} section={S} name="calendar_lookahead_hours" fallback={36} min={1} max={720} /></Row>
      </Section>
      <Section title="多久查一次" hint="越勤越及时，请求也越多。默认值适合大多数情况。">
        <Row label="日程" hint="分钟"><Num c={c} section={S} name="calendar_every_min" fallback={15} min={1} max={240} /></Row>
        <Row label="会议" hint="秒：开会算专注，要快一点"><Num c={c} section={S} name="meetings_every_sec" fallback={120} min={30} max={3600} /></Row>
        <Row label="有人 @ 你" hint="分钟"><Num c={c} section={S} name="mentions_every_min" fallback={5} min={1} max={60} /></Row>
      </Section>
      <Section title="限流与排除" hint="超出的信号合并成一条说明，不会丢。排除名单里的群和人：信号不发，查询结果里也看不到。">
        <Row label="每小时最多几条信号"><Num c={c} section={S} name="max_per_hour" fallback={30} min={1} max={600} /></Row>
        <Row stack label="不看的群和人" hint="按群名或发送者名字挡，包含就算">
          <List c={c} section={S} name="exclude" placeholder="八卦群，某某" mono={false} />
        </Row>
      </Section>
    </>
  );
}

export function GmailPanel({ c, brief }: { c: ConfigDraft; brief: PluginBrief | undefined }) {
  const S = 'plugins.gmail';
  return (
    <>
      <Section title="现在的状态"><div className="selectable text-sm leading-relaxed text-ink-soft">{statusOf(brief)}</div></Section>
      <Section title="Gmail" hint="读未读邮件，也能存草稿、发信（发信每一封都要你在收件箱点头）。第一次在终端运行 antevoro gmail auth <client_secret.json>，在浏览器里点同意，会生成下面的 token 文件。scope：读信 gmail.readonly，存草稿 gmail.compose，发信 gmail.send。没有凭据时它不会跑。">
        <Row label="Gmail" hint="打开后每隔几分钟查一次未读；新邮件作为信号告诉它"><Bool c={c} section={S} name="enabled" /></Row>
        <Row label="token 文件" hint="默认 ~/.antevoro/gmail-token.json">
          <TextInput mono className="w-full sm:w-64" value={c.get<string>(S, 'token_file') ?? ''} onChange={(v) => c.set(S, 'token_file', v.trim())} />
        </Row>
        <Row label="每隔几分钟查一次"><Num c={c} section={S} name="poll_every_min" fallback={5} min={1} max={60} /></Row>
        <Row label="每小时最多几条信号" hint="超出的合并成一条说明，不会丢"><Num c={c} section={S} name="max_per_hour" fallback={30} min={1} max={600} /></Row>
        <Row stack label="不看的发件人" hint="按名字或地址挡；命中的邮件不进信号，也不出现在它的查询结果里">
          <List c={c} section={S} name="exclude" placeholder="newsletter@example.com" mono={false} />
        </Row>
      </Section>
    </>
  );
}
