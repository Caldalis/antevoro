import { useState } from 'react';
import { call } from '../../bridge.ts';
import { useQuery } from '../../hooks.ts';
import { Badge, Button, ListInput, Loading, Notice, NumberInput, Row, Section, Select, TextInput, Toggle } from '../../components.tsx';
import { useToast } from '../../overlays.tsx';
import { RestartHint, SaveBar, useConfigDraft, type ConfigDraft } from './common.tsx';

// 写在配置文件里的设置：模型、工作区、感知、飞书、执行范围。保存只换被改的那几行，重启后生效。

const EFFORT = [{ value: '', label: '默认' }, { value: 'low', label: '低' }, { value: 'medium', label: '中' }, { value: 'high', label: '高' }, { value: 'xhigh', label: '最高' }];
const ROLES: Array<{ key: 'chief' | 'hand' | 'adversary'; label: string; hint: string }> = [
  { key: 'chief', label: '思考', hint: '每次醒来做判断的那个模型：看发生了什么、决定做什么、派谁去做' },
  { key: 'hand', label: '干活', hint: '被派出去改代码、跑测试、查资料的模型' },
  { key: 'adversary', label: '复核', hint: '动作端给你之前挑毛病的模型。和上面两个用不同的模型，更容易看出问题' },
];

function Frame({ c, children }: { c: ConfigDraft; children: React.ReactNode }) {
  if (c.loading || !c.data) return <Loading />;
  return (
    <>
      <RestartHint />
      {c.data.error && <Notice tone="bad" title="配置文件读不了，下面显示的是默认值" action={<Button small onClick={() => void window.antevoro.open('config')}>打开文件</Button>}>{c.data.error}</Notice>}
      {children}
      <SaveBar dirty={c.dirty} saving={c.saving} onSave={() => void c.save()} onDiscard={c.discard} hint="重启后生效" />
    </>
  );
}

const Bool = ({ c, section, name, disabled }: { c: ConfigDraft; section: string; name: string; disabled?: boolean }) => <Toggle value={!!c.get<boolean>(section, name)} disabled={disabled} onChange={(v) => c.set(section, name, v)} />;
const List = ({ c, section, name, placeholder, mono = true }: { c: ConfigDraft; section: string; name: string; placeholder: string; mono?: boolean }) => <ListInput value={c.get<string[]>(section, name) ?? []} onChange={(v) => c.set(section, name, v)} placeholder={placeholder} mono={mono} />;

export function ModelSettings() {
  const c = useConfigDraft();
  return (
    <Frame c={c}>
      {ROLES.map((r) => (
        <Section key={r.key} title={r.label} hint={r.hint}>
          <Row label="模型"><TextInput mono className="w-72" value={c.get<string>(`models.${r.key}`, 'model') ?? ''} onChange={(v) => c.set(`models.${r.key}`, 'model', v.trim())} /></Row>
          <Row label="模型服务" hint="服务的名字。密钥在 密钥 一页里填"><TextInput mono className="w-72" value={c.get<string>(`models.${r.key}`, 'provider') ?? ''} onChange={(v) => c.set(`models.${r.key}`, 'provider', v.trim())} /></Row>
          <Row label="思考强度" hint="越高想得越久、越贵"><Select value={c.get<string>(`models.${r.key}`, 'effort') ?? ''} options={EFFORT} className="w-40" onChange={(v) => c.set(`models.${r.key}`, 'effort', v || null)} /></Row>
        </Section>
      ))}
      <Section title="思考的上下文">
        <Row label="每天整理后换一条新的对话" hint="换新之后它靠记忆接上，不带着旧对话">
          <Toggle value={c.get<string>('chief', 'rotate') !== 'never'} onChange={(v) => c.set('chief', 'rotate', v ? 'daily' : 'never')} />
        </Row>
      </Section>
    </Frame>
  );
}

export function WorkspaceSettings() {
  const c = useConfigDraft();
  const o = useQuery('overview', null);
  const repos = o.data?.repos ?? [];
  return (
    <Frame c={c}>
      <Section title="工作区" hint="它只看、只动这些目录里的 Git 仓库。目录可以用 ~ 开头。">
        <List c={c} section="workspaces" name="roots" placeholder="~/work" />
      </Section>
      <Section title={`现在找到的仓库（${repos.length}）`} hint="按已保存的工作区扫出来的">
        {repos.length ? <div className="flex flex-wrap gap-1.5">{repos.map((r) => <Badge key={r}>{r}</Badge>)}</div> : <div className="text-sm text-mute">工作区里还没有 Git 仓库。</div>}
      </Section>
    </Frame>
  );
}

const BROWSER_STATE: Record<string, string> = { granted: '已授权', denied: '被拒绝了', 'not-running': '没打开', 'would-prompt': '还没授权', off: '关' };

export function PerceptionSettings() {
  const c = useConfigDraft();
  const p = useQuery('perception.get', null, ['perception']);
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const on = !!c.get<boolean>('perception', 'enabled');
  const grant = async (what: 'browser' | 'accessibility') => {
    setBusy(what);
    try { const r = await call('perception.grant', { what }); toast({ tone: r.ok ? 'ok' : 'bad', title: r.ok ? '已请求授权' : '没有请求成', detail: r.detail }); } catch (e) { toast({ tone: 'bad', title: '没有请求成', detail: (e as Error).message }); }
    setBusy(null);
    p.reload();
  };
  return (
    <Frame c={c}>
      <Section title="现在的状态">
        <div className="selectable text-sm leading-relaxed text-ink-soft">{p.data?.describe ?? '读取中…'}</div>
      </Section>
      <Section title="它能感觉到什么" hint="用来判断你在不在、忙不忙，好挑合适的时候提醒你。记的是哪个应用、哪个站点、窗口标题，不读窗口里的内容。">
        <Row label="感知" hint="前台是哪个应用、有没有锁屏、键鼠空闲了多久"><Bool c={c} section="perception" name="enabled" /></Row>
        <Row label="浏览器当前标签的站点" hint="要给过一次系统授权"><Bool c={c} section="perception" name="browser" disabled={!on} /></Row>
        <Row label="前台窗口的标题" hint="要辅助功能权限"><Bool c={c} section="perception" name="titles" disabled={!on} /></Row>
        <Row label="活动记录保留多少天"><NumberInput value={c.get<number>('perception', 'retention_days') ?? 14} min={1} max={3650} onChange={(v) => c.set('perception', 'retention_days', Math.round(v))} /></Row>
      </Section>
      <Section title="系统授权" hint="这两项会弹出 macOS 的授权框。权限记在它的感知助手名下，要它在运行时才能请求。">
        <Row label="读浏览器当前标签" hint={Object.entries(p.data?.browsers ?? {}).map(([b, s]) => `${b.split('.').pop()} ${BROWSER_STATE[s] ?? s}`).join('　') || '还没有浏览器的状态'}>
          <Button busy={busy === 'browser'} disabled={!p.data?.alive} onClick={() => void grant('browser')}>请求授权</Button>
        </Row>
        <Row label="辅助功能" hint={`窗口标题和桌面操作都要它。现在：${p.data?.accessibility === true ? '已授权' : p.data?.accessibility === false ? '未授权' : '未知'}`}>
          <Button busy={busy === 'accessibility'} disabled={!p.data?.alive || p.data.accessibility === true} onClick={() => void grant('accessibility')}>请求授权</Button>
        </Row>
      </Section>
      <Section title="不记的应用" hint="这些应用在前台时不产生任何记录。密码管理器、钥匙串、钱包这几个始终不记，不用填。">
        <List c={c} section="perception" name="excluded_apps" placeholder="应用名，比如 微信" mono={false} />
      </Section>
      <Section title="不记的站点" hint="浏览器在这些站点上时不记">
        <List c={c} section="perception" name="excluded_hosts" placeholder="example.com" />
      </Section>
    </Frame>
  );
}

export function LarkSettings() {
  const c = useConfigDraft();
  const l = useQuery('lark.get', null);
  const toast = useToast();
  const on = !!c.get<boolean>('lark', 'enabled');
  const grant = async () => {
    try { const r = await call('lark.grant', null); toast({ tone: r.ok ? 'info' : 'bad', title: r.ok ? '去终端里完成授权' : '没有打开', detail: r.detail }); } catch (e) { toast({ tone: 'bad', title: '没有打开', detail: (e as Error).message }); }
  };
  const missing = l.data?.missingScopes ?? [];
  return (
    <Frame c={c}>
      <Section title="现在的状态" actions={<Button onClick={() => void grant()}>{missing.length ? '去授权' : '重新授权'}</Button>}>
        <div className="selectable space-y-1 text-sm leading-relaxed text-ink-soft">{(l.data?.lines ?? ['读取中…']).map((line, k) => <div key={k}>{line}</div>)}</div>
        {missing.length > 0 && <div className="mt-2"><Notice tone="warn" title="缺授权的那一路现在不跑">点"去授权"会打开终端，按提示在飞书里点一次同意。授权完半小时内自动接上。</Notice></div>}
      </Section>
      <Section title="从飞书读什么" hint="只读，用你自己的身份。要先装好并登录 lark-cli。">
        <Row label="飞书"><Bool c={c} section="lark" name="enabled" /></Row>
        <Row label="日程" hint="知道你接下来有什么安排，提前准备"><Bool c={c} section="lark" name="calendar" disabled={!on} /></Row>
        <Row label="会议" hint="你在开会时算专注，不打扰"><Bool c={c} section="lark" name="meetings" disabled={!on} /></Row>
        <Row label="有人 @ 你" hint="作为一条信号告诉它"><Bool c={c} section="lark" name="mentions" disabled={!on} /></Row>
        <Row label="日程往后看多少小时"><NumberInput value={c.get<number>('lark', 'calendar_lookahead_hours') ?? 36} min={1} max={720} onChange={(v) => c.set('lark', 'calendar_lookahead_hours', Math.round(v))} /></Row>
      </Section>
    </Frame>
  );
}

export function ReachSettings() {
  const c = useConfigDraft();
  return (
    <Frame c={c}>
      <Section title="它可以请求的网站" hint="它提出要发一个网络请求时，只有主机名在这里才会端给你。支持 *.example.com。留空就是一律不行。">
        <List c={c} section="landing" name="allowed_hosts" placeholder="api.example.com" />
      </Section>
      <Section title="它可以操作的应用" hint="桌面操作（替你在应用里点按钮、打字）只能对这里列出的应用做，而且每次都要你单独确认。填应用的 bundle id。留空就是一律不行。">
        <List c={c} section="landing" name="allowed_apps" placeholder="com.apple.calculator" />
        <div className="mt-3">
          <Row label="你离开多久之后才动手" hint="分钟。桌面操作只在你不在电脑前时做，你一回来它就停手">
            <NumberInput value={c.get<number>('landing', 'takeover_after_min') ?? 3} min={0} max={120} onChange={(v) => c.set('landing', 'takeover_after_min', Math.round(v))} />
          </Row>
        </div>
      </Section>
      <Section title="手的网络" hint="手在沙箱里干活。">
        <Row label="允许访问公网" hint="经沙箱代理：公网的 HTTP(S) 能通，本机的 Docker、内网地址、原始 TCP 不通"><Bool c={c} section="hands" name="network_proxy" /></Row>
        <Row stack label="额外放行的本机 socket" hint="比如要让手用 Docker 就填 ~/.docker/run。注意：手连上 Docker 就能挂载任意目录，等于绕开沙箱">
          <List c={c} section="hands" name="allow_unix_sockets" placeholder="~/.docker/run" />
        </Row>
      </Section>
    </Frame>
  );
}
