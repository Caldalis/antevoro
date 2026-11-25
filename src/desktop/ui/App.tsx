import { useCallback, useEffect, useRef, useState } from 'react';
import { call, onEvent, onNavigate } from './bridge.ts';
import { dialogOpen, useKeys, useLeaveAsk, useQuery, useRoute } from './hooks.ts';
import { Badge, Button, Dot, Empty, Kbd, Label, Loading, Notice, TextInput } from './components.tsx';
import { Dialog, Toasts, useToast } from './overlays.tsx';
import { Logo, Mark, Wordmark, finishBoot } from './brand.tsx';
import { Composer, TellEcho } from './Composer.tsx';
import { ago, clock, cx, plainDetail } from './format.ts';
import { IconActivity, IconCheckCircle, IconInbox, IconMemory, IconMessage, IconMetrics, IconOverview, IconSettings, IconStop, IconTarget } from './icons.tsx';
import { loadTellHistory, saveTellHistory, tellSummary, type TellEntry, type TellState } from './tell.ts';
import { InboxView } from './views/InboxView.tsx';
import { OverviewView } from './views/OverviewView.tsx';
import { GoalsView } from './views/GoalsView.tsx';
import { ActivityView } from './views/ActivityView.tsx';
import { MemoryView } from './views/MemoryView.tsx';
import { MetricsView } from './views/MetricsView.tsx';
import { SettingsView } from './views/SettingsView.tsx';
import type { Overview, TellResult } from '../api.ts';

// 外框：左边是固定像素宽的侧栏（避免大字号挤压主内容区），右边是页面。
// ⌘K 对它说一句、⌘1–6 切页面、⌘, 开设置。

const PAGES: Array<{ id: string; label: string; Icon: typeof IconInbox }> = [
  { id: 'inbox', label: '收件箱', Icon: IconInbox },
  { id: 'overview', label: '总览', Icon: IconOverview },
  { id: 'goals', label: '目标', Icon: IconTarget },
  { id: 'activity', label: '活动', Icon: IconActivity },
  { id: 'memory', label: '记忆', Icon: IconMemory },
  { id: 'metrics', label: '指标', Icon: IconMetrics },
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
  const [history, setHistory] = useState<TellEntry[]>(() => loadTellHistory());
  const nextTellId = useRef((history.at(-1)?.id ?? 0) + 1);
  const o = overview.data;
  const page = route[0] === 'settings' || PAGES.some((n) => n.id === route[0]) ? route[0]! : 'inbox';

  const latest = history.at(-1);
  const tell: TellState = {
    text: latest?.text ?? '',
    waiting: !!latest?.waiting,
    result: latest?.result ?? null,
    history,
  };

  const echoShown = useRef(false);
  echoShown.current = tellOpen || page === 'overview';

  useEffect(() => { if (!overview.loading) finishBoot(); }, [overview.loading]);
  useEffect(() => { saveTellHistory(history); }, [history]);

  // 等待回音期间监听实时事件，把“正在想”细化成当前阶段
  useEffect(() => {
    if (!tell.waiting) return;
    return onEvent((e) => {
      const hint = e.kind === 'hands' ? '已派出任务，正在处理中…' : e.kind === 'inbox' ? '已整理好结果放进收件箱…' : e.kind === 'wake' ? '正在思考与整理…' : null;
      if (!hint) return;
      setHistory((prev) => prev.map((item, idx) => (idx === prev.length - 1 && item.waiting ? { ...item, liveHint: hint } : item)));
    });
  }, [tell.waiting]);

  useEffect(() => onNavigate((to) => {
    if (!to) return;
    setTellOpen(false);
    setHaltOpen(false);
    go(to);
  }), [go]);

  const openTellWith = useCallback((prefill?: string) => {
    if (prefill !== undefined) setDraft(prefill);
    setTellOpen(true);
  }, []);

  useKeys((e) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
    const key = e.key.toLowerCase();
    if (key === 'k') {
      if (tellOpen) { e.preventDefault(); setTellOpen(false); return; }
      if (dialogOpen()) return;
      e.preventDefault();
      // 已经在总览页时直接聚焦页面上的输入框，避免再套一层相同的弹窗
      if (page === 'overview' && o?.hasData) {
        const inline = document.querySelector<HTMLTextAreaElement>('[data-overview-composer] textarea');
        if (inline) { inline.focus(); return; }
      }
      setTellOpen(true);
      return;
    }
    if (dialogOpen()) return;
    if (key === ',') { e.preventDefault(); go('settings'); return; }
    const target = PAGES[Number(key) - 1];
    if (target) { e.preventDefault(); go(target.id); }
  });

  const say = async (text: string) => {
    const id = nextTellId.current++;
    const entry: TellEntry = { id, text, at: new Date().toISOString(), waiting: true, startedAt: Date.now(), result: null };
    setHistory((prev) => [...prev.slice(-15), entry]);
    let result: TellResult;
    try { result = await call('tell', { text }); } catch (e) { result = { state: 'unknown', why: (e as Error).message }; }
    setHistory((prev) => prev.map((item) => (item.id === id ? { ...item, waiting: false, result, liveHint: undefined } : item)));
    const first = result.state === 'done' ? result.items[0] : undefined;
    if (!echoShown.current) toast({
      tone: result.state === 'done' ? 'ok' : result.state === 'queued' || result.state === 'sent' || result.state === 'deferred' ? 'info' : 'bad',
      title: result.state === 'done' ? '它想完了' : '你说的话有回音了', detail: tellSummary(result),
      ...(first ? { action: { label: '去看', run: () => go(`inbox/${first.id}`) } } : {}),
    });
    overview.reload();
  };

  const clearTellHistory = () => setHistory((prev) => prev.filter((item) => item.waiting));

  const resume = async () => {
    try { const r = await call('resume', null); toast({ tone: r.ok ? 'ok' : r.queued ? 'info' : 'bad', title: r.ok ? '已解除停止' : '没有解除', detail: r.ok ? '它下一次醒来会先看停着期间发生了什么。' : plainDetail(r.detail) }); } catch (e) { toast({ tone: 'bad', title: '没有解除', detail: (e as Error).message }); }
    overview.reload();
  };

  const ready = !!o?.hasData;

  return (
    <div className="flex h-full">
      <aside className="flex w-[224px] shrink-0 flex-col border-r border-line bg-panel">
        <div className="drag h-[44px] shrink-0" />
        <div className="drag flex items-center gap-2.5 px-5 pb-4">
          <Logo className="shrink-0" />
          <Wordmark className="h-[13px] text-ink" />
        </div>
        <div className="px-3">
          <button
            type="button"
            onClick={() => setTellOpen(true)}
            disabled={!ready}
            className="no-drag flex h-9 w-full items-center gap-2 rounded-xl border border-line bg-raise/90 px-3 text-sm text-ink-soft shadow-xs transition-[background-color,border-color,color,transform] duration-150 enabled:hover:border-line-strong enabled:hover:bg-raise enabled:hover:text-ink enabled:active:scale-[0.99] disabled:opacity-45"
          >
            {tell.waiting ? <Dot tone="brand" live /> : <IconMessage size={14} className="shrink-0 text-mute" />}
            <span className="min-w-0 flex-1 truncate text-left">{tell.waiting ? '它在想你说的话' : '对它说一句'}</span>
            <Kbd>⌘K</Kbd>
          </button>
        </div>
        <nav className="mt-3.5 flex-1 space-y-0.5 overflow-auto px-3">
          {!ready && (
            <NavItem label="开始使用" Icon={IconOverview} active={page !== 'settings'} hint="" onClick={() => go('inbox')} count={0} />
          )}
          {PAGES.map((n, k) => (
            <NavItem
              key={n.id}
              label={n.label}
              Icon={n.Icon}
              active={ready && page === n.id}
              disabled={!ready}
              hint={`⌘${k + 1}`}
              onClick={() => go(n.id)}
              count={n.id === 'inbox' ? o?.inbox.open ?? 0 : 0}
            />
          ))}
        </nav>
        <div className="px-3 pb-2.5">
          <NavItem label="设置" Icon={IconSettings} active={page === 'settings'} hint="⌘," onClick={() => go('settings')} count={0} />
        </div>
        <Status o={o} thinking={tell.waiting} onHalt={() => setHaltOpen(true)} onResume={() => void resume()} onGoService={() => go('settings/service')} />
      </aside>

      <main className="flex min-w-0 flex-1 flex-col bg-paper">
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
            <TellEcho state={tell} go={(to) => { setTellOpen(false); go(to); }} onClear={clearTellHistory} />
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
      {/* 预留给后续视图触发快捷对话 */}
      <TellBridge onOpen={openTellWith} />
    </div>
  );
}

// 轻量事件桥：让子视图无需层层透传即可拉起“对它说一句”并预填文本
export function openTell(prefill?: string): void {
  window.dispatchEvent(new CustomEvent('antevoro:tell', { detail: prefill }));
}

function TellBridge({ onOpen }: { onOpen: (prefill?: string) => void }) {
  useEffect(() => {
    const handler = (e: Event) => onOpen((e as CustomEvent<string | undefined>).detail);
    window.addEventListener('antevoro:tell', handler);
    return () => window.removeEventListener('antevoro:tell', handler);
  }, [onOpen]);
  return null;
}

function NavItem({ label, Icon, active, disabled, hint, count, onClick }: {
  label: string; Icon: typeof IconInbox; active: boolean; disabled?: boolean; hint: string; count: number; onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={disabled ? '完成初始设置后开启' : undefined}
      aria-current={active ? 'page' : undefined}
      aria-keyshortcuts={hint ? hint.replace('⌘', 'Meta+') : undefined}
      className={cx(
        'no-drag group flex h-8 w-full items-center gap-2.5 rounded-xl px-2.5 text-left text-sm transition-[background-color,color,box-shadow] duration-150',
        active
          ? 'bg-raise font-medium text-ink shadow-xs ring-1 ring-line'
          : disabled
            ? 'text-faint opacity-60'
            : 'text-ink-soft hover:bg-hover hover:text-ink active:bg-press',
      )}
    >
      <Icon size={15} className={cx('shrink-0 transition-colors', active ? 'text-ink' : 'text-mute group-hover:text-ink-soft')} />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count > 0
        ? <span className="min-w-5 rounded-full bg-accent px-1.5 text-center text-2xs font-semibold leading-5 tabular-nums text-accent-ink">{count}</span>
        : hint && !disabled && <span aria-hidden="true" className="text-2xs text-faint opacity-0 transition-opacity duration-150 group-hover:opacity-100">{hint}</span>}
    </button>
  );
}

function Status({ o, thinking, onHalt, onResume, onGoService }: { o: Overview | null; thinking: boolean; onHalt: () => void; onResume: () => void; onGoService: () => void }) {
  const state = !o ? 'connecting' : o.halt ? 'halted' : !o.daemon.up ? 'down' : o.chief.awake || thinking ? 'awake' : 'running';
  const label = { connecting: '连接中', halted: '已紧急停止', down: '没在运行', awake: o?.chief.awake ? '正在想' : '在听你说的话', running: '运行中' }[state];
  const detail = !o ? '' : o.halt ? `${clock(o.halt.at)} 起` : !o.daemon.up ? '点击前往启动常驻服务' : o.chief.awake ? `${ago(o.chief.lastWake?.ts)}醒的` : o.nextWake ? `下次 ${clock(o.nextWake.at)} 醒` : '有事发生时醒来';
  return (
    <div className="border-t border-line px-3.5 py-3">
      <div className="flex items-center gap-2">
        {state === 'connecting' || state === 'down' ? <Dot hollow /> : <Dot tone={state === 'halted' ? 'bad' : state === 'awake' ? 'brand' : 'ok'} live={state === 'awake'} />}
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink">{label}</span>
        {o?.halt
          ? <Button small onClick={onResume}>解除</Button>
          : o?.hasData && (
            <button type="button" onClick={onHalt} title="紧急停止" className="no-drag inline-flex h-7 items-center gap-1 rounded-lg px-2 text-xs font-medium text-bad transition-colors hover:bg-bad-soft active:scale-[0.98]">
              <IconStop size={13} />停止
            </button>
          )}
      </div>
      {detail && (
        state === 'down'
          ? <button type="button" onClick={onGoService} className="no-drag mt-0.5 block w-full truncate pl-[1.0625rem] text-left text-xs text-warn underline decoration-warn/40 underline-offset-2 transition-colors hover:decoration-warn">{detail}</button>
          : <div className="mt-0.5 truncate pl-[1.0625rem] text-xs text-mute" title={detail}>{detail}</div>
      )}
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
  const secrets = useQuery('secrets.list', null);
  const config = useQuery('config.get', null);
  const service = useQuery('service.get', null);

  const hasSecret = (secrets.data?.length ?? 0) > 0;
  const hasWorkspace = !!config.data?.exists && config.data.workspaces.roots.length > 0;
  const hasService = !!service.data?.installed || !!service.data?.running;

  const steps: Array<{ title: string; body: string; to: string; action: string; done: boolean }> = [
    { title: '填模型密钥', body: '它思考要用模型服务。密钥只存在这台电脑上，界面不会再显示它。', to: 'settings/secrets', action: '去填密钥', done: hasSecret },
    { title: '告诉它在哪里工作', body: '选一个或几个目录作为工作区，它只看、只动这些目录里的仓库。', to: 'settings/workspace', action: '设置工作区', done: hasWorkspace },
    { title: '让它常驻运行', body: '安装后登录就自动运行，意外退出会被重新拉起。', to: 'settings/service', action: '安装并启动', done: hasService },
  ];
  const doneCount = steps.filter((s) => s.done).length;
  const nextIndex = steps.findIndex((s) => !s.done);

  return (
    <div className="flex h-full flex-col">
      <div className="drag h-12 shrink-0" />
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto w-full max-w-xl animate-rise px-8 pb-12 pt-4">
          <Mark className="-ml-5 size-20" />
          <div className="flex items-center gap-3">
            <h1 className="text-2xl font-semibold tracking-tight text-ink">开始使用 Antevoro</h1>
            <Badge tone={doneCount === 3 ? 'ok' : 'neutral'}>已完成 {doneCount} / 3</Badge>
          </div>
          <p className="mt-2 text-base leading-relaxed text-ink-soft">它常驻在这台 Mac 上，盯着你的项目，把准备好的改动、发现和问题放进收件箱等你点头。按顺序完成这三步即可启动：</p>
          <ol className="mt-7 space-y-3">
            {steps.map((s, k) => {
              const isNext = k === nextIndex;
              return (
                <li
                  key={s.to}
                  className={cx(
                    'flex items-center gap-4 rounded-2xl border px-4 py-4 shadow-card transition-colors',
                    isNext ? 'border-brand/40 bg-raise' : 'border-line bg-raise/85',
                  )}
                >
                  {s.done ? (
                    <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-ok-soft text-ok"><IconCheckCircle size={16} /></span>
                  ) : (
                    <span className={cx('flex size-7 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums', isNext ? 'bg-accent text-accent-ink' : 'bg-fill text-ink-soft')}>{k + 1}</span>
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="text-base font-medium text-ink">{s.title}</span>
                      {s.done && <Badge tone="ok">已完成</Badge>}
                    </div>
                    <div className="mt-0.5 text-xs leading-relaxed text-mute">{s.body}</div>
                  </div>
                  <Button variant={isNext ? 'primary' : s.done ? 'ghost' : 'secondary'} onClick={() => go(s.to)}>
                    {s.done ? '调整' : s.action}
                  </Button>
                </li>
              );
            })}
          </ol>
          <p className="selectable mt-6 text-xs text-mute">数据目录：{home}</p>
        </div>
      </div>
    </div>
  );
}
