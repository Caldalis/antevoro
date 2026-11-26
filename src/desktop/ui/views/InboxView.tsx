import { useCallback, useEffect, useRef, useState } from 'react';
import { call } from '../bridge.ts';
import { dialogOpen, typing, useKeys, useQuery } from '../hooks.ts';
import { Badge, Button, Dot, Empty, Kbd, Label, Loading, Notice, PageHeader, Spinner, Tabs, TextInput } from '../components.tsx';
import { Dialog, useToast } from '../overlays.tsx';
import { Markdown } from '../Markdown.tsx';
import { CAPABILITY_LABEL, R_LABEL, TYPE_LABEL, ago, badgeLabels, clock, cx, plainDetail, plainHints, reactionLabel, seconds } from '../format.ts';
import { IconAlert, IconCheckCircle } from '../icons.tsx';
import { DiffDialog, InlineDiffSection } from './DiffPanel.tsx';
import type { ItemView } from '../../api.ts';
import { splitOption, optionLetter, FIXED_OPTIONS, RECOMMEND_MARK } from '../../../shared/options.ts';

// 收件箱：左边高密度可扫描列表，右边流畅详情与内联改动预览。
// 异步反应状态提升到列表层，切换阅读下一条时不会丢失前一条进度，也不会意外抢走当前焦点。

type Tab = 'open' | 'recent';
const reported = new Set<string>();
const NEEDS_YOU = new Set(['decide', 'question']);

export function InboxView({ selected, action, onSelect, daemonUp, halted }: { selected: string | null; action?: string | null; onSelect: (id: string | null) => void; daemonUp: boolean; halted: boolean }) {
  const q = useQuery('inbox.list', null, ['inbox']);
  const toast = useToast();
  const open = q.data?.open ?? [];
  const recent = q.data?.recent ?? [];
  const [manual, setManual] = useState<Tab | null>(null);
  const [pending, setPending] = useState<Record<string, string>>({});
  const pendingRef = useRef(new Set<string>());
  useEffect(() => { setManual(null); }, [selected]);

  const inRecent = !!selected && recent.some((i) => i.id === selected) && !open.some((i) => i.id === selected);
  const tab: Tab = manual ?? (inRecent ? 'recent' : 'open');
  const list = tab === 'open' ? open : recent;
  const waiting = open.filter((i) => i.status === 'published').length;
  const firstHeld = open.findIndex((i) => i.status === 'held');
  const current = list.find((i) => i.id === selected) ?? list[0] ?? null;
  const currentIdRef = useRef<string | null>(current?.id ?? null);
  currentIdRef.current = current?.id ?? null;

  const pickTab = (t: Tab) => { setManual(t); const first = (t === 'open' ? open : recent)[0]; if (first) onSelect(first.id); };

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

  const moveOn = useCallback((id: string) => {
    const at = open.findIndex((i) => i.id === id);
    const next = open[at + 1] ?? open[at - 1] ?? null;
    onSelect(next ? next.id : null);
  }, [open, onSelect]);

  const reactItem = useCallback(async (item: ItemView, reaction: string, extra?: { text?: string; note?: string }) => {
    if (pendingRef.current.has(item.id)) return false;
    pendingRef.current.add(item.id);
    setPending((p) => ({ ...p, [item.id]: reaction }));
    let ok = false;
    try {
      const r = await call('inbox.react', {
        itemId: item.id,
        reaction,
        ...(extra?.text !== undefined ? { text: extra.text } : {}),
        ...(extra?.note ? { note: extra.note } : {}),
      });
      ok = r.ok;
      toast({
        tone: r.ok ? 'ok' : 'bad',
        title: r.ok ? `${reactionLabel(reaction)}：${item.title}` : '没有成功',
        detail: plainDetail(r.detail),
        ...(r.ok ? { action: { label: '查看', run: () => onSelect(item.id) } } : {}),
      });
      if (r.ok && currentIdRef.current === item.id) moveOn(item.id);
    } catch (e) {
      toast({ tone: 'bad', title: '没有成功', detail: (e as Error).message });
    }
    pendingRef.current.delete(item.id);
    setPending((p) => { const n = { ...p }; delete n[item.id]; return n; });
    q.reload();
    return ok;
  }, [toast, onSelect, moveOn, q]);

  return (
    <div className="flex h-full flex-col">
      <PageHeader title="收件箱">
        <Tabs value={tab} onChange={pickTab} options={[{ value: 'open', label: '等你处理', count: waiting }, { value: 'recent', label: '处理过的' }]} />
        {list.length > 0 && (
          <div className="ml-auto hidden items-center gap-1.5 text-2xs text-faint lg:flex">
            <Kbd>↑</Kbd><Kbd>↓</Kbd><span>切换</span>
            <Kbd>⌘↵</Kbd><span>主要动作</span>
          </div>
        )}
      </PageHeader>
      {q.loading && !q.data ? <Loading /> : q.error && !q.data ? <Empty title="读不到收件箱" action={<Button onClick={q.reload}>再试一次</Button>}>{q.error}</Empty> : !list.length ? (
        tab === 'open'
          ? <Empty title="没有等你的事">它准备好了什么、发现了什么、有什么要问你，都会出现在这里。</Empty>
          : <Empty title="还没有处理过的条目" />
      ) : (
        <div className="flex min-h-0 flex-1">
          <div className="w-[276px] shrink-0 space-y-1 overflow-auto border-r border-line bg-paper/60 p-2.5 xl:w-[316px]">
            {list.map((i, k) => (
              <div key={i.id}>
                {tab === 'open' && k === firstHeld && <div className="px-3 pb-1.5 pt-4 text-2xs text-faint">压后的 {open.length - firstHeld} 条，到时间会放回来</div>}
                <ListRow item={i} active={i.id === current?.id} busy={!!pending[i.id]} onClick={() => onSelect(i.id)} />
              </div>
            ))}
          </div>
          <div className="min-w-0 flex-1">
            {current && (
              <Detail
                key={current.id}
                item={current}
                busyReaction={pending[current.id] ?? null}
                action={current.id === selected ? (action ?? null) : null}
                daemonUp={daemonUp}
                halted={halted}
                reload={q.reload}
                onReact={reactItem}
                onDone={() => { if (currentIdRef.current === current.id) moveOn(current.id); }}
                onShow={() => onSelect(current.id)}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function ListRow({ item, active, busy, onClick }: { item: ItemView; active: boolean; busy: boolean; onClick: () => void }) {
  const row = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (active) row.current?.scrollIntoView({ block: 'nearest' }); }, [active]);
  const done = item.status === 'reacted';
  const fresh = item.status === 'published';
  const marks = badgeLabels(item.badges);
  const badMark = marks.find((b) => /没过|失败|冲突|打断/.test(b));
  const okMark = !badMark ? marks.find((b) => /通过/.test(b)) : undefined;

  return (
    <button
      ref={row}
      type="button"
      onClick={onClick}
      aria-current={active || undefined}
      className={cx(
        'no-drag flex w-full items-start gap-2.5 rounded-xl px-3 py-2.5 text-left transition-[background-color,box-shadow,border-color] duration-150',
        active ? 'bg-raise shadow-xs ring-1 ring-line' : 'hover:bg-hover active:bg-press',
      )}
    >
      <span className="flex h-5 w-3 shrink-0 items-center justify-center">
        {busy ? <Spinner /> : !done && (fresh && NEEDS_YOU.has(item.type) ? <Dot tone="brand" /> : <Dot hollow />)}
      </span>
      <span className="min-w-0 flex-1">
        <span className={cx('line-clamp-2 text-sm leading-snug', fresh ? 'font-medium text-ink' : 'text-ink-soft')}>{item.title}</span>
        <span className="mt-1.5 flex items-center gap-1.5 text-2xs text-mute">
          <span className="min-w-0 flex-1 truncate">
            {TYPE_LABEL[item.type]}
            {item.rLevel === 'R3' && <span className="font-medium text-bad"> · {R_LABEL.R3}</span>}
            {item.rLevel && item.rLevel !== 'R3' && <span> · {R_LABEL[item.rLevel]}</span>}
            {badMark && <span className="text-bad"> · {badMark}</span>}
            {okMark && <span className="text-ok"> · {okMark}</span>}
            {done && <span className={item.undoneAt ? 'text-warn' : undefined}> · {item.undoneAt ? '已撤销' : reactionLabel(item.reaction)}</span>}
          </span>
          <span className="shrink-0 tabular-nums text-faint">{busy ? '处理中' : ago(done ? item.reactedAt : item.publishedAt)}</span>
        </span>
        {item.goal && <span className="mt-0.5 block truncate text-2xs text-faint">为了「{item.goal}」</span>}
      </span>
    </button>
  );
}

function Detail({ item, busyReaction, action, daemonUp, halted, reload, onReact, onDone, onShow }: {
  item: ItemView;
  busyReaction: string | null;
  action: string | null;
  daemonUp: boolean;
  halted: boolean;
  reload: () => void;
  onReact: (item: ItemView, reaction: string, extra?: { text?: string; note?: string }) => Promise<boolean>;
  onDone: () => void;
  onShow: () => void;
}) {
  const [dialog, setDialog] = useState<'confirm' | 'diff' | 'undo' | null>(null);
  const [answer, setAnswer] = useState('');
  const [noteOpen, setNoteOpen] = useState(false);
  const [note, setNote] = useState('');
  const [remark, setRemark] = useState('');
  const answerRef = useRef<HTMLInputElement>(null);
  const noteRef = useRef<HTMLInputElement>(null);
  const isOpen = item.status === 'published' || item.status === 'held';
  const blocked = halted && item.type === 'decide';
  const busy = busyReaction;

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

  const fire = async (reaction: string, text?: string) => {
    const t = text ?? (item.type === 'question' && reaction !== '=0' && remark.trim() ? remark.trim() : undefined);
    const ok = await onReact(item, reaction, { ...(t !== undefined ? { text: t } : {}), ...(note.trim() ? { note: note.trim() } : {}) });
    if (ok) { setNote(''); setNoteOpen(false); setRemark(''); }
  };

  const btn = (reaction: string, label: string, variant: 'primary' | 'secondary' = 'secondary', shortcut?: string) => (
    <Button
      key={reaction}
      variant={variant}
      busy={busy === reaction}
      disabled={!daemonUp || (blocked && reaction === 'Y') || (busy !== null && busy !== reaction)}
      title={shortcut ? `${label} (${shortcut})` : undefined}
      onClick={() => void fire(reaction)}
    >
      {label}
      {shortcut && <span className={cx('ml-0.5 text-2xs font-normal opacity-60', variant === 'primary' ? 'text-accent-ink' : 'text-mute')}>{shortcut}</span>}
    </Button>
  );

  const options = item.options ?? [];
  const picks = options.at(-1) === '我自己说' ? options.slice(0, -1) : options;

  const marks = badgeLabels(item.badges);
  const actionable = (isOpen && item.type !== 'status') || item.recipe?.canDiff || item.canUndo;
  const allowNote = isOpen && item.type !== 'status' && item.type !== 'question';

  const canAct = isOpen && daemonUp && busy === null;
  const primary: { label: string; run: () => void } | null = !canAct ? null
    : item.type === 'decide' && !item.gatedBy && !blocked ? (item.rLevel === 'R3' ? { label: '查看并确认', run: () => setDialog('confirm') } : { label: '同意', run: () => void fire('Y') })
    : item.type === 'finding' ? { label: '有用', run: () => void fire('C') }
    : item.type === 'candidate' ? { label: '要这个方向', run: () => void fire('Y') }
    : item.type === 'question' && answer.trim() ? { label: '回答', run: () => void fire('=0', answer.trim()) }
    : null;

  useKeys((e) => {
    if (dialogOpen()) return;
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !typing(e) && primary) {
      e.preventDefault();
      primary.run();
      return;
    }
    if (typing(e) || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    const k = e.key.toLowerCase();
    if (k === 'd' && item.recipe?.canDiff) { e.preventDefault(); setDialog('diff'); return; }
    if (!canAct) return;
    if (k === 'm' && allowNote) {
      e.preventDefault();
      setNoteOpen(true);
      setTimeout(() => noteRef.current?.focus(), 0);
      return;
    }
    if (k === 'y' && primary && (item.type === 'decide' || item.type === 'candidate')) { e.preventDefault(); primary.run(); return; }
    if (k === 'n' && (item.type === 'decide' || item.type === 'candidate')) { e.preventDefault(); void fire('N'); return; }
    if (k === 'e' && item.type === 'decide') { e.preventDefault(); void fire('E'); return; }
    if (k === 'l' && item.type === 'decide' && item.status === 'published') { e.preventDefault(); void fire('L'); return; }
  });

  return (
    <div className="flex h-full flex-col">
      <div className="min-h-0 flex-1 overflow-auto">
        <article className="mx-auto max-w-[46rem] px-6 pb-8 pt-7 xl:px-10 xl:pt-8">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-mute">
            <Badge tone={item.type === 'decide' ? 'info' : 'neutral'}>{TYPE_LABEL[item.type]}</Badge>
            {item.capability && <span>{CAPABILITY_LABEL[item.capability]}</span>}
            <span>· {isOpen ? `${clock(item.publishedAt)} 放进来` : `${clock(item.reactedAt)} ${item.undoneAt ? '已撤销' : reactionLabel(item.reaction)}`}</span>
            {item.status === 'held' && item.heldUntil && <span>· 压后到 {clock(item.heldUntil)}</span>}
          </div>
          <h2 className="selectable mt-2.5 text-2xl font-semibold leading-snug tracking-tight text-ink">{item.title}</h2>
          {item.goal && <div className="selectable mt-1.5 text-sm text-mute">为了「{item.goal}」</div>}
          {(item.rLevel || marks.length > 0) && (
            <div className="mt-4 flex flex-wrap gap-1.5">
              {item.rLevel && <Badge tone={item.rLevel === 'R3' ? 'bad' : item.rLevel === 'R2' ? 'warn' : 'neutral'}>{R_LABEL[item.rLevel]}</Badge>}
              {marks.map((b) => <Badge key={b} tone={/没过|失败|冲突|打断/.test(b) ? 'bad' : /通过/.test(b) ? 'ok' : 'neutral'}>{b}</Badge>)}
            </div>
          )}

          {item.gatedBy && <div className="mt-5"><Notice tone="warn" title={`你设的权限上限（${item.gatedBy}）压着这类动作`}>现在点同意也不会落地。要放行，到 设置 → 权限上限 里调高或解除。</Notice></div>}

          {item.recipe && (
            <div className="mt-5 rounded-2xl border border-line bg-raise px-4 py-3.5 shadow-card">
              <Label>你同意之后它会执行</Label>
              <div className="selectable mt-1.5 whitespace-pre-wrap break-words text-base leading-relaxed text-ink">{item.recipe.describe}</div>
            </div>
          )}

          {item.recipe?.canDiff && <InlineDiffSection itemId={item.id} onOpenFull={() => setDialog('diff')} />}

          {item.type === 'question' && picks.some((o) => !FIXED_OPTIONS.includes(splitOption(o).label)) && (
            <div className="mt-5 space-y-2">
              {picks.map((o, k) => {
                const { label, detail } = splitOption(o);
                if (FIXED_OPTIONS.includes(label)) return null;
                return (
                  <div key={k} className="rounded-2xl border border-line bg-raise px-4 py-3.5 shadow-card">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-ink">{optionLetter(k + 1)}</span>
                      <span className="selectable text-base font-medium text-ink">{label.replace(RECOMMEND_MARK, '')}</span>
                      {label.includes(RECOMMEND_MARK) && <Badge tone="info">推荐</Badge>}
                    </div>
                    {detail && <div className="selectable mt-1.5 whitespace-pre-wrap break-words text-sm leading-relaxed text-ink-soft">{detail}</div>}
                  </div>
                );
              })}
            </div>
          )}

          {item.whyNow && (
            <div className="mt-5 rounded-xl bg-fill/75 px-4 py-3">
              <Label>为什么是现在</Label>
              <div className="selectable mt-1 whitespace-pre-wrap break-words text-sm leading-relaxed text-ink-soft">{item.whyNow}</div>
            </div>
          )}

          {item.detail && (
            <div className="mt-6">
              <Label className="mb-1.5">细节</Label>
              <Markdown text={plainHints(item.detail)} />
            </div>
          )}

          {item.adversary && (
            <div className="mt-6 rounded-2xl border border-line bg-raise px-4 py-3.5 shadow-card">
              <Label className="mb-2">对手复核</Label>
              <Review item={item} />
            </div>
          )}
        </article>
      </div>

      {actionable && (
        <div className="relative shrink-0 px-6 pb-5 pt-1 xl:px-10 before:pointer-events-none before:absolute before:inset-x-0 before:-top-8 before:h-8 before:bg-linear-to-t before:from-paper before:to-transparent">
          <div className="mx-auto max-w-[46rem] space-y-2.5 rounded-2xl border border-line bg-raise/95 p-3 shadow-float backdrop-blur-md">
            {isOpen && !daemonUp && <div className="px-1 text-xs text-warn">antevoro 没在运行，现在点了也不会执行。</div>}
            {isOpen && daemonUp && blocked && <div className="px-1 text-xs text-bad">紧急停止中：同意不会执行，请先解除停止。</div>}
            {busy && (
              <div className="flex items-center gap-2 rounded-xl bg-fill px-3 py-2 text-xs text-ink-soft">
                <Spinner />
                <span>{busy === 'Y' ? '正在落地改动并执行校验，你可以先切到下一条继续看…' : '正在处理你的反应…'}</span>
              </div>
            )}

            {allowNote && noteOpen && (
              <div className="flex items-center gap-2">
                <TextInput
                  inputRef={noteRef}
                  value={note}
                  onChange={setNote}
                  placeholder="附一句时机或理由（可选，会随本次反应一并告诉它）"
                  className="min-w-0 flex-1"
                  disabled={!daemonUp || busy !== null}
                />
                {note && <Button small variant="ghost" onClick={() => setNote('')}>清空</Button>}
              </div>
            )}

            {isOpen && item.type === 'question' && (
              <>
                {picks.length > 0 && (
                  <>
                    <div className="flex flex-wrap gap-1.5">
                      {picks.map((o, k) => {
                        const { label } = splitOption(o);
                        const plan = !FIXED_OPTIONS.includes(label);
                        return btn(`=${k + 1}`, plan ? `${optionLetter(k + 1)}　${label.replace(RECOMMEND_MARK, '')}` : label, label.includes(RECOMMEND_MARK) ? 'primary' : 'secondary');
                      })}
                    </div>
                    <TextInput value={remark} onChange={setRemark} placeholder="选之前可以附一句备注（可选，会和你选的方案一起告诉它）" className="min-w-0" disabled={!daemonUp || busy !== null} />
                  </>
                )}
                <div className="flex gap-1.5">
                  <TextInput inputRef={answerRef} value={answer} onChange={setAnswer} placeholder={picks.length ? '都不是？写你自己的答案' : '写你的答案'} className="min-w-0 flex-1" disabled={!daemonUp || busy !== null} onEnter={() => { if (answer.trim()) void fire('=0', answer.trim()); }} />
                  <Button variant="primary" busy={busy === '=0'} disabled={!daemonUp || !answer.trim() || busy !== null} onClick={() => void fire('=0', answer.trim())}>回答</Button>
                </div>
              </>
            )}

            {(item.type !== 'question' || !isOpen) && (
              <div className="flex flex-wrap items-center gap-1.5">
                {isOpen && item.type === 'decide' && !item.gatedBy && item.rLevel !== 'R3' && btn('Y', '同意', 'primary', 'Y')}
                {isOpen && item.type === 'decide' && !item.gatedBy && item.rLevel === 'R3' && (
                  <Button variant="primary" disabled={!daemonUp || blocked || busy !== null} onClick={() => setDialog('confirm')}>
                    查看并确认…<span className="ml-0.5 text-2xs font-normal opacity-60">Y</span>
                  </Button>
                )}
                {isOpen && item.type === 'decide' && [
                  btn('N', '不要', 'secondary', 'N'),
                  btn('E', '我来接手', 'secondary', 'E'),
                  item.status === 'published' && btn('L', '以后再说', 'secondary', 'L'),
                ]}
                {isOpen && item.type === 'finding' && [btn('C', '有用', 'primary'), btn('D', '有用，多来点'), btn('A', '已经知道'), btn('B', '没用')]}
                {isOpen && item.type === 'candidate' && [btn('Y', '要这个方向', 'primary', 'Y'), btn('N', '不要', 'secondary', 'N')]}
                {item.canUndo && (
                  <Button variant="dangerSoft" disabled={!daemonUp} onClick={() => setDialog('undo')}>撤销这次落地</Button>
                )}
                <span className="ml-auto flex items-center gap-1">
                  {allowNote && (
                    <Button
                      small
                      variant={noteOpen || note.trim() ? 'secondary' : 'ghost'}
                      title="附一句时机或理由反馈 (M)"
                      onClick={() => { setNoteOpen((v) => !v); if (!noteOpen) setTimeout(() => noteRef.current?.focus(), 0); }}
                    >
                      {note.trim() ? '已附备注' : '备注'}
                    </Button>
                  )}
                  {item.recipe?.canDiff && (
                    <Button small variant="ghost" title="全屏查看改动 (D)" onClick={() => setDialog('diff')}>全屏改动</Button>
                  )}
                </span>
              </div>
            )}
          </div>
        </div>
      )}

      {dialog === 'confirm' && <ConfirmDialog item={item} onClose={closeDialog} onDone={(ok) => { if (ok) onDone(); reload(); }} onShow={onShow} />}
      {dialog === 'diff' && (
        <DiffDialog
          itemId={item.id}
          onClose={closeDialog}
          footerAction={
            isOpen && daemonUp && !blocked && item.type === 'decide' && !item.gatedBy && busy === null ? (
              item.rLevel === 'R3'
                ? <Button variant="primary" onClick={() => setDialog('confirm')}>去确认执行…</Button>
                : <Button variant="primary" onClick={() => { setDialog(null); void fire('Y'); }}>同意并落地</Button>
            ) : undefined
          }
        />
      )}
      {dialog === 'undo' && <UndoDialog item={item} onClose={closeDialog} onDone={reload} />}
    </div>
  );
}

function Review({ item }: { item: ItemView }) {
  const a = item.adversary;
  if (!a) return <span className="text-sm text-bad">没有复核结论：这条不能执行</span>;
  const ok = a.verdict === 'approve';
  return (
    <div className="space-y-1.5 text-sm leading-relaxed text-ink-soft">
      <div className="flex items-center gap-1.5">
        {ok ? <IconCheckCircle size={15} className="text-ok" /> : <IconAlert size={15} className="text-bad" />}
        <span className={cx('font-medium', ok ? 'text-ok' : 'text-bad')}>{ok ? '通过复核' : '复核未通过'}</span>
        <span className="text-xs text-mute">（{a.model}，{seconds(a.durationMs)}）</span>
      </div>
      {a.reasons.map((r) => <div key={r} className="selectable pl-5">· {r}</div>)}
      {a.checked.length > 0 && <div className="selectable pl-5 text-xs text-mute">核过：{a.checked.join('；')}</div>}
      {a.unverifiable.length > 0 && <div className="selectable pl-5 text-xs text-mute">验不了：{a.unverifiable.join('；')}</div>}
    </div>
  );
}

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
          <pre className="selectable mt-1.5 whitespace-pre-wrap break-words rounded-xl bg-fill px-4 py-3 font-mono text-xs leading-relaxed text-ink">{p.text}</pre>
        </div>
      ))}
      {item.recipe?.desktop && <div className="mt-5"><Notice tone="warn" title="它会替你在这个应用里点按钮、打字，点过的东西收不回">默认等你离开电脑几分钟后才动手，你一回来它就停。选“现在就执行”的话它会把应用带到前台马上开始，你可以在旁边看着，随时用紧急停止叫停。</Notice></div>}
      <div className="mt-5 rounded-xl border border-line bg-paper/60 px-4 py-3">
        <Label className="mb-1.5">对手复核</Label>
        <Review item={item} />
      </div>
      {item.whyNow && <div className="mt-5"><Label>为什么是现在</Label><div className="selectable mt-1 text-sm leading-relaxed text-ink-soft">{item.whyNow}</div></div>}
      {item.detail && <div className="mt-5"><Label className="mb-1">细节</Label><Markdown text={plainHints(item.detail)} /></div>}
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
