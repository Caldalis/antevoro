import { useEffect, useMemo, useRef, useState } from 'react';
import { call } from '../bridge.ts';
import { dialogOpen, typing, useKeys, useQuery } from '../hooks.ts';
import { Badge, Button, Dot, Empty, Kbd, Label, Loading, Notice, PageHeader, Tabs, TextInput } from '../components.tsx';
import { Dialog, useToast } from '../overlays.tsx';
import { CAPABILITY_LABEL, R_LABEL, TYPE_LABEL, ago, badgeLabels, clock, cx, plainDetail, plainHints, reactionLabel, seconds } from '../format.ts';
import type { DiffData, ItemView } from '../../api.ts';

// 收件箱：左边是等你的条目，右边是这一条的全貌和能做的反应。
// 反应只在 antevoro 运行时执行；不可撤销的动作要先看全貌、再单独确认一次。
// 键盘：↑↓（或 J K）换一条，⌘↵ 做这一条的主要动作。处理完一条自动跳到下一条。

type Tab = 'open' | 'recent';
const reported = new Set<string>();   // 这次打开界面以来已经记过"看到了"的条目
const NEEDS_YOU = new Set(['decide', 'question']);   // 要你拿主意的；其余是给你看的

export function InboxView({ selected, action, onSelect, daemonUp, halted }: { selected: string | null; action?: string | null; onSelect: (id: string | null) => void; daemonUp: boolean; halted: boolean }) {
  const q = useQuery('inbox.list', null, ['inbox']);
  const open = q.data?.open ?? [];
  const recent = q.data?.recent ?? [];
  // 在哪一栏跟着选中的条目走（从提示点过来看刚处理的那条，会自己切到"处理过的"）；手动点了栏目则听你的
  const [manual, setManual] = useState<Tab | null>(null);
  useEffect(() => { setManual(null); }, [selected]);
  const inRecent = !!selected && recent.some((i) => i.id === selected) && !open.some((i) => i.id === selected);
  const tab: Tab = manual ?? (inRecent ? 'recent' : 'open');
  const list = tab === 'open' ? open : recent;
  const waiting = open.filter((i) => i.status === 'published').length;
  const firstHeld = open.findIndex((i) => i.status === 'held');
  const current = list.find((i) => i.id === selected) ?? list[0] ?? null;
  const pickTab = (t: Tab) => { setManual(t); const first = (t === 'open' ? open : recent)[0]; if (first) onSelect(first.id); };

  // 列表里的标题都在眼前了：和 antevoro inbox 一样记为看到
  useEffect(() => {
    if (tab !== 'open' || !document.hasFocus()) return;
    const fresh = open.map((i) => i.id).filter((id) => !reported.has(id));
    if (!fresh.length) return;
    fresh.forEach((id) => reported.add(id));
    void call('inbox.seen', { ids: fresh }).catch(() => {});
  }, [tab, open]);

  useKeys((e) => {
    if (dialogOpen() || typing(e) || e.metaKey || e.ctrlKey || e.altKey || !list.length) return;
    const step = e.key === 'ArrowDown' || e.key === 'j' ? 1 : e.key === 'ArrowUp' || e.key === 'k' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const at = list.findIndex((i) => i.id === current?.id);
    const next = list[Math.max(0, Math.min(list.length - 1, at + step))];
    if (next) onSelect(next.id);
  });

  // 这一条处理完了：接着看它后面那条；后面没有了就回到空的收件箱
  const moveOn = (id: string) => {
    const at = open.findIndex((i) => i.id === id);
    const next = open[at + 1] ?? open[at - 1] ?? null;
    onSelect(next ? next.id : null);
  };

  return (
    <div className="flex h-full flex-col">
      <PageHeader title="收件箱">
        <Tabs value={tab} onChange={pickTab} options={[{ value: 'open', label: '等你处理', count: waiting }, { value: 'recent', label: '处理过的' }]} />
      </PageHeader>
      {q.loading && !q.data ? <Loading /> : q.error && !q.data ? <Empty title="读不到收件箱" action={<Button onClick={q.reload}>再试一次</Button>}>{q.error}</Empty> : !list.length ? (
        tab === 'open'
          ? <Empty title="没有等你的事">它准备好了什么、发现了什么、有什么要问你，都会出现在这里。</Empty>
          : <Empty title="还没有处理过的条目" />
      ) : (
        <div className="flex min-h-0 flex-1">
          <div className="w-84 shrink-0 space-y-0.5 overflow-auto border-r border-line p-2">
            {list.map((i, k) => (
              <div key={i.id}>
                {tab === 'open' && k === firstHeld && <div className="px-3 pb-1.5 pt-4 text-2xs text-faint">你说过以后再说的 {open.length - firstHeld} 条，到时间会放回来</div>}
                <ListRow item={i} active={i.id === current?.id} onClick={() => onSelect(i.id)} />
              </div>
            ))}
          </div>
          <div className="min-w-0 flex-1">
            {current && <Detail key={current.id} item={current} action={current.id === selected ? (action ?? null) : null} daemonUp={daemonUp} halted={halted} reload={q.reload} onDone={() => moveOn(current.id)} onShow={() => onSelect(current.id)} />}
          </div>
        </div>
      )}
    </div>
  );
}

function ListRow({ item, active, onClick }: { item: ItemView; active: boolean; onClick: () => void }) {
  const row = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (active) row.current?.scrollIntoView({ block: 'nearest' }); }, [active]);
  const done = item.status === 'reacted';
  const fresh = item.status === 'published';
  return (
    <button ref={row} type="button" onClick={onClick} aria-current={active || undefined} className={cx('no-drag flex w-full items-start gap-2.5 rounded-lg px-3 py-2.5 text-left transition-colors duration-150', active ? 'bg-fill' : 'hover:bg-hover active:bg-press')}>
      <span className="flex h-5 w-2 shrink-0 items-center">{!done && (fresh && NEEDS_YOU.has(item.type) ? <Dot tone="brand" /> : <Dot hollow />)}</span>
      <span className="min-w-0 flex-1">
        <span className={cx('line-clamp-2 text-base leading-snug', fresh ? 'font-medium text-ink' : 'text-ink-soft')}>{item.title}</span>
        <span className="mt-1 flex items-center gap-1.5 text-xs text-mute">
          <span className="truncate">
            {TYPE_LABEL[item.type]}
            {item.rLevel && <span className={item.rLevel === 'R3' ? 'text-bad' : undefined}> · {R_LABEL[item.rLevel]}</span>}
            {done && <span className={item.undoneAt ? 'text-warn' : undefined}> · {item.undoneAt ? '已撤销' : reactionLabel(item.reaction)}</span>}
          </span>
          <span className="ml-auto shrink-0 tabular-nums">{ago(done ? item.reactedAt : item.publishedAt)}</span>
        </span>
      </span>
    </button>
  );
}

function Detail({ item, action, daemonUp, halted, reload, onDone, onShow }: { item: ItemView; action: string | null; daemonUp: boolean; halted: boolean; reload: () => void; onDone: () => void; onShow: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'confirm' | 'diff' | 'undo' | null>(null);
  const [answer, setAnswer] = useState('');
  const answerRef = useRef<HTMLInputElement>(null);
  const isOpen = item.status === 'published' || item.status === 'held';
  // 紧急停止中：同意不会执行（不要、接手、以后再说照常）
  const blocked = halted && item.type === 'decide';

  useEffect(() => {
    if (!action) return;
    if (action === 'diff' && item.recipe?.canDiff) setDialog('diff');
    else if (action === 'confirm' && isOpen && daemonUp && !blocked && item.type === 'decide' && !item.gatedBy && item.rLevel === 'R3') setDialog('confirm');
    else if (action === 'answer' && isOpen && item.type === 'question') {
      const t = setTimeout(() => answerRef.current?.focus(), 0);
      onShow();
      return () => clearTimeout(t);
    }
  }, [action, item.id, item.type, item.rLevel, item.gatedBy, item.recipe?.canDiff, isOpen, daemonUp, blocked, onShow]);

  const closeDialog = () => { setDialog(null); if (action) onShow(); };

  const sending = useRef(false);   // 按钮和快捷键同时触发时只发一次
  const react = async (reaction: string, text?: string) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(reaction);
    try {
      const r = await call('inbox.react', { itemId: item.id, reaction, ...(text !== undefined ? { text } : {}) });
      toast({ tone: r.ok ? 'ok' : 'bad', title: r.ok ? `${reactionLabel(reaction)}：${item.title}` : '没有成功', detail: plainDetail(r.detail), ...(r.ok ? { action: { label: '查看', run: onShow } } : {}) });
      if (r.ok) onDone();
    } catch (e) { toast({ tone: 'bad', title: '没有成功', detail: (e as Error).message }); }
    sending.current = false;
    setBusy(null);
    reload();
  };
  const btn = (reaction: string, label: string, variant: 'primary' | 'secondary' = 'secondary') => (
    <Button key={reaction} variant={variant} busy={busy === reaction} disabled={!daemonUp || (blocked && reaction === 'Y') || (busy !== null && busy !== reaction)} onClick={() => void react(reaction)}>{label}</Button>
  );
  const options = item.options ?? [];
  const picks = options.at(-1) === '我自己说' ? options.slice(0, -1) : options;

  // 这一条的主要动作，⌘↵ 触发的就是它；没有就不显示快捷键
  const canAct = isOpen && daemonUp && busy === null;
  const primary: { label: string; run: () => void } | null = !canAct ? null
    : item.type === 'decide' && !item.gatedBy && !blocked ? (item.rLevel === 'R3' ? { label: '查看并确认', run: () => setDialog('confirm') } : { label: '同意', run: () => void react('Y') })
    : item.type === 'finding' ? { label: '有用', run: () => void react('C') }
    : item.type === 'candidate' ? { label: '要这个方向', run: () => void react('Y') }
    : item.type === 'question' && answer.trim() ? { label: '回答', run: () => void react('=0', answer.trim()) }
    : null;
  useKeys((e) => {
    if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || dialogOpen() || typing(e) || !primary) return;
    e.preventDefault();
    primary.run();
  });

  const marks = badgeLabels(item.badges);
  const actionable = (isOpen && item.type !== 'status') || item.recipe?.canDiff || item.canUndo;

  return (
    <div className="flex h-full flex-col">
      <div className="min-h-0 flex-1 overflow-auto">
        <article className="mx-auto max-w-[44rem] animate-rise px-10 pb-8 pt-9">
          <div className="flex flex-wrap items-center gap-x-2 text-xs text-mute">
            <span className="font-medium text-ink-soft">{TYPE_LABEL[item.type]}</span>
            {item.capability && <span>· {CAPABILITY_LABEL[item.capability]}</span>}
            <span>· {isOpen ? `${clock(item.publishedAt)} 放进来` : `${clock(item.reactedAt)} ${item.undoneAt ? '已撤销' : reactionLabel(item.reaction)}`}</span>
            {item.status === 'held' && item.heldUntil && <span>· 压后到 {clock(item.heldUntil)}</span>}
          </div>
          <h2 className="selectable mt-2 text-2xl font-semibold leading-snug tracking-tight text-ink">{item.title}</h2>
          {item.goal && <div className="selectable mt-1.5 text-sm text-mute">为了「{item.goal}」</div>}
          {(item.rLevel || marks.length > 0) && (
            <div className="mt-4 flex flex-wrap gap-1.5">
              {item.rLevel && <Badge tone={item.rLevel === 'R3' ? 'bad' : 'neutral'}>{R_LABEL[item.rLevel]}</Badge>}
              {marks.map((b) => <Badge key={b} tone={/没过|失败|冲突|打断/.test(b) ? 'bad' : /通过/.test(b) ? 'ok' : 'neutral'}>{b}</Badge>)}
            </div>
          )}

          {item.gatedBy && <div className="mt-5"><Notice tone="warn" title={`你设的权威上限（${item.gatedBy}）压着这类动作`}>现在点同意也不会落地。要放行，到 设置 → 权限上限 里调高或解除。</Notice></div>}
          {item.recipe && (
            <div className="mt-6 rounded-xl bg-fill px-4 py-3">
              <Label>你同意之后它会做</Label>
              <div className="selectable mt-1 whitespace-pre-wrap break-words text-base leading-relaxed text-ink">{item.recipe.describe}</div>
            </div>
          )}
          {item.whyNow && <Block label="为什么是现在">{item.whyNow}</Block>}
          {item.detail && <Block label="细节">{plainHints(item.detail)}</Block>}
          {item.adversary && <Block label="复核"><Review item={item} /></Block>}
        </article>
      </div>

      {actionable && (
        <div className="relative shrink-0 px-10 pb-6 pt-1 before:pointer-events-none before:absolute before:inset-x-0 before:-top-8 before:h-8 before:bg-linear-to-t before:from-paper before:to-transparent">
          <div className="mx-auto max-w-[44rem] space-y-2.5 rounded-2xl border border-line bg-raise p-2.5 shadow-float">
            {isOpen && !daemonUp && <div className="px-1.5 pt-0.5 text-xs text-warn">antevoro 没在运行，现在点了也不会执行。</div>}
            {isOpen && daemonUp && blocked && <div className="px-1.5 pt-0.5 text-xs text-bad">紧急停止中：同意不会执行。先解除停止。</div>}
            {isOpen && item.type === 'question' && (
              <>
                {picks.length > 0 && <div className="flex flex-wrap gap-1.5">{picks.map((o, k) => btn(`=${k + 1}`, o))}</div>}
                <div className="flex gap-1.5">
                  <TextInput inputRef={answerRef} value={answer} onChange={setAnswer} placeholder={picks.length ? '都不是？写你自己的答案' : '写你的答案'} className="min-w-0 flex-1" disabled={!daemonUp} onEnter={() => { if (answer.trim()) void react('=0', answer.trim()); }} />
                  <Button variant="primary" busy={busy === '=0'} disabled={!daemonUp || !answer.trim()} onClick={() => void react('=0', answer.trim())}>回答</Button>
                </div>
              </>
            )}
            {(item.type !== 'question' || !isOpen) && (
              <div className="flex flex-wrap items-center gap-1.5">
                {isOpen && item.type === 'decide' && !item.gatedBy && item.rLevel !== 'R3' && btn('Y', '同意', 'primary')}
                {isOpen && item.type === 'decide' && !item.gatedBy && item.rLevel === 'R3' && <Button variant="primary" disabled={!daemonUp || blocked} onClick={() => setDialog('confirm')}>查看并确认…</Button>}
                {isOpen && item.type === 'decide' && [btn('N', '不要'), btn('E', '我来接手'), item.status === 'published' && btn('L', '以后再说')]}
                {isOpen && item.type === 'finding' && [btn('C', '有用', 'primary'), btn('D', '有用，多来点'), btn('A', '已经知道'), btn('B', '没用')]}
                {isOpen && item.type === 'candidate' && [btn('Y', '要这个方向', 'primary'), btn('N', '不要')]}
                {item.canUndo && <Button variant="dangerSoft" disabled={!daemonUp} onClick={() => setDialog('undo')}>撤销这次落地</Button>}
                <span className="ml-auto flex items-center gap-2">
                  {primary && <span className="flex items-center gap-1.5 pr-1 text-2xs text-faint"><Kbd>⌘↵</Kbd>{primary.label}</span>}
                  {item.recipe?.canDiff && <Button variant="ghost" onClick={() => setDialog('diff')}>看全部改动</Button>}
                </span>
              </div>
            )}
          </div>
        </div>
      )}

      {dialog === 'confirm' && <ConfirmDialog item={item} onClose={closeDialog} onDone={(ok) => { if (ok) onDone(); reload(); }} onShow={onShow} />}
      {dialog === 'diff' && <DiffDialog itemId={item.id} onClose={closeDialog} />}
      {dialog === 'undo' && <UndoDialog item={item} onClose={closeDialog} onDone={reload} />}
    </div>
  );
}

function Review({ item }: { item: ItemView }) {
  const a = item.adversary;
  if (!a) return <span className="text-bad">没有复核结论：这条不能执行</span>;
  return (
    <>
      <span className={a.verdict === 'approve' ? 'text-ok' : 'text-bad'}>{a.verdict === 'approve' ? '通过' : '不通过'}</span>
      <span className="text-mute">（{a.model}，{seconds(a.durationMs)}）</span>
      {a.reasons.map((r) => <div key={r}>· {r}</div>)}
      {a.checked.length > 0 && <div className="text-mute">核过：{a.checked.join('；')}</div>}
      {a.unverifiable.length > 0 && <div className="text-mute">验不了：{a.unverifiable.join('；')}</div>}
    </>
  );
}

function Block({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="mt-6">
      <Label>{label}</Label>
      <div className="selectable mt-1 whitespace-pre-wrap break-words text-base leading-relaxed text-ink-soft">{children}</div>
    </div>
  );
}

// 不可撤销的动作：把配方、命令或正文、复核意见完整摆出来，勾过"看过了"才能执行；不接受批量
function ConfirmDialog({ item, onClose, onDone, onShow }: { item: ItemView; onClose: () => void; onDone: (ok: boolean) => void; onShow: () => void }) {
  const toast = useToast();
  const [read, setRead] = useState(false);
  const [busy, setBusy] = useState<'later' | 'now' | null>(null);
  const approved = item.adversary?.verdict === 'approve';
  const run = async (now: boolean) => {
    setBusy(now ? 'now' : 'later');
    let ok = false;
    try {
      const r = await call('inbox.confirm', { itemId: item.id, now });
      ok = r.ok;
      toast({ tone: r.ok ? 'ok' : 'bad', title: r.ok ? '已确认' : '没有执行', detail: plainDetail(r.detail), ...(r.ok ? { action: { label: '查看', run: onShow } } : {}) });
      if (r.ok) onClose();
    } catch (e) { toast({ tone: 'bad', title: '没有执行', detail: (e as Error).message }); }
    setBusy(null);
    onDone(ok);
  };
  return (
    <Dialog wide title="确认执行：这个动作做了就收不回" onClose={onClose} footer={<>
      <label className={cx('mr-auto flex items-center gap-2 text-sm text-ink-soft', !approved && 'opacity-50')}><input type="checkbox" checked={read} disabled={!approved} onChange={(e) => setRead(e.target.checked)} />我看过上面的内容，确认要执行</label>
      <Button onClick={onClose}>先不执行</Button>
      {item.recipe?.desktop && <Button variant="dangerSoft" busy={busy === 'now'} disabled={!read || !approved || busy === 'later'} onClick={() => void run(true)}>现在就执行</Button>}
      <Button variant="danger" busy={busy === 'later'} disabled={!read || !approved || busy === 'now'} onClick={() => void run(false)}>{item.recipe?.desktop ? '等我离开后执行' : '确认执行'}</Button>
    </>}>
      {!approved && <div className="mb-4"><Notice tone="bad" title="复核没有通过，这条不能执行" /></div>}
      <div className="selectable text-md font-semibold leading-snug text-ink">{item.title}</div>
      {(item.confirm ?? []).map((p) => (
        <div key={p.label} className="mt-5">
          <Label>{p.label}</Label>
          <pre className="mt-1.5 whitespace-pre-wrap break-words rounded-xl bg-fill px-4 py-3 font-mono text-xs leading-relaxed text-ink">{p.text}</pre>
        </div>
      ))}
      {item.recipe?.desktop && <div className="mt-5"><Notice tone="warn" title="它会替你在这个应用里点按钮、打字，点过的东西收不回">默认等你离开电脑几分钟后才动手，你一回来它就停。选"现在就执行"的话它会把应用带到前台马上开始，你可以在旁边看着，随时用紧急停止叫停。</Notice></div>}
      <Block label="复核"><Review item={item} /></Block>
      {item.whyNow && <Block label="为什么是现在">{item.whyNow}</Block>}
      {item.detail && <Block label="细节">{plainHints(item.detail)}</Block>}
    </Dialog>
  );
}

function UndoDialog({ item, onClose, onDone }: { item: ItemView; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const r = await call('inbox.undo', { itemId: item.id, note: note.trim() });
      toast({ tone: r.ok ? 'ok' : 'bad', title: r.ok ? '已撤销' : '没有撤销成', detail: plainDetail(r.detail) });
      if (r.ok) onClose();
    } catch (e) { toast({ tone: 'bad', title: '没有撤销成', detail: (e as Error).message }); }
    setBusy(false);
    onDone();
  };
  return (
    <Dialog title={`撤销「${item.title}」`} onClose={onClose} footer={<><Button onClick={onClose}>取消</Button><Button variant="danger" busy={busy} onClick={() => void run()}>撤销</Button></>}>
      <p className="text-base leading-relaxed text-ink-soft">它会把这次落地的改动退回去。撤销会记进这类动作的战绩：同类动作下次端给你之前要先过一遍复核。</p>
      <Label className="mt-4">为什么撤销（可以不写，写了它下次会注意）</Label>
      <TextInput value={note} onChange={setNote} onEnter={() => void run()} className="mt-1.5 w-full" autoFocus />
    </Dialog>
  );
}

function DiffDialog({ itemId, onClose }: { itemId: string; onClose: () => void }) {
  const [state, setState] = useState<{ data: DiffData | null; error: string | null }>({ data: null, error: null });
  useEffect(() => { call('inbox.diff', { itemId }).then((data) => setState({ data, error: null }), (e: Error) => setState({ data: null, error: e.message })); }, [itemId]);
  const lines = useMemo(() => (state.data?.text ?? '').split('\n'), [state.data]);
  return (
    <Dialog wide title={state.data?.title ?? '改动'} onClose={onClose}>
      {state.error ? <Notice tone="bad" title="看不了改动">{state.error}</Notice> : !state.data ? <Loading /> : (
        <div className="space-y-3">
          {state.data.summary && <pre className="whitespace-pre-wrap rounded-xl bg-fill px-4 py-3 font-mono text-xs leading-relaxed text-ink-soft">{state.data.summary}</pre>}
          {state.data.truncated && <Notice tone="warn">改动太大，只显示了前面一部分。</Notice>}
          <pre className="overflow-x-auto rounded-xl border border-line py-2 font-mono text-xs leading-[1.65]">
            {lines.map((l, k) => (
              <div key={k} className={cx('px-4', l.startsWith('+') && !l.startsWith('+++') ? 'bg-add text-ink' : l.startsWith('-') && !l.startsWith('---') ? 'bg-del text-ink' : l.startsWith('@@') ? 'text-info' : /^(diff |index |\+\+\+|---)/.test(l) ? 'text-mute' : 'text-ink-soft')}>{l || ' '}</div>
            ))}
          </pre>
        </div>
      )}
    </Dialog>
  );
}
