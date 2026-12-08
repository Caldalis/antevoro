import { useCallback, useEffect, useRef, useState } from 'react';
import { call, onEvent, onNavigate } from './bridge.ts';
import { dialogOpen, useKeys, useLeaveAsk, useQuery, useRoute } from './hooks.ts';
import { Badge, Button, Dot, Empty, Kbd, Label, Loading, Notice, TextInput } from './components.tsx';
import { Dialog, Toasts, useToast } from './overlays.tsx';
import { Logo, Mark, Wordmark, finishBoot } from './brand.tsx';
import { Composer, TellEcho } from './Composer.tsx';
import { ago, clock, cx, plainDetail } from './format.ts';
import { useLang, useT } from './i18n/index.ts';
import { IconActivity, IconCheckCircle, IconInbox, IconMemory, IconMessage, IconMetrics, IconOverview, IconSettings, IconTarget } from './icons.tsx';
import { loadTellHistory, saveTellHistory, tellSummary, type LiveHintKind, type TellEntry, type TellState } from './tell.ts';
import { InboxView } from './views/InboxView.tsx';
import { OverviewView } from './views/OverviewView.tsx';
import { GoalsView } from './views/GoalsView.tsx';
import { ActivityView } from './views/ActivityView.tsx';
import { MemoryView } from './views/MemoryView.tsx';
import { MetricsView } from './views/MetricsView.tsx';
import { SettingsView } from './views/SettingsView.tsx';
import { UpdateBanner } from './UpdateBanner.tsx';
import { useUpdate } from './update.ts';
import type { Overview, TellResult } from '../api.ts';

type PageId = 'inbox' | 'overview' | 'goals' | 'activity' | 'memory' | 'metrics';
const PAGES: Array<{ id: PageId; Icon: typeof IconInbox }> = [
  { id: 'inbox', Icon: IconInbox },
  { id: 'overview', Icon: IconOverview },
  { id: 'goals', Icon: IconTarget },
  { id: 'activity', Icon: IconActivity },
  { id: 'memory', Icon: IconMemory },
  { id: 'metrics', Icon: IconMetrics },
];

export function App() {
  return <Toasts><Shell /></Toasts>;
}

function Shell() {
  const [route, go] = useRoute();
  const toast = useToast();
  const leaving = useLeaveAsk();
  const lang = useLang();
  const t = useT();
  const overview = useQuery('overview', null, ['inbox', 'wake', 'hands', 'attention', 'halt']);
  const update = useUpdate();
  const [restartingDaemon, setRestartingDaemon] = useState(false);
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

  useEffect(() => {
    if (!tell.waiting) return;
    return onEvent((e) => {
      const hint: LiveHintKind | null = e.kind === 'hands' ? 'hands' : e.kind === 'inbox' ? 'inbox' : e.kind === 'wake' ? 'wake' : null;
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
      title: result.state === 'done' ? t.shell.toastDone : t.shell.toastEcho, detail: tellSummary(result, lang),
      ...(first ? { action: { label: t.shell.goCheck, run: () => go(`inbox/${first.id}`) } } : {}),
    });
    overview.reload();
  };

  const clearTellHistory = () => setHistory((prev) => prev.filter((item) => item.waiting));

  const resume = async () => {
    try {
      const r = await call('resume', null);
      toast({ tone: r.ok ? 'ok' : r.queued ? 'info' : 'bad', title: r.ok ? t.shell.resumed : t.shell.resumeFailed, detail: r.ok ? t.shell.resumedDetail : plainDetail(r.detail, lang) });
    } catch (e) { toast({ tone: 'bad', title: t.shell.resumeFailed, detail: (e as Error).message }); }
    overview.reload();
  };

  const restartDaemon = async () => {
    setRestartingDaemon(true);
    try {
      const svc = await call('service.get', null);
      if (!svc.installed) { go('settings/service'); return; }
      const r = await call('service.do', { action: 'restart' });
      toast({ tone: r.ok ? 'ok' : 'bad', title: r.ok ? t.update.restartDaemonOk : t.update.restartDaemonFail, detail: r.detail });
      setTimeout(overview.reload, 1500);
    } catch (e) {
      toast({ tone: 'bad', title: t.update.restartDaemonFail, detail: (e as Error).message });
    } finally {
      setRestartingDaemon(false);
    }
  };

  const ready = !!o?.hasData;
  const daemonMismatch = !!o && o.daemon.up && o.daemon.version !== o.appVersion;
  const showUpdateBanner = !!update?.bannerVisible;
  const showBanners = (!!o && (!!o.halt || (!o.daemon.up && o.hasData) || daemonMismatch)) || showUpdateBanner;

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
            <span className="min-w-0 flex-1 truncate text-left">{tell.waiting ? t.shell.thinkingAboutInput : t.shell.saySomething}</span>
            <Kbd>⌘K</Kbd>
          </button>
        </div>
        <nav className="mt-3.5 flex-1 space-y-0.5 overflow-auto px-3">
          {!ready && (
            <NavItem label={t.nav.getStarted} Icon={IconOverview} active={page !== 'settings'} hint="" onClick={() => go('inbox')} count={0} />
          )}
          {PAGES.map((n, k) => (
            <NavItem
              key={n.id}
              label={t.nav[n.id]}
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
          <NavItem label={t.nav.settings} Icon={IconSettings} active={page === 'settings'} hint="⌘," onClick={() => go('settings')} count={0} />
        </div>
        <Status o={o} thinking={tell.waiting} onHalt={() => setHaltOpen(true)} onResume={() => void resume()} onGoService={() => go('settings/service')} />
      </aside>

      <main className="flex min-w-0 flex-1 flex-col bg-paper">
        {showBanners && (
          <div className="shrink-0 space-y-2 px-6 pt-3">
            {o?.halt && <Notice tone="bad" title={t.shell.haltedBannerTitle} action={<Button small onClick={() => void resume()}>{t.shell.resumeBtn}</Button>}>{t.shell.haltedSince(clock(o.halt.at, lang), o.halt.why)}</Notice>}
            {o && !o.daemon.up && o.hasData && <Notice tone="warn" title={t.shell.downBannerTitle} action={<Button small onClick={() => go('settings/service')}>{t.shell.goStart}</Button>}>{t.shell.downBannerBody}</Notice>}
            {daemonMismatch && o && (
              <Notice tone="warn" title={t.update.daemonMismatchTitle(o.appVersion, o.daemon.version)} action={<Button small variant="primary" busy={restartingDaemon} onClick={() => void restartDaemon()}>{t.update.restartDaemonBtn}</Button>}>
                {t.update.daemonMismatchBody}
              </Notice>
            )}
            <UpdateBanner go={go} />
          </div>
        )}
        <div className="min-h-0 flex-1">
          {overview.loading && !o ? <Loading />
            : !o ? <Empty title={t.shell.bridgeErrorTitle} action={<Button onClick={overview.reload}>{t.common.retry}</Button>}>{overview.error}</Empty>
            : !o.hasData && page !== 'settings' ? <Welcome home={o.home} go={go} />
            : page === 'inbox' ? <InboxView selected={route[1] ?? null} action={route[2] ?? null} onSelect={(id) => go(id ? `inbox/${id}` : 'inbox')} daemonUp={o.daemon.up} halted={!!o.halt} />
            : page === 'overview' ? <OverviewView o={o} go={go} tell={tell} draft={draft} setDraft={setDraft} onSay={(text) => void say(text)} />
            : page === 'goals' ? <GoalsView />
            : page === 'activity' ? <ActivityView tab={route[1] ?? 'wakes'} detail={route[2] ?? null} go={go} />
            : page === 'memory' ? <MemoryView selected={route[1] ?? null} go={go} />
            : page === 'metrics' ? <MetricsView />
            : <SettingsView section={route[1] ?? 'appearance'} sub={route[2] ?? null} go={go} />}
        </div>
      </main>

      {tellOpen && (
        <Dialog top title={t.shell.saySomething} onClose={() => setTellOpen(false)}>
          <div className="space-y-4 pb-1">
            <TellEcho state={tell} go={(to) => { setTellOpen(false); go(to); }} onClear={clearTellHistory} />
            <Composer flat autoFocus draft={draft} setDraft={setDraft} onSay={(text) => void say(text)} waiting={tell.waiting} daemonUp={!!o?.daemon.up} />
          </div>
        </Dialog>
      )}
      {haltOpen && <HaltDialog onClose={() => setHaltOpen(false)} onDone={overview.reload} />}
      {leaving.pending !== null && (
        <Dialog title={t.shell.unsavedTitle} onClose={leaving.stay} footer={<><Button onClick={leaving.stay}>{t.shell.keepEditing}</Button><Button variant="danger" onClick={leaving.leave}>{t.shell.discardChanges}</Button></>}>
          <p className="text-base leading-relaxed text-ink-soft">{t.shell.unsavedBody}</p>
        </Dialog>
      )}
      <TellBridge onOpen={openTellWith} />
    </div>
  );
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
  const t = useT();
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={disabled ? t.nav.finishSetupFirst : undefined}
      aria-current={active ? 'page' : undefined}
      aria-keyshortcuts={hint ? hint.replace('⌘', 'Meta+') : undefined}
      className={cx(
        'no-drag group relative flex h-8 w-full items-center gap-2.5 rounded-xl pl-3 pr-2.5 text-left text-sm transition-[background-color,color,box-shadow] duration-150',
        active
          ? 'bg-raise font-medium text-ink shadow-xs ring-1 ring-line'
          : disabled
            ? 'text-faint opacity-60'
            : 'text-ink-soft hover:bg-hover hover:text-ink active:bg-press',
      )}
    >
      {active && <span aria-hidden="true" className="absolute left-1 top-1/2 h-3.5 w-[2.5px] -translate-y-1/2 rounded-full bg-accent" />}
      <Icon size={16} className={cx('shrink-0 transition-colors', active ? 'text-ink' : 'text-mute/90 group-hover:text-ink-soft')} />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {count > 0
        ? <span className="min-w-5 rounded-full bg-accent px-1.5 text-center text-2xs font-semibold leading-5 tabular-nums text-accent-ink">{count}</span>
        : hint && !disabled && <span aria-hidden="true" className="text-2xs text-faint opacity-0 transition-opacity duration-150 group-hover:opacity-100">{hint}</span>}
    </button>
  );
}

function Status({ o, thinking, onHalt, onResume, onGoService }: { o: Overview | null; thinking: boolean; onHalt: () => void; onResume: () => void; onGoService: () => void }) {
  const lang = useLang();
  const s = useT().shell;
  const st = s.status;
  const state = !o ? 'connecting' : o.halt ? 'halted' : !o.daemon.up ? 'down' : o.chief.awake || thinking ? 'awake' : 'running';
  const label = { connecting: st.connecting, halted: st.halted, down: st.down, awake: o?.chief.awake ? st.awake : st.listening, running: st.running }[state];
  const detail = !o ? '' : o.halt ? st.since(clock(o.halt.at, lang)) : !o.daemon.up ? st.clickToStart : o.chief.awake ? st.wokeAgo(ago(o.chief.lastWake?.ts, lang)) : o.nextWake ? st.nextWake(clock(o.nextWake.at, lang)) : st.wakesOnEvents;
  return (
    <div className="border-t border-line px-3.5 py-3">
      <div className="flex items-center gap-2">
        {state === 'connecting' || state === 'down' ? <Dot hollow /> : <Dot tone={state === 'halted' ? 'bad' : state === 'awake' ? 'brand' : 'ok'} live={state === 'awake'} />}
        <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink">{label}</span>
        {o?.halt
          ? <Button small onClick={onResume}>{s.resumeBtn}</Button>
          : o?.hasData && <Button small variant="dangerSoft" className="-mr-1.5" onClick={onHalt}>{st.emergencyStop}</Button>}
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
  const lang = useLang();
  const t = useT();
  const hd = t.shell.haltDialog;
  const [why, setWhy] = useState('');
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const r = await call('halt', { why: why.trim() });
      toast({ tone: r.ok ? 'ok' : r.queued ? 'info' : 'bad', title: r.ok ? hd.doneTitle : r.queued ? t.common.queued : hd.failedTitle, detail: r.ok ? hd.doneDetail : plainDetail(r.detail, lang) });
      if (r.ok || r.queued) onClose();
    } catch (e) { toast({ tone: 'bad', title: hd.failedTitle, detail: (e as Error).message }); }
    setBusy(false);
    onDone();
  };
  return (
    <Dialog title={hd.title} onClose={onClose} footer={<><Button onClick={onClose}>{t.common.cancel}</Button><Button variant="danger" busy={busy} onClick={() => void run()}>{hd.confirm}</Button></>}>
      <p className="text-base leading-relaxed text-ink-soft">{hd.body}</p>
      <Label className="mt-4">{hd.whyLabel}</Label>
      <TextInput value={why} onChange={setWhy} onEnter={() => void run()} autoFocus className="mt-1.5 w-full" />
    </Dialog>
  );
}

function Welcome({ home, go }: { home: string; go: (to: string) => void }) {
  const w = useT().welcome;
  const secrets = useQuery('secrets.list', null);
  const config = useQuery('config.get', null);
  const service = useQuery('service.get', null);

  const hasSecret = (secrets.data?.length ?? 0) > 0;
  const hasWorkspace = !!config.data?.exists && config.data.workspaces.roots.length > 0;
  const hasService = !!service.data?.installed || !!service.data?.running;

  const steps: Array<{ title: string; body: string; to: string; action: string; done: boolean }> = [
    { title: w.steps.secretTitle, body: w.steps.secretBody, to: 'settings/secrets', action: w.steps.secretAction, done: hasSecret },
    { title: w.steps.workspaceTitle, body: w.steps.workspaceBody, to: 'settings/workspace', action: w.steps.workspaceAction, done: hasWorkspace },
    { title: w.steps.serviceTitle, body: w.steps.serviceBody, to: 'settings/service', action: w.steps.serviceAction, done: hasService },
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
            <h1 className="text-2xl font-semibold tracking-tight text-ink">{w.title}</h1>
            <Badge tone={doneCount === 3 ? 'ok' : 'neutral'}>{w.progress(doneCount)}</Badge>
          </div>
          <p className="mt-2 text-base leading-relaxed text-ink-soft">{w.intro}</p>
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
                      {s.done && <Badge tone="ok">{w.doneBadge}</Badge>}
                    </div>
                    <div className="mt-0.5 text-xs leading-relaxed text-mute">{s.body}</div>
                  </div>
                  <Button variant={isNext ? 'primary' : s.done ? 'ghost' : 'secondary'} onClick={() => go(s.to)}>
                    {s.done ? w.adjustBtn : s.action}
                  </Button>
                </li>
              );
            })}
          </ol>
          <p className="selectable mt-6 text-xs text-mute">{w.dataDir(home)}</p>
        </div>
      </div>
    </div>
  );
}
