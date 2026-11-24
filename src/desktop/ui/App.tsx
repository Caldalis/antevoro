import { useEffect, useRef, useState } from 'react';
import { call, onNavigate } from './bridge.ts';
import { dialogOpen, useKeys, useLeaveAsk, useQuery, useRoute } from './hooks.ts';
import { Button, Dot, Empty, Kbd, Label, Loading, Notice, TextInput } from './components.tsx';
import { Dialog, Toasts, useToast } from './overlays.tsx';
import { Logo, Mark, Wordmark, finishBoot } from './brand.tsx';
import { Composer, TellEcho } from './Composer.tsx';
import { ago, clock, cx, plainDetail } from './format.ts';
import { tellSummary, type TellState } from './tell.ts';
import { InboxView } from './views/InboxView.tsx';
import { OverviewView } from './views/OverviewView.tsx';
import { GoalsView } from './views/GoalsView.tsx';
import { ActivityView } from './views/ActivityView.tsx';
import { MemoryView } from './views/MemoryView.tsx';
import { MetricsView } from './views/MetricsView.tsx';
import { SettingsView } from './views/SettingsView.tsx';
import type { Overview, TellResult } from '../api.ts';

// 外框：左边是标志、说话的入口、导航和它此刻的状态，右边是页面。
// 对它说一句（⌘K）、紧急停止在哪一页都够得着；⌘1–6 切页面，⌘, 开设置。

const PAGES: Array<{ id: string; label: string }> = [
  { id: 'inbox', label: '收件箱' }, { id: 'overview', label: '总览' }, { id: 'goals', label: '目标' },
  { id: 'activity', label: '活动' }, { id: 'memory', label: '记忆' }, { id: 'metrics', label: '指标' },
];

export function App() {
  return <Toasts><Shell /></Toasts>;
}

function Shell() {
  const [route, go] = useRoute();
  const toast = useToast();
  const leaving = useLeaveAsk();
  const overview = useQuery('overview', null, ['inbox', 'wake', 'hands', 'attention', 'halt']);
  const [tellOpen, setTellOpen] = useState(false);
  const [haltOpen, setHaltOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [tell, setTell] = useState<TellState>({ text: '', waiting: false, result: null });
  const o = overview.data;
  const page = route[0] === 'settings' || PAGES.some((n) => n.id === route[0]) ? route[0]! : 'inbox';

  // 回音已经摆在眼前的时候（说话的对话框开着，或正在总览页）就不再弹提示
  const echoShown = useRef(false);
  echoShown.current = tellOpen || page === 'overview';

  // 第一份数据到了（或确定拿不到了），启动画面就可以让开
  useEffect(() => { if (!overview.loading) finishBoot(); }, [overview.loading]);

  // 菜单栏或命令行唤起桌面端时切到目标页面
  useEffect(() => onNavigate((to) => {
    if (!to) return;
    setTellOpen(false);
    setHaltOpen(false);
    go(to);
  }), [go]);

  useKeys((e) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
    const key = e.key.toLowerCase();
    if (key === 'k') {
      if (tellOpen) { e.preventDefault(); setTellOpen(false); return; }
      if (dialogOpen()) return;
      e.preventDefault(); setTellOpen(true); return;
    }
    if (dialogOpen()) return;
    if (key === ',') { e.preventDefault(); go('settings'); return; }
    const target = PAGES[Number(key) - 1];
    if (target) { e.preventDefault(); go(target.id); }
  });

  const say = async (text: string) => {
    setTell({ text, waiting: true, result: null });
    let result: TellResult;
    try { result = await call('tell', { text }); } catch (e) { result = { state: 'unknown', why: (e as Error).message }; }
    setTell({ text, waiting: false, result });
    const first = result.state === 'done' ? result.items[0] : undefined;
    if (!echoShown.current) toast({
      tone: result.state === 'done' ? 'ok' : result.state === 'queued' || result.state === 'sent' || result.state === 'deferred' ? 'info' : 'bad',
      title: result.state === 'done' ? '它想完了' : '你说的话有回音了', detail: tellSummary(result),
      ...(first ? { action: { label: '去看', run: () => go(`inbox/${first.id}`) } } : {}),
    });
    overview.reload();
  };
  const resume = async () => {
    try { const r = await call('resume', null); toast({ tone: r.ok ? 'ok' : r.queued ? 'info' : 'bad', title: r.ok ? '已解除停止' : '没有解除', detail: r.ok ? '它下一次醒来会先看停着期间发生了什么。' : plainDetail(r.detail) }); } catch (e) { toast({ tone: 'bad', title: '没有解除', detail: (e as Error).message }); }
    overview.reload();
  };

  return (
    <div className="flex h-full">
      <aside className="flex w-58 shrink-0 flex-col border-r border-line bg-panel">
        {/* 左上角留给红绿灯，标志在它下面一行 */}
        <div className="drag h-[46px] shrink-0" />
        <div className="drag flex items-center gap-2 px-6 pb-4">
          <Logo className="h-5 w-auto shrink-0" />
          <Wordmark className="h-[13px] text-ink" />
        </div>
        <div className="px-3">
          <button type="button" onClick={() => setTellOpen(true)} className="no-drag flex h-9 w-full items-center gap-2 rounded-lg bg-fill px-3 text-sm text-ink-soft transition-[background-color,color,transform] duration-150 hover:bg-press hover:text-ink active:scale-[0.99]">
            <span className="min-w-0 flex-1 truncate text-left">{tell.waiting ? '它在想你说的话' : '对它说一句'}</span>
            <Kbd>⌘K</Kbd>
          </button>
        </div>
        <nav className="mt-4 flex-1 space-y-0.5 overflow-auto px-3">
          {PAGES.map((n, k) => (
            <NavItem key={n.id} label={n.label} active={page === n.id} hint={`⌘${k + 1}`} onClick={() => go(n.id)} count={n.id === 'inbox' ? o?.inbox.open ?? 0 : 0} />
          ))}
        </nav>
        <div className="px-3 pb-3">
          <NavItem label="设置" active={page === 'settings'} hint="⌘," onClick={() => go('settings')} count={0} />
        </div>
        <Status o={o} thinking={tell.waiting} onHalt={() => setHaltOpen(true)} onResume={() => void resume()} />
      </aside>

      <main className="flex min-w-0 flex-1 flex-col">
        {o && (o.halt || (!o.daemon.up && o.hasData)) && (
          <div className="shrink-0 space-y-2 px-6 pt-3">
            {o.halt && <Notice tone="bad" title="紧急停止中：不唤醒、不派手、不落地" action={<Button small onClick={() => void resume()}>解除</Button>}>{clock(o.halt.at)} 起{o.halt.why ? `：${o.halt.why}` : ''}</Notice>}
            {!o.daemon.up && o.hasData && <Notice tone="warn" title="antevoro 没在运行" action={<Button small onClick={() => go('settings/service')}>去启动</Button>}>现在看到的是它上次留下的数据；同意、撤销这些要等它运行起来才会执行。</Notice>}
          </div>
        )}
        <div className="min-h-0 flex-1">
          {overview.loading && !o ? <Loading />
            : !o ? <Empty title="连不上后台进程" action={<Button onClick={overview.reload}>再试一次</Button>}>{overview.error}</Empty>
            : !o.hasData && page !== 'settings' ? <Welcome home={o.home} go={go} />
            : page === 'inbox' ? <InboxView selected={route[1] ?? null} action={route[2] ?? null} onSelect={(id) => go(id ? `inbox/${id}` : 'inbox')} daemonUp={o.daemon.up} halted={!!o.halt} />
            : page === 'overview' ? <OverviewView o={o} go={go} tell={tell} draft={draft} setDraft={setDraft} onSay={(t) => void say(t)} />
            : page === 'goals' ? <GoalsView />
            : page === 'activity' ? <ActivityView tab={route[1] ?? 'wakes'} detail={route[2] ?? null} go={go} />
            : page === 'memory' ? <MemoryView selected={route[1] ?? null} go={go} />
            : page === 'metrics' ? <MetricsView />
            : <SettingsView section={route[1] ?? 'appearance'} go={go} />}
        </div>
      </main>

      {tellOpen && (
        <Dialog top title="对它说一句" onClose={() => setTellOpen(false)}>
          <div className="space-y-4 pb-1">
            <TellEcho state={tell} go={(to) => { setTellOpen(false); go(to); }} />
            <Composer flat autoFocus draft={draft} setDraft={setDraft} onSay={(t) => void say(t)} waiting={tell.waiting} daemonUp={!!o?.daemon.up} />
          </div>
        </Dialog>
      )}
      {haltOpen && <HaltDialog onClose={() => setHaltOpen(false)} onDone={overview.reload} />}
      {leaving.pending !== null && (
        <Dialog title="还有改动没保存" onClose={leaving.stay} footer={<><Button onClick={leaving.stay}>继续编辑</Button><Button variant="danger" onClick={leaving.leave}>放弃改动</Button></>}>
          <p className="text-base leading-relaxed text-ink-soft">这一页改过的内容还没保存。现在离开，这些改动就没了。</p>
        </Dialog>
      )}
    </div>
  );
}

function NavItem({ label, active, hint, count, onClick }: { label: string; active: boolean; hint: string; count: number; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} aria-current={active ? 'page' : undefined} aria-keyshortcuts={hint.replace('⌘', 'Meta+')} className={cx('no-drag group flex h-8 w-full items-center rounded-lg px-3 text-left text-sm transition-colors duration-150', active ? 'bg-fill font-medium text-ink' : 'text-ink-soft hover:bg-hover hover:text-ink active:bg-press')}>
      <span className="flex-1">{label}</span>
      {count > 0
        ? <span className="min-w-5 rounded-full bg-accent px-1.5 text-center text-2xs font-semibold leading-5 tabular-nums text-accent-ink">{count}</span>
        : <span aria-hidden="true" className="text-2xs text-faint opacity-0 transition-opacity duration-150 group-hover:opacity-100">{hint}</span>}
    </button>
  );
}

// 侧栏底部：它此刻的状态，一句话说清；紧急停止和解除也在这里
function Status({ o, thinking, onHalt, onResume }: { o: Overview | null; thinking: boolean; onHalt: () => void; onResume: () => void }) {
  const state = !o ? 'connecting' : o.halt ? 'halted' : !o.daemon.up ? 'down' : o.chief.awake || thinking ? 'awake' : 'running';
  const label = { connecting: '连接中', halted: '已紧急停止', down: '没在运行', awake: o?.chief.awake ? '正在想' : '在听你说的话', running: '运行中' }[state];
  const detail = !o ? '' : o.halt ? `${clock(o.halt.at)} 起` : !o.daemon.up ? '到 设置 → 运行 里启动' : o.chief.awake ? `${ago(o.chief.lastWake?.ts)}醒的` : o.nextWake ? `下次 ${clock(o.nextWake.at)} 醒` : '有事发生时醒来';
  return (
    <div className="border-t border-line px-4 py-3">
      <div className="flex items-center gap-2.5">
        {state === 'connecting' || state === 'down' ? <Dot hollow /> : <Dot tone={state === 'halted' ? 'bad' : state === 'awake' ? 'brand' : 'ok'} live={state === 'awake'} />}
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink">{label}</span>
        {o?.halt
          ? <Button small onClick={onResume}>解除</Button>
          : o?.hasData && <Button small variant="dangerSoft" className="-mr-1.5" onClick={onHalt}>紧急停止</Button>}
      </div>
      {detail && <div className="mt-0.5 truncate pl-[1.0625rem] text-xs text-mute" title={detail}>{detail}</div>}
    </div>
  );
}

function HaltDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [why, setWhy] = useState('');
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const r = await call('halt', { why: why.trim() });
      toast({ tone: r.ok ? 'ok' : r.queued ? 'info' : 'bad', title: r.ok ? '已紧急停止' : r.queued ? '已排队' : '没有停下', detail: r.ok ? '不再醒来、不派手、不落地，直到你解除。' : plainDetail(r.detail) });
      if (r.ok || r.queued) onClose();
    } catch (e) { toast({ tone: 'bad', title: '没有停下', detail: (e as Error).message }); }
    setBusy(false);
    onDone();
  };
  return (
    <Dialog title="紧急停止" onClose={onClose} footer={<><Button onClick={onClose}>取消</Button><Button variant="danger" busy={busy} onClick={() => void run()}>立刻停止</Button></>}>
      <p className="text-base leading-relaxed text-ink-soft">它会马上打断正在想的事、停掉所有在做的手。之后不再醒来、不派手、不落地任何改动，直到你解除。已经落地的改动不会被撤回。</p>
      <Label className="mt-4">为什么停（可以不写）</Label>
      <TextInput value={why} onChange={setWhy} onEnter={() => void run()} autoFocus className="mt-1.5 w-full" />
    </Dialog>
  );
}

function Welcome({ home, go }: { home: string; go: (to: string) => void }) {
  const steps: Array<{ title: string; body: string; to: string; action: string }> = [
    { title: '填模型密钥', body: '它思考要用模型服务。密钥只存在这台电脑上，界面不会再显示它。', to: 'settings/secrets', action: '去填密钥' },
    { title: '告诉它在哪里工作', body: '选一个或几个目录作为工作区，它只看、只动这些目录里的仓库。', to: 'settings/workspace', action: '设置工作区' },
    { title: '让它常驻运行', body: '安装后登录就自动运行，意外退出会被重新拉起。', to: 'settings/service', action: '安装并启动' },
  ];
  return (
    <div className="flex h-full flex-col">
      <div className="drag h-12 shrink-0" />
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto w-full max-w-xl animate-rise px-8 pb-12">
          <Mark className="-ml-6 size-24" />
          <h1 className="text-2xl font-semibold tracking-tight text-ink">开始使用 Antevoro</h1>
          <p className="mt-2 text-base leading-relaxed text-ink-soft">它常驻在这台 Mac 上，盯着你的项目，把准备好的改动、发现和问题放进收件箱等你点头。三步把它跑起来：</p>
          <ol className="mt-7 space-y-2.5">
            {steps.map((s, k) => (
              <li key={s.to} className="flex items-center gap-4 rounded-xl border border-line bg-raise px-4 py-3.5">
                <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-fill text-xs font-semibold tabular-nums text-ink-soft">{k + 1}</span>
                <div className="min-w-0 flex-1"><div className="text-base font-medium text-ink">{s.title}</div><div className="mt-0.5 text-xs leading-relaxed text-mute">{s.body}</div></div>
                <Button onClick={() => go(s.to)}>{s.action}</Button>
              </li>
            ))}
          </ol>
          <p className="selectable mt-6 text-xs text-mute">数据目录：{home}</p>
        </div>
      </div>
    </div>
  );
}
