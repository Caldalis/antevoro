import { useEffect, useMemo, useState } from 'react';
import { call } from '../bridge.ts';
import { useQuery } from '../hooks.ts';
import { Badge, Button, Dialog, Empty, Loading, Notice, Segmented, TextInput, useToast } from '../components.tsx';
import { CAPABILITY_LABEL, R_LABEL, TYPE_LABEL, ago, badgeLabels, clock, cx, plainDetail, plainHints, reactionLabel, seconds } from '../format.ts';
import type { DiffData, ItemView } from '../../api.ts';

// 收件箱：左边是等你的条目，右边是这一条的全貌和能做的反应。
// 反应只在 antevoro 运行时执行；不可撤销的动作要先看全貌、再单独确认一次。

const reported = new Set<string>();   // 这次打开界面以来已经记过"看到了"的条目

const TONE_BY_TYPE = { decide: 'info', question: 'warn', finding: 'neutral', candidate: 'neutral', status: 'neutral' } as const;

export function InboxView({ selected, onSelect, daemonUp, halted }: { selected: string | null; onSelect: (id: string) => void; daemonUp: boolean; halted: boolean }) {
  const q = useQuery('inbox.list', null, ['inbox']);
  const [tab, setTab] = useState<'open' | 'recent'>('open');
  const open = q.data?.open ?? [];
  const recent = q.data?.recent ?? [];
  const list = tab === 'open' ? open : recent;
  const waiting = open.filter((i) => i.status === 'published').length;
  const firstHeld = open.findIndex((i) => i.status === 'held');
  const current = list.find((i) => i.id === selected) ?? list[0] ?? null;

  // 列表里的标题都在眼前了：和 antevoro inbox 一样记为看到
  useEffect(() => {
    if (tab !== 'open' || !document.hasFocus()) return;
    const fresh = open.map((i) => i.id).filter((id) => !reported.has(id));
    if (!fresh.length) return;
    fresh.forEach((id) => reported.add(id));
    void call('inbox.seen', { ids: fresh }).catch(() => {});
  }, [tab, open]);

  return (
    <div className="flex h-full flex-col">
      <header className="drag flex h-[52px] shrink-0 items-center gap-4 border-b border-line px-6">
        <h1 className="flex-1 text-[15px] font-semibold text-ink">收件箱</h1>
        <Segmented value={tab} onChange={setTab} options={[{ value: 'open', label: `等你处理 ${waiting}` }, { value: 'recent', label: '处理过的' }]} />
      </header>
      {q.loading && !q.data ? <Loading /> : q.error && !q.data ? <Empty title="读不到收件箱">{q.error}</Empty> : (
        <div className="flex min-h-0 flex-1">
          <div className="w-[320px] shrink-0 overflow-auto border-r border-line">
            {!list.length && <Empty title={tab === 'open' ? '没有等你的事' : '还没有处理过的条目'}>{tab === 'open' ? '有需要你拿主意的事，它会放到这里。' : undefined}</Empty>}
            {list.map((i, k) => (
              <div key={i.id}>
                {tab === 'open' && k === firstHeld && <div className="border-b border-line bg-panel px-4 py-1.5 text-[11.5px] text-mute">你说过以后再说的 {open.length - firstHeld} 条，到时间会放回来</div>}
                <ListRow item={i} active={i.id === current?.id} onClick={() => onSelect(i.id)} />
              </div>
            ))}
          </div>
          <div className="min-w-0 flex-1">
            {current ? <Detail key={current.id} item={current} daemonUp={daemonUp} halted={halted} reload={q.reload} /> : <Empty title="收件箱是空的">它准备好了什么、发现了什么、有什么要问你，都会出现在这里。</Empty>}
          </div>
        </div>
      )}
    </div>
  );
}

function ListRow({ item, active, onClick }: { item: ItemView; active: boolean; onClick: () => void }) {
  const done = item.status === 'reacted';
  return (
    <button type="button" onClick={onClick} className={cx('block w-full border-b border-line px-4 py-3 text-left transition-colors', active ? 'bg-sunken' : 'hover:bg-panel')}>
      <div className="flex items-center gap-1.5">
        <Badge tone={TONE_BY_TYPE[item.type]}>{TYPE_LABEL[item.type]}</Badge>
        {item.rLevel && <Badge tone={item.rLevel === 'R3' ? 'bad' : 'neutral'}>{R_LABEL[item.rLevel]}</Badge>}
        {done && <Badge tone={item.undoneAt ? 'warn' : 'neutral'}>{item.undoneAt ? '已撤销' : reactionLabel(item.reaction)}</Badge>}
        <span className="ml-auto shrink-0 text-[11px] text-mute">{ago(done ? item.reactedAt : item.publishedAt)}</span>
      </div>
      <div className={cx('mt-1.5 line-clamp-2 text-[13px] leading-snug', active ? 'font-medium text-ink' : 'text-ink')}>{item.title}</div>
    </button>
  );
}

function Detail({ item, daemonUp, halted, reload }: { item: ItemView; daemonUp: boolean; halted: boolean; reload: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'confirm' | 'diff' | 'undo' | null>(null);
  const [answer, setAnswer] = useState('');
  const isOpen = item.status === 'published' || item.status === 'held';

  const react = async (reaction: string, text?: string) => {
    setBusy(reaction);
    try {
      const r = await call('inbox.react', { itemId: item.id, reaction, ...(text !== undefined ? { text } : {}) });
      toast({ tone: r.ok ? 'ok' : 'bad', title: r.ok ? `${reactionLabel(reaction)}：${item.title}` : '没有成功', detail: plainDetail(r.detail) });
    } catch (e) { toast({ tone: 'bad', title: '没有成功', detail: (e as Error).message }); }
    setBusy(null);
    reload();
  };
  // 紧急停止中：同意不会执行（不要、接手、以后再说照常）
  const blocked = halted && item.type === 'decide';
  const btn = (reaction: string, label: string, variant: 'primary' | 'secondary' = 'secondary') => (
    <Button key={reaction} variant={variant} busy={busy === reaction} disabled={!daemonUp || (blocked && reaction === 'Y') || (busy !== null && busy !== reaction)} onClick={() => void react(reaction)}>{label}</Button>
  );
  const options = item.options ?? [];
  const picks = options.at(-1) === '我自己说' ? options.slice(0, -1) : options;

  return (
    <div className="flex h-full flex-col">
      <div className="min-h-0 flex-1 overflow-auto px-7 py-6">
        <div className="mx-auto max-w-2xl">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={TONE_BY_TYPE[item.type]}>{TYPE_LABEL[item.type]}</Badge>
            {item.rLevel && <Badge tone={item.rLevel === 'R3' ? 'bad' : 'neutral'}>{R_LABEL[item.rLevel]}</Badge>}
            {item.capability && <Badge>{CAPABILITY_LABEL[item.capability]}</Badge>}
            {badgeLabels(item.badges).map((b) => <Badge key={b} tone={/没过|失败|冲突|打断/.test(b) ? 'bad' : /通过/.test(b) ? 'ok' : 'neutral'}>{b}</Badge>)}
          </div>
          <h2 className="selectable mt-3 text-[18px] font-semibold leading-snug text-ink">{item.title}</h2>
          <div className="mt-1.5 text-[12px] text-mute">
            {item.goal ? `为了「${item.goal}」 · ` : ''}{isOpen ? `${clock(item.publishedAt)} 放进来` : `${clock(item.reactedAt)} ${item.undoneAt ? '已撤销' : reactionLabel(item.reaction)}`}
            {item.status === 'held' && item.heldUntil ? ` · 压后到 ${clock(item.heldUntil)}` : ''}
          </div>

          {item.gatedBy && <div className="mt-4"><Notice tone="warn" title={`你设的权威上限（${item.gatedBy}）压着这类动作`}>现在点同意也不会落地。要放行，到 设置 → 权限上限 里调高或解除。</Notice></div>}
          {item.whyNow && <Block label="为什么是现在">{item.whyNow}</Block>}
          {item.recipe && <Block label="你同意之后它会做">{item.recipe.describe}</Block>}
          {item.detail && <Block label="细节">{plainHints(item.detail)}</Block>}
          {item.adversary && <Block label="复核"><Review item={item} /></Block>}
        </div>
      </div>

      {(isOpen && item.type !== 'status') || item.recipe?.canDiff || item.canUndo ? (
        <div className="shrink-0 border-t border-line bg-panel px-7 py-3">
          <div className="mx-auto max-w-2xl space-y-2.5">
            {isOpen && !daemonUp && <div className="text-[12px] text-warn">antevoro 没在运行，现在点了也不会执行。</div>}
            {isOpen && daemonUp && blocked && <div className="text-[12px] text-bad">紧急停止中：同意不会执行。先解除停止。</div>}
            {isOpen && item.type === 'question' && (
              <div className="space-y-2">
                <div className="flex flex-wrap gap-2">{picks.map((o, k) => btn(`=${k + 1}`, o))}</div>
                <div className="flex gap-2">
                  <TextInput value={answer} onChange={setAnswer} onEnter={() => { if (answer.trim()) void react('=0', answer.trim()); }} placeholder="都不是？写你自己的答案" className="min-w-0 flex-1" disabled={!daemonUp} />
                  <Button variant="primary" busy={busy === '=0'} disabled={!daemonUp || !answer.trim()} onClick={() => void react('=0', answer.trim())}>回答</Button>
                </div>
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2">
              {isOpen && item.type === 'decide' && !item.gatedBy && item.rLevel !== 'R3' && btn('Y', '同意', 'primary')}
              {isOpen && item.type === 'decide' && !item.gatedBy && item.rLevel === 'R3' && <Button variant="primary" disabled={!daemonUp || blocked} onClick={() => setDialog('confirm')}>查看并确认…</Button>}
              {isOpen && item.type === 'decide' && [btn('N', '不要'), btn('E', '我来接手'), item.status === 'published' && btn('L', '以后再说')]}
              {isOpen && item.type === 'finding' && [btn('C', '有用', 'primary'), btn('D', '有用，多来点'), btn('A', '已经知道'), btn('B', '没用')]}
              {isOpen && item.type === 'candidate' && [btn('Y', '要这个方向', 'primary'), btn('N', '不要')]}
              {item.canUndo && <Button variant="dangerSoft" disabled={!daemonUp} onClick={() => setDialog('undo')}>撤销这次落地</Button>}
              {item.recipe?.canDiff && <Button variant="ghost" className="ml-auto" onClick={() => setDialog('diff')}>看全部改动</Button>}
            </div>
          </div>
        </div>
      ) : null}

      {dialog === 'confirm' && <ConfirmDialog item={item} onClose={() => setDialog(null)} onDone={reload} />}
      {dialog === 'diff' && <DiffDialog itemId={item.id} onClose={() => setDialog(null)} />}
      {dialog === 'undo' && <UndoDialog item={item} onClose={() => setDialog(null)} onDone={reload} />}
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
    <div className="mt-5">
      <div className="text-[11.5px] font-medium tracking-wide text-mute">{label}</div>
      <div className="selectable mt-1 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-ink-soft">{children}</div>
    </div>
  );
}

// 不可撤销的动作：把配方、命令或正文、复核意见完整摆出来，勾过"看过了"才能执行；不接受批量
function ConfirmDialog({ item, onClose, onDone }: { item: ItemView; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [read, setRead] = useState(false);
  const [busy, setBusy] = useState<'later' | 'now' | null>(null);
  const approved = item.adversary?.verdict === 'approve';
  const run = async (now: boolean) => {
    setBusy(now ? 'now' : 'later');
    try {
      const r = await call('inbox.confirm', { itemId: item.id, now });
      toast({ tone: r.ok ? 'ok' : 'bad', title: r.ok ? '已确认' : '没有执行', detail: plainDetail(r.detail) });
      if (r.ok) onClose();
    } catch (e) { toast({ tone: 'bad', title: '没有执行', detail: (e as Error).message }); }
    setBusy(null);
    onDone();
  };
  return (
    <Dialog wide title="确认执行：这个动作做了就收不回" onClose={onClose} footer={<>
      <label className="mr-auto flex items-center gap-2 text-[12.5px] text-ink-soft"><input type="checkbox" checked={read} disabled={!approved} onChange={(e) => setRead(e.target.checked)} />我看过上面的内容，确认要执行</label>
      <Button onClick={onClose}>先不执行</Button>
      {item.recipe?.desktop && <Button variant="dangerSoft" busy={busy === 'now'} disabled={!read || !approved || busy === 'later'} onClick={() => void run(true)}>现在就执行</Button>}
      <Button variant="danger" busy={busy === 'later'} disabled={!read || !approved || busy === 'now'} onClick={() => void run(false)}>{item.recipe?.desktop ? '等我离开后执行' : '确认执行'}</Button>
    </>}>
      {!approved && <div className="mb-3"><Notice tone="bad" title="复核没有通过，这条不能执行" /></div>}
      <div className="selectable text-[15px] font-semibold leading-snug text-ink">{item.title}</div>
      {(item.confirm ?? []).map((p) => (
        <div key={p.label} className="mt-4">
          <div className="text-[11.5px] font-medium tracking-wide text-mute">{p.label}</div>
          <pre className="mt-1 whitespace-pre-wrap break-words rounded-lg bg-sunken px-3.5 py-2.5 font-mono text-[12px] leading-relaxed text-ink">{p.text}</pre>
        </div>
      ))}
      {item.recipe?.desktop && <div className="mt-4"><Notice tone="warn" title="它会替你在这个应用里点按钮、打字，点过的东西收不回">默认等你离开电脑几分钟后才动手，你一回来它就停。选"现在就执行"的话它会把应用带到前台马上开始，你可以在旁边看着，随时用紧急停止叫停。</Notice></div>}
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
      <p className="text-[13px] leading-relaxed text-ink-soft">它会把这次落地的改动退回去。撤销会记进这类动作的战绩：同类动作下次端给你之前要先过一遍复核。</p>
      <div className="mt-3 text-[12px] text-mute">为什么撤销（可以不写，写了它下次会注意）</div>
      <TextInput value={note} onChange={setNote} onEnter={() => void run()} className="mt-1 w-full" autoFocus />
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
          {state.data.summary && <pre className="whitespace-pre-wrap rounded-lg bg-sunken p-3 font-mono text-[12px] text-ink-soft">{state.data.summary}</pre>}
          {state.data.truncated && <Notice tone="warn">改动太大，只显示了前面一部分。</Notice>}
          <pre className="overflow-x-auto rounded-lg border border-line font-mono text-[12px] leading-[1.6]">
            {lines.map((l, k) => (
              <div key={k} className={cx('px-3', l.startsWith('+') && !l.startsWith('+++') ? 'bg-add text-ink' : l.startsWith('-') && !l.startsWith('---') ? 'bg-del text-ink' : l.startsWith('@@') ? 'bg-info-soft text-info' : /^(diff |index |\+\+\+|---)/.test(l) ? 'text-mute' : 'text-ink-soft')}>{l || ' '}</div>
            ))}
          </pre>
        </div>
      )}
    </Dialog>
  );
}
