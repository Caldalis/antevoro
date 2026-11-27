import { useState } from 'react';
import { call, pickDir } from '../../bridge.ts';
import { useQuery } from '../../hooks.ts';
import { Badge, Button, ListInput, Loading, Notice, NumberInput, Row, Section, Select, TextInput, Toggle } from '../../components.tsx';
import { Dialog, useToast } from '../../overlays.tsx';
import { clock } from '../../format.ts';
import { RestartHint, SaveBar, useConfigDraft, type ConfigDraft } from './common.tsx';
import type { RunningApp } from '../../../api.ts';

// 写在配置文件里的设置：模型、工作区、感知、飞书、联网、执行范围。保存只换被改的那几行，重启后生效。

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
const List = ({ c, section, name, placeholder, mono = true, onPick }: { c: ConfigDraft; section: string; name: string; placeholder: string; mono?: boolean; onPick?: () => Promise<string | null> }) => (
  <ListInput value={c.get<string[]>(section, name) ?? []} onChange={(v) => c.set(section, name, v)} placeholder={placeholder} mono={mono} onPick={onPick} />
);

export function ModelSettings() {
  const c = useConfigDraft();
  return (
    <Frame c={c}>
      {ROLES.map((r) => (
        <Section key={r.key} title={r.label} hint={r.hint}>
          <Row label="模型"><TextInput mono className="w-full sm:w-64" value={c.get<string>(`models.${r.key}`, 'model') ?? ''} onChange={(v) => c.set(`models.${r.key}`, 'model', v.trim())} /></Row>
          <Row label="模型服务" hint="服务的名字。密钥在 密钥 一页里填"><TextInput mono className="w-full sm:w-64" value={c.get<string>(`models.${r.key}`, 'provider') ?? ''} onChange={(v) => c.set(`models.${r.key}`, 'provider', v.trim())} /></Row>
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

export function WorkspaceSettings({ go }: { go: (to: string) => void }) {
  const c = useConfigDraft();
  const o = useQuery('overview', null);
  const repos = o.data?.repos ?? [];
  const roots = c.get<string[]>('workspaces', 'roots') ?? [];
  const onboardingReady = o.data && !o.data.hasData && c.data?.exists && roots.length > 0 && c.dirty === 0;

  return (
    <Frame c={c}>
      {onboardingReady && (
        <Notice tone="ok" title="工作区已设好" action={<Button small variant="primary" onClick={() => go('settings/service')}>下一步：安装运行</Button>}>
          接着把 Antevoro 装成常驻服务，它就可以开始盯着这些仓库了。
        </Notice>
      )}
      <Section title="工作区" hint="它只看、只动这些目录里的 Git 仓库。可以直接从访达选择目录，或手填 ~ 开头的路径。">
        <List c={c} section="workspaces" name="roots" placeholder="~/work" onPick={pickDir} />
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
      <Section title="它能感觉到什么" hint="用来判断你在不在、忙不忙，好挑合适的时候提醒你。记的是哪个应用、哪个站点、窗口标题；窗口里的内容只在下面打开了的那几类、它需要时才读。">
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
      <Section title="它能主动看的内容" hint="打开的那几类，它在需要时能读窗口里的文字（读辅助功能树里看得见的字，不操作、不切窗口），也能截那个窗口的图。没打开的它看不到。排除名单里的应用和下面不记的站点永远不读。读字要辅助功能权限，截图要屏幕录制权限。">
        <Row label="浏览器" hint="当前网页的正文"><Bool c={c} section="perception" name="look_browser" disabled={!on} /></Row>
        <Row label="终端" hint="最近的输出，比如报错"><Bool c={c} section="perception" name="look_terminal" disabled={!on} /></Row>
        <Row label="编辑器" hint="打开的文件和看得见的诊断"><Bool c={c} section="perception" name="look_editor" disabled={!on} /></Row>
        <Row label="聊天" hint="飞书、微信、Slack 这类窗口里的消息"><Bool c={c} section="perception" name="look_chat" disabled={!on} /></Row>
        <Row label="其他应用"><Bool c={c} section="perception" name="look_other" disabled={!on} /></Row>
        <Row label="整个屏幕" hint="截整屏的图给它看。截某个应用的窗口只看上面那几类开没开"><Bool c={c} section="perception" name="look_screen" disabled={!on} /></Row>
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
  const on = c.get<boolean>('plugins.lark', 'enabled') !== false;
  const grant = async () => {
    try { const r = await call('lark.grant', null); toast({ tone: r.ok ? 'info' : 'bad', title: r.ok ? '去终端里完成授权' : '没有打开', detail: r.detail }); } catch (e) { toast({ tone: 'bad', title: '没有打开', detail: (e as Error).message }); }
  };
  const missing = l.data?.missingScopes ?? [];
  return (
    <Frame c={c}>
      <Section title="现在的状态" actions={<Button onClick={() => void grant()}>{missing.length ? '去授权' : '重新授权'}</Button>}>
        <div className="selectable space-y-1 text-sm leading-relaxed text-ink-soft">{(l.data?.lines ?? ['读取中…']).map((line, k) => <div key={k}>{line}</div>)}</div>
        {missing.length > 0 && <div className="mt-2"><Notice tone="warn" title="缺授权的那一路现在不跑">点“去授权”会打开终端，按提示在飞书里点一次同意。授权完半小时内自动接上。</Notice></div>}
      </Section>
      <Section title="从飞书读什么" hint="只读，用你自己的身份。要先装好并登录 lark-cli。和邮件插件一样是插件，设置写在 [plugins.lark]。">
        <Row label="飞书"><Bool c={c} section="plugins.lark" name="enabled" /></Row>
        <Row label="日程" hint="知道你接下来有什么安排，提前准备"><Bool c={c} section="plugins.lark" name="calendar" disabled={!on} /></Row>
        <Row label="会议" hint="你在开会时算专注，不打扰"><Bool c={c} section="plugins.lark" name="meetings" disabled={!on} /></Row>
        <Row label="有人 @ 你" hint="作为一条信号告诉它"><Bool c={c} section="plugins.lark" name="mentions" disabled={!on} /></Row>
        <Row label="日程往后看多少小时"><NumberInput value={c.get<number>('plugins.lark', 'calendar_lookahead_hours') ?? 36} min={1} max={720} onChange={(v) => c.set('plugins.lark', 'calendar_lookahead_hours', Math.round(v))} /></Row>
      </Section>
      <Section title="多久查一次" hint="越勤越及时，请求也越多。默认值适合大多数情况。">
        <Row label="日程" hint="分钟"><NumberInput value={c.get<number>('plugins.lark', 'calendar_every_min') ?? 15} min={1} max={240} onChange={(v) => c.set('plugins.lark', 'calendar_every_min', Math.round(v))} /></Row>
        <Row label="会议" hint="秒：开会算专注，要快一点"><NumberInput value={c.get<number>('plugins.lark', 'meetings_every_sec') ?? 120} min={30} max={3600} onChange={(v) => c.set('plugins.lark', 'meetings_every_sec', Math.round(v))} /></Row>
        <Row label="有人 @ 你" hint="分钟"><NumberInput value={c.get<number>('plugins.lark', 'mentions_every_min') ?? 5} min={1} max={60} onChange={(v) => c.set('plugins.lark', 'mentions_every_min', Math.round(v))} /></Row>
      </Section>
      <Section title="限流与排除" hint="超出的信号合并成一条说明，不会丢。排除名单里的群和人：信号不发，查询结果里也看不到。">
        <Row label="每小时最多几条信号"><NumberInput value={c.get<number>('plugins.lark', 'max_per_hour') ?? 30} min={1} max={600} onChange={(v) => c.set('plugins.lark', 'max_per_hour', Math.round(v))} /></Row>
        <Row stack label="不看的群和人" hint="按群名或发送者名字挡，包含就算">
          <List c={c} section="plugins.lark" name="exclude" placeholder="八卦群，某某" mono={false} />
        </Row>
      </Section>
    </Frame>
  );
}

export function ReachSettings() {
  const c = useConfigDraft();
  const toast = useToast();
  const [picker, setPicker] = useState<{ apps: RunningApp[]; error: string | null } | null>(null);
  const list = (key: string) => c.get<string[]>('landing', key) ?? [];
  const add = (key: 'allowed_apps' | 'denied_apps', v: string) => { const cur = list(key); if (!cur.includes(v)) c.set('landing', key, [...cur, v]); };
  const openPicker = async () => {
    try { setPicker(await call('apps.running', null)); } catch (e) { toast({ tone: 'bad', title: '没有拿到列表', detail: (e as Error).message }); }
  };
  const hosts = list('allowed_hosts'), apps = list('allowed_apps');
  return (
    <Frame c={c}>
      <Section title="它可以请求的网站" hint="它提出要发一个网络请求时，只有主机名在这里才会端给你，每一次仍要你单独确认。支持 *.example.com；写 * 表示公网上的任何主机（本机和内网写什么都不会连）。留空就是一律不行。" actions={hosts.includes('*') ? null : <Button small variant="ghost" onClick={() => c.set('landing', 'allowed_hosts', ['*'])}>放开成 *</Button>}>
        <List c={c} section="landing" name="allowed_hosts" placeholder="api.example.com，或 *" />
      </Section>
      <Section title="不许请求的网站" hint="按域名后缀挡，example.com 也挡 a.example.com。这份名单优先于上面的允许名单，写 * 也盖不住。">
        <List c={c} section="landing" name="denied_hosts" placeholder="corp.example.com" />
      </Section>
      <Section title="它可以操作的应用" hint="桌面操作（替你在应用里点按钮、打字）只能对这里列出的应用做，而且每次都要你单独确认、只在你离开时动手。填应用的 bundle id，或 * 表示任何应用。留空就是一律不行。" actions={<Button small variant="ghost" onClick={() => void openPicker()}>从正在运行的应用里选</Button>}>
        <List c={c} section="landing" name="allowed_apps" placeholder="com.apple.calculator，或 *" />
        <div className="mt-3">
          <Row label="你离开多久之后才动手" hint="分钟。桌面操作只在你不在电脑前时做，你一回来它就停手">
            <NumberInput value={c.get<number>('landing', 'takeover_after_min') ?? 3} min={0} max={120} onChange={(v) => c.set('landing', 'takeover_after_min', Math.round(v))} />
          </Row>
        </div>
      </Section>
      <Section title="不许操作的应用" hint="按应用名或 bundle id 挡，优先于允许名单。感知的「不记的应用」（密码管理器、钥匙串、钱包）自动算在里面，写 * 也碰不到。">
        <List c={c} section="landing" name="denied_apps" placeholder="com.apple.finder，或应用名" />
      </Section>
      <Section title="手的网络" hint="手在沙箱里干活。">
        <Row label="允许访问公网" hint="经沙箱代理：公网的 HTTP(S) 能通，本机的 Docker、内网地址、原始 TCP 不通"><Bool c={c} section="hands" name="network_proxy" /></Row>
        <Row stack label="额外放行的本机 socket" hint="比如要让手用 Docker 就填 ~/.docker/run。注意：手连上 Docker 就能挂载任意目录，等于绕开沙箱">
          <List c={c} section="hands" name="allow_unix_sockets" placeholder="~/.docker/run" />
        </Row>
      </Section>
      {picker && (
        <Dialog title="正在运行的应用" wide onClose={() => setPicker(null)}>
          {picker.error ? <Notice tone="warn" title="没有拿到列表">{picker.error}</Notice> : picker.apps.length === 0 ? <div className="py-6 text-center text-sm text-mute">现在没有开着的有界面的应用</div> : (
            <div className="max-h-[60vh] space-y-1.5 overflow-auto">
              {picker.apps.map((a) => (
                <div key={a.bundle} className="flex items-center gap-3 rounded-xl bg-fill/80 px-3.5 py-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-medium text-ink">{a.name}</div>
                    <div className="truncate font-mono text-xs text-mute">{a.bundle}</div>
                  </div>
                  <Button small disabled={apps.includes(a.bundle)} onClick={() => { add('allowed_apps', a.bundle); toast({ tone: 'ok', title: '已加进草稿', detail: '保存后生效' }); }}>允许</Button>
                  <Button small variant="ghost" disabled={list('denied_apps').includes(a.bundle)} onClick={() => { add('denied_apps', a.bundle); toast({ tone: 'ok', title: '已加进不许名单', detail: '保存后生效' }); }}>不许</Button>
                </div>
              ))}
            </div>
          )}
        </Dialog>
      )}
    </Frame>
  );
}

const WEB_STATUS: Record<string, string> = { error: '失败', rejected: '被拒' };

export function WebSettings({ go }: { go: (to: string) => void }) {
  const c = useConfigDraft();
  const w = useQuery('web.get', null, ['wake', 'hands']);
  const [open, setOpen] = useState<string | null>(null);
  const on = !!c.get<boolean>('web', 'enabled');
  const calls = w.data?.calls ?? [];
  return (
    <Frame c={c}>
      <Section title="联网" hint="它想事情和派出去干活时都能上网查：搜索经模型服务自带的搜索，读网页在这台电脑上做。只读网页，不登录、不带你的任何账号；本机和内网地址不连。">
        <Row label="允许联网"><Bool c={c} section="web" name="enabled" /></Row>
        <Row label="每天最多查几次" hint="思考和干活加起来，真发出去的才算">
          <NumberInput value={c.get<number>('web', 'max_calls_per_day') ?? 400} min={1} max={5000} onChange={(v) => c.set('web', 'max_calls_per_day', Math.round(v))} />
        </Row>
      </Section>
      <Section title="不去的网站" hint="按域名挡，example.com 也挡它的子域名。搜索结果里这些网站的来源会被去掉。">
        <List c={c} section="web" name="blocked_domains" placeholder="example.com" />
      </Section>
      <Section
        title={`最近查过什么${w.data ? `（今天 ${w.data.usedToday} / ${w.data.cap}）` : ''}`}
        hint="搜索词和网址由它自己生成，会离开这台电脑，全部记在这里。点一条看结果原文。"
        actions={<Button small variant="ghost" onClick={() => go('activity/web')}>在活动页查看全部</Button>}
      >
        {!on && <div className="mb-2 text-sm text-mute">联网关着：它查不了，下面是以前的记录。</div>}
        {calls.length ? (
          <div className="-mx-2 max-h-80 overflow-auto">
            {calls.slice(0, 30).map((r) => (
              <button key={r.id} type="button" onClick={() => setOpen(r.id)} className="no-drag flex w-full items-baseline gap-3 rounded-lg px-2 py-1.5 text-left text-sm transition-colors duration-150 hover:bg-hover active:bg-press">
                <span className="w-24 shrink-0 tabular-nums text-faint">{clock(r.ts)}</span>
                <span className="w-10 shrink-0 text-mute">{r.by === 'chief' ? '思考' : '干活'}</span>
                <span className="min-w-0 flex-1 truncate text-ink-soft">{r.kind === 'search' ? `搜「${r.input}」` : `读 ${r.input}`}</span>
                <span className="shrink-0 text-xs text-faint">{r.status !== 'ok' ? `${WEB_STATUS[r.status]}${r.why ? `：${r.why.slice(0, 24)}` : ''}` : r.kind === 'search' ? `${r.sources} 个来源` : r.cached ? '缓存' : r.via === 'provider' ? '经服务' : ''}</span>
              </button>
            ))}
          </div>
        ) : <div className="text-sm text-mute">还没有联网记录。</div>}
      </Section>
      {open && <WebRecordDialog id={open} onClose={() => setOpen(null)} />}
    </Frame>
  );
}

function WebRecordDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const shown = useQuery('web.show', { id });
  return (
    <Dialog title="联网记录" wide onClose={onClose}>
      {shown.loading ? <Loading /> : <pre className="selectable max-h-[60vh] overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-ink-soft">{shown.data?.text ?? '找不到这一条'}</pre>}
    </Dialog>
  );
}

// 插件：状态 + 各插件的开关与凭据。邮件（Gmail）的凭据是本机的一个 token 文件
export function PluginSettings() {
  const c = useConfigDraft();
  const p = useQuery('plugins.get', null, ['signal']);
  return (
    <Frame c={c}>
      <Section title="现在的状态" hint="每个插件在不在跑、上次什么时候来过信。状态由插件自己报。">
        <div className="selectable space-y-1 text-sm leading-relaxed text-ink-soft">{(p.data?.lines ?? ['读取中…']).map((line, k) => <div key={k}>{line}</div>)}</div>
      </Section>
      <Section title="邮件（Gmail）" hint="读未读邮件，也能存草稿、发信（发信每一封都要你在收件箱点头）。需要一个 Google OAuth 的 authorized_user JSON（client_id、client_secret、refresh_token），scope：读信 gmail.readonly，存草稿 gmail.compose，发信 gmail.send；文件放本机，路径填在下面。没有凭据时它不会跑。">
        <Row label="邮件插件" hint="打开后每隔几分钟查一次未读；新邮件作为信号告诉它"><Bool c={c} section="plugins.gmail" name="enabled" /></Row>
        <Row label="token 文件" hint="默认 ~/.antevoro/gmail-token.json">
          <TextInput mono className="w-full sm:w-64" value={c.get<string>('plugins.gmail', 'token_file') ?? ''} onChange={(v) => c.set('plugins.gmail', 'token_file', v.trim())} />
        </Row>
        <Row label="每隔几分钟查一次"><NumberInput value={c.get<number>('plugins.gmail', 'poll_every_min') ?? 5} min={1} max={60} onChange={(v) => c.set('plugins.gmail', 'poll_every_min', Math.round(v))} /></Row>
        <Row label="每小时最多几条信号" hint="超出的合并成一条说明，不会丢"><NumberInput value={c.get<number>('plugins.gmail', 'max_per_hour') ?? 30} min={1} max={600} onChange={(v) => c.set('plugins.gmail', 'max_per_hour', Math.round(v))} /></Row>
        <Row stack label="不看的发件人" hint="按名字或地址挡；命中的邮件不进信号，也不出现在它的查询结果里">
          <List c={c} section="plugins.gmail" name="exclude" placeholder="newsletter@example.com" mono={false} />
        </Row>
      </Section>
      <Section title="边界">
        <div className="space-y-2 text-sm leading-relaxed text-ink-soft">
          <div>插件不碰库，也不能自己叫醒它；来信只是一条信号，看不看、做什么由它自己判断。</div>
          <div>插件能做的动作走同一条落地：存草稿算小事，发出去收不回的要你在收件箱点头，哪怕开着「落地不问」也绕不过。</div>
        </div>
      </Section>
    </Frame>
  );
}
