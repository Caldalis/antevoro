import { useState } from 'react';
import { call } from './bridge.ts';
import { useQuery, useRoute, useTheme } from './hooks.ts';
import { Button, Dialog, Dot, Empty, Loading, Notice, Toasts, useToast } from './components.tsx';
import { TYPE_LABEL, clock, cx, plainDetail } from './format.ts';
import { tellSummary, type TellState } from './tell.ts';
import { InboxView } from './views/InboxView.tsx';
import { OverviewView } from './views/OverviewView.tsx';
import { GoalsView } from './views/GoalsView.tsx';
import { ActivityView } from './views/ActivityView.tsx';
import { MemoryView } from './views/MemoryView.tsx';
import { MetricsView } from './views/MetricsView.tsx';
import { SettingsView } from './views/SettingsView.tsx';
import type { ItemType, TellResult } from '../api.ts';

// 外框：左边导航和它此刻的状态，右边是页面。对它说一句、紧急停止在哪一页都够得着。

const NAV: Array<{ id: string; label: string }> = [
  { id: 'inbox', label: '收件箱' }, { id: 'overview', label: '总览' }, { id: 'goals', label: '目标' },
  { id: 'activity', label: '活动' }, { id: 'memory', label: '记忆' }, { id: 'metrics', label: '指标' }, { id: 'settings', label: '设置' },
];

export function App() {
  return <Toasts><Shell /></Toasts>;
}

function Shell() {
  const [route, go] = useRoute();
  const [theme, setTheme] = useTheme();
  const toast = useToast();
  const overview = useQuery('overview', null, ['inbox', 'wake', 'hands', 'attention', 'halt']);
  const [tellOpen, setTellOpen] = useState(false);
  const [haltOpen, setHaltOpen] = useState(false);
  const [tell, setTell] = useState<TellState>({ text: '', waiting: false, result: null });
  const o = overview.data;
  const page = NAV.some((n) => n.id === route[0]) ? route[0]! : 'inbox';

  const say = async (text: string) => {
    setTell({ text, waiting: true, result: null });
    let result: TellResult;
    try { result = await call('tell', { text }); } catch (e) { result = { state: 'unknown', why: (e as Error).message }; }
    setTell({ text, waiting: false, result });
    toast({ tone: result.state === 'done' ? 'ok' : result.state === 'queued' || result.state === 'sent' || result.state === 'deferred' ? 'info' : 'bad', title: result.state === 'done' ? '它想完了' : '你说的话有回音了', detail: tellSummary(result) });
    overview.reload();
  };
  const resume = async () => {
    try { const r = await call('resume', null); toast({ tone: r.ok ? 'ok' : r.queued ? 'info' : 'bad', title: r.ok ? '已解除停止' : '没有解除', detail: r.ok ? '它下一次醒来会先看停着期间发生了什么。' : plainDetail(r.detail) }); } catch (e) { toast({ tone: 'bad', title: '没有解除', detail: (e as Error).message }); }
    overview.reload();
  };

  return (
    <div className="flex h-full">
      <aside className="flex w-[196px] shrink-0 flex-col border-r border-line bg-panel">
        <div className="drag h-[52px] shrink-0" />
        <div className="px-4 pb-4">
          <div className="text-[15px] font-semibold tracking-tight text-ink">Antevoro</div>
          <div className="mt-1.5 flex items-center gap-1.5 text-[12px] text-mute">
            <Dot tone={!o ? 'neutral' : o.halt ? 'bad' : o.daemon.up ? 'ok' : 'warn'} />
            <span>{!o ? '连接中' : o.halt ? '已紧急停止' : !o.daemon.up ? '没在运行' : o.chief.awake ? '正在想' : tell.waiting ? '在听你说的话' : '运行中'}</span>
          </div>
        </div>
        <nav className="flex-1 space-y-0.5 px-2">
          {NAV.map((n) => (
            <button key={n.id} type="button" onClick={() => go(n.id)} className={cx('no-drag flex h-[30px] w-full items-center rounded-md px-2.5 text-left text-[13px] transition-colors', page === n.id ? 'bg-sunken font-medium text-ink' : 'text-ink-soft hover:bg-sunken')}>
              <span className="flex-1">{n.label}</span>
              {n.id === 'inbox' && o && o.inbox.open > 0 && <span className="rounded-full bg-accent px-1.5 text-[11px] font-semibold leading-[18px] text-accent-ink">{o.inbox.open}</span>}
            </button>
          ))}
        </nav>
        <div className="space-y-2 p-3">
          <Button variant="primary" className="w-full" onClick={() => setTellOpen(true)}>{tell.waiting ? '它在想…' : '对它说一句'}</Button>
          {o?.halt
            ? <Button className="w-full" onClick={() => void resume()}>解除停止</Button>
            : <Button variant="dangerSoft" className="w-full" onClick={() => setHaltOpen(true)}>紧急停止</Button>}
        </div>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col">
        {o && (o.halt || (!o.daemon.up && o.hasData)) && (
          <div className="shrink-0 space-y-2 border-b border-line px-6 py-2.5 pt-3">
            {o.halt && <Notice tone="bad" title="紧急停止中：不唤醒、不派手、不落地" action={<Button small onClick={() => void resume()}>解除</Button>}>{clock(o.halt.at)} 起{o.halt.why ? `：${o.halt.why}` : ''}</Notice>}
            {!o.daemon.up && o.hasData && <Notice tone="warn" title="antevoro 没在运行" action={<Button small onClick={() => go('settings/service')}>去启动</Button>}>现在看到的是它上次留下的数据；同意、撤销这些要等它运行起来才会执行。</Notice>}
          </div>
        )}
        <div className="min-h-0 flex-1">
          {overview.loading && !o ? <Loading />
            : !o ? <Empty title="连不上后台进程">{overview.error}</Empty>
            : !o.hasData && page !== 'settings' ? <Welcome home={o.home} go={go} />
            : page === 'inbox' ? <InboxView selected={route[1] ?? null} onSelect={(id) => go(`inbox/${id}`)} daemonUp={o.daemon.up} halted={!!o.halt} />
            : page === 'overview' ? <OverviewView o={o} go={go} tell={tell} onTell={() => setTellOpen(true)} />
            : page === 'goals' ? <GoalsView />
            : page === 'activity' ? <ActivityView tab={route[1] ?? 'wakes'} detail={route[2] ?? null} go={go} />
            : page === 'memory' ? <MemoryView selected={route[1] ?? null} go={go} />
            : page === 'metrics' ? <MetricsView />
            : <SettingsView section={route[1] ?? 'appearance'} go={go} theme={theme} setTheme={setTheme} />}
        </div>
      </main>

      {tellOpen && <TellDialog state={tell} onSay={(t) => void say(t)} onClose={() => setTellOpen(false)} go={(to) => { setTellOpen(false); go(to); }} daemonUp={!!o?.daemon.up} />}
      {haltOpen && <HaltDialog onClose={() => setHaltOpen(false)} onDone={overview.reload} />}
    </div>
  );
}

function TellDialog({ state, onSay, onClose, go, daemonUp }: { state: TellState; onSay: (text: string) => void; onClose: () => void; go: (to: string) => void; daemonUp: boolean }) {
  const [text, setText] = useState('');
  const r = state.result;
  return (
    <Dialog title="对它说一句" onClose={onClose} footer={<>
      <span className="mr-auto text-[12px] text-mute">{daemonUp ? '说完它会立刻醒来想一次，通常一到几分钟' : 'antevoro 没在运行：话会留着，它启动后看到'}</span>
      <Button onClick={onClose}>{state.waiting ? '不等了' : '关闭'}</Button>
      <Button variant="primary" disabled={!text.trim() || state.waiting} onClick={() => { onSay(text.trim()); setText(''); }}>说</Button>
    </>}>
      <textarea value={text} onChange={(e) => setText(e.target.value)} autoFocus rows={3} placeholder="比如：看看依赖有没有过期的；这周先别动部署脚本" spellCheck={false}
        onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && text.trim() && !state.waiting) { onSay(text.trim()); setText(''); } }}
        className="w-full resize-none rounded-md border border-line-strong bg-paper px-3 py-2 text-[13px] leading-relaxed text-ink placeholder:text-mute focus:border-ink focus:outline-none" />
      {(state.waiting || r) && (
        <div className="mt-4 rounded-lg bg-sunken px-3.5 py-3">
          <div className="selectable text-[12.5px] text-ink">你说：{state.text}</div>
          {state.waiting && <div className="mt-2 text-[12.5px] text-mute">已交给它，在等这次醒来的结果。关掉这个窗口不影响它，有了结果会通知你。</div>}
          {r && <div className="selectable mt-2 whitespace-pre-wrap text-[12.5px] leading-relaxed text-ink-soft">{tellSummary(r)}</div>}
          {r?.state === 'done' && r.items.length > 0 && (
            <div className="mt-2 space-y-1">
              {r.items.map((i) => <button key={i.id} type="button" onClick={() => go(`inbox/${i.id}`)} className="block w-full truncate rounded px-2 py-1 text-left text-[12.5px] text-info hover:bg-paper">[{TYPE_LABEL[i.type as ItemType] ?? i.type}] {i.title}</button>)}
            </div>
          )}
        </div>
      )}
    </Dialog>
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
      <p className="text-[13px] leading-relaxed text-ink-soft">它会马上打断正在想的事、停掉所有在做的手。之后不再醒来、不派手、不落地任何改动，直到你点"解除停止"。已经落地的改动不会被撤回。</p>
      <div className="mt-3 text-[12px] text-mute">为什么停（可以不写）</div>
      <input value={why} onChange={(e) => setWhy(e.target.value)} autoFocus onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) void run(); }} className="mt-1 h-[30px] w-full rounded-md border border-line-strong bg-paper px-2.5 text-[13px] text-ink focus:border-ink focus:outline-none" />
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
      <div className="drag h-[52px] shrink-0" />
      <div className="mx-auto w-full max-w-xl flex-1 overflow-auto px-6 pb-10">
        <h1 className="text-[22px] font-semibold tracking-tight text-ink">开始使用 Antevoro</h1>
        <p className="mt-2 text-[13px] leading-relaxed text-ink-soft">它常驻在这台 Mac 上，盯着你的项目，把准备好的改动、发现和问题放进收件箱等你点头。三步把它跑起来：</p>
        <div className="mt-6 space-y-3">
          {steps.map((s, k) => (
            <div key={s.to} className="flex items-center gap-4 rounded-lg border border-line bg-paper px-4 py-3.5">
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-sunken text-[12px] font-semibold text-ink-soft">{k + 1}</div>
              <div className="min-w-0 flex-1"><div className="text-[13px] font-medium text-ink">{s.title}</div><div className="mt-0.5 text-[12px] leading-relaxed text-mute">{s.body}</div></div>
              <Button onClick={() => go(s.to)}>{s.action}</Button>
            </div>
          ))}
        </div>
        <p className="selectable mt-6 text-[12px] text-mute">数据目录：{home}</p>
      </div>
    </div>
  );
}

