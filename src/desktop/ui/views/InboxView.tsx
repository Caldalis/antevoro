import { useCallback, useEffect, useRef, useState } from 'react';
import { call } from '../bridge.ts';
import { dialogOpen, typing, useKeys, useQuery } from '../hooks.ts';
import { Badge, Button, Dot, Empty, Kbd, Label, Loading, Notice, PageHeader, Spinner, Tabs, TextInput } from '../components.tsx';
import { Dialog, useToast } from '../overlays.tsx';
import { Markdown } from '../Markdown.tsx';
import { ago, badgeInfos, capabilityLabel, clock, cx, plainDetail, plainHints, rLabel, reactionLabel, seconds, typeLabel } from '../format.ts';
import { useLang, useT } from '../i18n/index.ts';
import { IconAlert, IconCheckCircle } from '../icons.tsx';
import { DiffDialog, InlineDiffSection } from './DiffPanel.tsx';
import type { ItemView } from '../../api.ts';
import { splitOption, optionLetter, isFixedOption, isSkipOption, hasRecommendMark, stripRecommendMark } from '../../../shared/options.ts';

type Tab = 'open' | 'recent';
const reported = new Map<string, string>();
const NEEDS_YOU = new Set(['decide', 'question']);

export function InboxView({ selected, action, onSelect, daemonUp, halted }: { selected: string | null; action?: string | null; onSelect: (id: string | null) => void; daemonUp: boolean; halted: boolean }) {
  const q = useQuery('inbox.list', null, ['inbox']);
  const toast = useToast();
  const lang = useLang();
  const t = useT();
  const ti = t.inbox;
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

  const pickTab = (tb: Tab) => { setManual(tb); const first = (tb === 'open' ? open : recent)[0]; if (first) onSelect(first.id); };

  const markVisible = useCallback(() => {
    if (tab !== 'open' || !document.hasFocus() || document.hidden) return;
    const fresh: string[] = [];
    for (const item of open) {
      if (item.status !== 'published') continue;
      if (item.unseen === false) { reported.delete(item.id); continue; }
      const token = item.nudgedAt ?? item.publishedAt ?? '';
      if (reported.get(item.id) === token) continue;
      reported.set(item.id, token);
      fresh.push(item.id);
    }
    if (!fresh.length) return;
    void call('inbox.seen', { ids: fresh }).catch(() => {
      for (const id of fresh) reported.delete(id);
    });
  }, [tab, open]);

  useEffect(() => {
    markVisible();
    window.addEventListener('focus', markVisible);
    document.addEventListener('visibilitychange', markVisible);
    return () => {
      window.removeEventListener('focus', markVisible);
      document.removeEventListener('visibilitychange', markVisible);
    };
  }, [markVisible]);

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
        title: r.ok ? `${reactionLabel(reaction, lang)}${lang === 'zh' ? '：' : ': '}${item.title}` : t.common.failed,
        detail: plainDetail(r.detail, lang),
        ...(r.ok ? { action: { label: t.common.view, run: () => onSelect(item.id) } } : {}),
      });
      if (r.ok && currentIdRef.current === item.id) moveOn(item.id);
    } catch (e) {
      toast({ tone: 'bad', title: t.common.failed, detail: (e as Error).message });
    }
    pendingRef.current.delete(item.id);
    setPending((p) => { const n = { ...p }; delete n[item.id]; return n; });
    q.reload();
    return ok;
  }, [toast, onSelect, moveOn, q, lang, t]);

  return (
    <div className="flex h-full flex-col">
      <PageHeader title={ti.title}>
        <Tabs value={tab} onChange={pickTab} options={[{ value: 'open', label: ti.tabOpen, count: waiting }, { value: 'recent', label: ti.tabRecent }]} />
        {list.length > 0 && (
          <div className="ml-auto hidden items-center gap-1.5 text-2xs text-faint lg:flex">
            <Kbd>↑</Kbd><Kbd>↓</Kbd><span>{ti.keySwitch}</span>
            <Kbd>⌘↵</Kbd><span>{ti.keyPrimary}</span>
          </div>
        )}
      </PageHeader>
      {q.loading && !q.data ? <Loading /> : q.error && !q.data ? <Empty title={ti.loadError} action={<Button onClick={q.reload}>{t.common.retry}</Button>}>{q.error}</Empty> : !list.length ? (
        tab === 'open'
          ? <Empty title={ti.emptyOpenTitle}>{ti.emptyOpenBody}</Empty>
          : <Empty title={ti.emptyRecentTitle} />
      ) : (
        <div className="flex min-h-0 flex-1">
          <div className="w-[276px] shrink-0 space-y-1 overflow-auto border-r border-line bg-paper/60 p-2.5 xl:w-[316px]">
            {list.map((i, k) => (
              <div key={i.id}>
                {tab === 'open' && k === firstHeld && <div className="px-3 pb-1.5 pt-4 text-2xs text-faint">{ti.heldDivider(open.length - firstHeld)}</div>}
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
  const lang = useLang();
  const ti = useT().inbox;
  const row = useRef<HTMLButtonElement>(null);
  useEffect(() => { if (active) row.current?.scrollIntoView({ block: 'nearest' }); }, [active]);
  const done = item.status === 'reacted';
  const fresh = item.status === 'published';
  const marks = badgeInfos(item.badges, lang);
  const badMark = marks.find((b) => b.tone === 'bad');
  const okMark = !badMark ? marks.find((b) => b.tone === 'ok') : undefined;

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
            {typeLabel(item.type, lang)}
            {item.rLevel === 'R3' && <span className="font-medium text-bad"> · {rLabel('R3', lang)}</span>}
            {item.rLevel && item.rLevel !== 'R3' && <span> · {rLabel(item.rLevel, lang)}</span>}
            {badMark && <span className="text-bad"> · {badMark.label}</span>}
            {okMark && <span className="text-ok"> · {okMark.label}</span>}
            {done && <span className={item.undoneAt ? 'text-warn' : undefined}> · {item.undoneAt ? ti.undone : reactionLabel(item.reaction, lang)}</span>}
          </span>
          <span className="shrink-0 tabular-nums text-faint">{busy ? ti.processing : ago(done ? item.reactedAt : item.publishedAt, lang)}</span>
        </span>
        {item.goal && <span className="mt-0.5 block truncate text-2xs text-faint">{ti.forGoal(item.goal)}</span>}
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
  const lang = useLang();
  const t = useT();
  const ti = t.inbox;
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
      const timer = setTimeout(() => answerRef.current?.focus(), 0);
      onShow();
      return () => clearTimeout(timer);
    }
  }, [action, item.id, item.type, item.rLevel, item.gatedBy, item.recipe?.canDiff, isOpen, daemonUp, blocked, onShow]);

  const closeDialog = () => { setDialog(null); if (action) onShow(); };

  const fire = async (reaction: string, text?: string) => {
    const txt = text ?? (item.type === 'question' && reaction !== '=0' && remark.trim() ? remark.trim() : undefined);
    const ok = await onReact(item, reaction, { ...(txt !== undefined ? { text: txt } : {}), ...(note.trim() ? { note: note.trim() } : {}) });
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

  const marks = badgeInfos(item.badges, lang);
  const actionable = (isOpen && item.type !== 'status') || item.recipe?.canDiff || item.canUndo;
  const allowNote = isOpen && item.type !== 'status' && item.type !== 'question';

  const canAct = isOpen && daemonUp && busy === null;
  const primary: { label: string; run: () => void } | null = !canAct ? null
    : item.type === 'decide' && !item.gatedBy && !blocked ? (item.rLevel === 'R3' ? { label: ti.reviewAndConfirm, run: () => setDialog('confirm') } : { label: ti.approve, run: () => void fire('Y') })
    : item.type === 'finding' ? { label: ti.useful, run: () => void fire('C') }
    : item.type === 'candidate' ? { label: ti.adoptGoal, run: () => void fire('Y') }
    : item.type === 'question' && answer.trim() ? { label: ti.answerBtn, run: () => void fire('=0', answer.trim()) }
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

  const displayFixed = (label: string) => (isSkipOption(label) ? ti.skipOption : label);

  return (
    <div className="flex h-full flex-col">
      <div className="min-h-0 flex-1 overflow-auto">
        <article className="mx-auto max-w-[46rem] px-6 pb-8 pt-7 xl:px-10 xl:pt-8">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-mute">
            <Badge tone={item.type === 'decide' ? 'info' : 'neutral'}>{typeLabel(item.type, lang)}</Badge>
            {item.capability && <span>{capabilityLabel(item.capability, lang)}</span>}
            <span>· {isOpen ? ti.addedAt(clock(item.publishedAt, lang)) : `${clock(item.reactedAt, lang)} · ${item.undoneAt ? ti.undone : reactionLabel(item.reaction, lang)}`}</span>
            {item.status === 'held' && item.heldUntil && <span>· {ti.heldUntil(clock(item.heldUntil, lang))}</span>}
          </div>
          <h2 className="selectable mt-2.5 text-2xl font-semibold leading-snug tracking-tight text-ink">{item.title}</h2>
          {item.goal && <div className="selectable mt-1.5 text-sm text-mute">{ti.forGoal(item.goal)}</div>}
          {(item.rLevel || marks.length > 0) && (
            <div className="mt-4 flex flex-wrap gap-1.5">
              {item.rLevel && <Badge tone={item.rLevel === 'R3' ? 'bad' : item.rLevel === 'R2' ? 'warn' : 'neutral'}>{rLabel(item.rLevel, lang)}</Badge>}
              {marks.map((b) => <Badge key={b.raw} tone={b.tone}>{b.label}</Badge>)}
            </div>
          )}

          {item.gatedBy && <div className="mt-5"><Notice tone="warn" title={ti.gatedTitle(item.gatedBy)}>{ti.gatedBody}</Notice></div>}

          {item.recipe && (
            <div className="mt-5 rounded-2xl border border-line bg-raise px-4 py-3.5 shadow-card">
              <Label>{ti.recipeHeading}</Label>
              <div className="selectable mt-1.5 whitespace-pre-wrap break-words text-base leading-relaxed text-ink">{item.recipe.describe}</div>
            </div>
          )}

          {item.recipe?.canDiff && <InlineDiffSection itemId={item.id} onOpenFull={() => setDialog('diff')} />}

          {item.type === 'question' && picks.some((o) => !isFixedOption(splitOption(o).label)) && (
            <div className="mt-5 space-y-2">
              {picks.map((o, k) => {
                const { label, detail } = splitOption(o);
                if (isFixedOption(label)) return null;
                return (
                  <div key={k} className="rounded-2xl border border-line bg-raise px-4 py-3.5 shadow-card">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-semibold text-ink">{optionLetter(k + 1)}</span>
                      <span className="selectable text-base font-medium text-ink">{stripRecommendMark(label)}</span>
                      {hasRecommendMark(label) && <Badge tone="info">{ti.recommended}</Badge>}
                    </div>
                    {detail && <div className="selectable mt-1.5 whitespace-pre-wrap break-words text-sm leading-relaxed text-ink-soft">{detail}</div>}
                  </div>
                );
              })}
            </div>
          )}

          {item.whyNow && (
            <div className="mt-5 rounded-xl bg-fill/75 px-4 py-3">
              <Label>{ti.whyNow}</Label>
              <div className="selectable mt-1 whitespace-pre-wrap break-words text-sm leading-relaxed text-ink-soft">{item.whyNow}</div>
            </div>
          )}

          {item.detail && (
            <div className="mt-6">
              <Label className="mb-1.5">{ti.detail}</Label>
              <Markdown text={plainHints(item.detail, lang)} />
            </div>
          )}

          {item.adversary && (
            <div className="mt-6 rounded-2xl border border-line bg-raise px-4 py-3.5 shadow-card">
              <Label className="mb-2">{ti.adversaryReview}</Label>
              <Review item={item} />
            </div>
          )}
        </article>
      </div>

      {actionable && (
        <div className="relative shrink-0 px-6 pb-5 pt-1 xl:px-10 before:pointer-events-none before:absolute before:inset-x-0 before:-top-8 before:h-8 before:bg-linear-to-t before:from-paper before:to-transparent">
          <div className="mx-auto max-w-[46rem] space-y-2.5 rounded-2xl border border-line bg-raise/95 p-3 shadow-float backdrop-blur-md">
            {isOpen && !daemonUp && <div className="px-1 text-xs text-warn">{ti.daemonDownWarn}</div>}
            {isOpen && daemonUp && blocked && <div className="px-1 text-xs text-bad">{ti.haltedWarn}</div>}
            {busy && (
              <div className="flex items-center gap-2 rounded-xl bg-fill px-3 py-2 text-xs text-ink-soft">
                <Spinner />
                <span>{busy === 'Y' ? ti.busyLanding : ti.busyReacting}</span>
              </div>
            )}

            {allowNote && noteOpen && (
              <div className="flex items-center gap-2">
                <TextInput
                  inputRef={noteRef}
                  value={note}
                  onChange={setNote}
                  placeholder={ti.notePlaceholder}
                  className="min-w-0 flex-1"
                  disabled={!daemonUp || busy !== null}
                />
                {note && <Button small variant="ghost" onClick={() => setNote('')}>{t.common.clear}</Button>}
              </div>
            )}

            {isOpen && item.type === 'question' && (
              <>
                {picks.length > 0 && (
                  <>
                    <div className="flex flex-wrap gap-1.5">
                      {picks.map((o, k) => {
                        const { label } = splitOption(o);
                        const plan = !isFixedOption(label);
                        const sep = lang === 'zh' ? '　' : ' · ';
                        return btn(`=${k + 1}`, plan ? `${optionLetter(k + 1)}${sep}${stripRecommendMark(label)}` : displayFixed(label), hasRecommendMark(label) ? 'primary' : 'secondary');
                      })}
                    </div>
                    <TextInput value={remark} onChange={setRemark} placeholder={ti.remarkPlaceholder} className="min-w-0 w-full" disabled={!daemonUp || busy !== null} />
                  </>
                )}
                <div className="flex gap-1.5">
                  <TextInput inputRef={answerRef} value={answer} onChange={setAnswer} placeholder={picks.length ? ti.answerOwnPlaceholder : ti.answerPlaceholder} className="min-w-0 flex-1" disabled={!daemonUp || busy !== null} onEnter={() => { if (answer.trim()) void fire('=0', answer.trim()); }} />
                  <Button variant="primary" busy={busy === '=0'} disabled={!daemonUp || !answer.trim() || busy !== null} onClick={() => void fire('=0', answer.trim())}>{ti.answerBtn}</Button>
                </div>
              </>
            )}

            {(item.type !== 'question' || !isOpen) && (
              <div className="flex flex-wrap items-center gap-1.5">
                {isOpen && item.type === 'decide' && !item.gatedBy && item.rLevel !== 'R3' && btn('Y', ti.approve, 'primary', 'Y')}
                {isOpen && item.type === 'decide' && !item.gatedBy && item.rLevel === 'R3' && (
                  <Button variant="primary" disabled={!daemonUp || blocked || busy !== null} onClick={() => setDialog('confirm')}>
                    {ti.reviewAndConfirmBtn}<span className="ml-0.5 text-2xs font-normal opacity-60">Y</span>
                  </Button>
                )}
                {isOpen && item.type === 'decide' && [
                  btn('N', ti.reject, 'secondary', 'N'),
                  btn('E', ti.takeOver, 'secondary', 'E'),
                  item.status === 'published' && btn('L', ti.later, 'secondary', 'L'),
                ]}
                {isOpen && item.type === 'finding' && [btn('C', ti.useful, 'primary'), btn('D', ti.usefulMore), btn('A', ti.alreadyKnew), btn('B', ti.notUseful)]}
                {isOpen && item.type === 'candidate' && [btn('Y', ti.adoptGoal, 'primary', 'Y'), btn('N', ti.reject, 'secondary', 'N')]}
                {item.canUndo && (
                  <Button variant="dangerSoft" disabled={!daemonUp} onClick={() => setDialog('undo')}>{ti.undoLanding}</Button>
                )}
                <span className="ml-auto flex items-center gap-1">
                  {allowNote && (
                    <Button
                      small
                      variant={noteOpen || note.trim() ? 'secondary' : 'ghost'}
                      title={ti.noteTooltip}
                      onClick={() => { setNoteOpen((v) => !v); if (!noteOpen) setTimeout(() => noteRef.current?.focus(), 0); }}
                    >
                      {note.trim() ? ti.noteAttached : ti.noteBtn}
                    </Button>
                  )}
                  {item.recipe?.canDiff && (
                    <Button small variant="ghost" title={ti.fullDiffTooltip} onClick={() => setDialog('diff')}>{ti.fullDiffBtn}</Button>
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
                ? <Button variant="primary" onClick={() => setDialog('confirm')}>{ti.goConfirm}</Button>
                : <Button variant="primary" onClick={() => { setDialog(null); void fire('Y'); }}>{ti.approveAndLand}</Button>
            ) : undefined
          }
        />
      )}
      {dialog === 'undo' && <UndoDialog item={item} onClose={closeDialog} onDone={reload} />}
    </div>
  );
}

function Review({ item }: { item: ItemView }) {
  const lang = useLang();
  const ti = useT().inbox;
  const a = item.adversary;
  if (!a) return <span className="text-sm text-bad">{ti.noVerdict}</span>;
  const ok = a.verdict === 'approve';
  const joiner = lang === 'zh' ? '；' : '; ';
  return (
    <div className="space-y-1.5 text-sm leading-relaxed text-ink-soft">
      <div className="flex items-center gap-1.5">
        {ok ? <IconCheckCircle size={15} className="text-ok" /> : <IconAlert size={15} className="text-bad" />}
        <span className={cx('font-medium', ok ? 'text-ok' : 'text-bad')}>{ok ? ti.reviewApproved : ti.reviewRejected}</span>
        <span className="text-xs text-mute">{ti.reviewMeta(a.model, seconds(a.durationMs, lang))}</span>
      </div>
      {a.reasons.map((r) => <div key={r} className="selectable pl-5">· {r}</div>)}
      {a.checked.length > 0 && <div className="selectable pl-5 text-xs text-mute">{ti.reviewChecked(a.checked.join(joiner))}</div>}
      {a.unverifiable.length > 0 && <div className="selectable pl-5 text-xs text-mute">{ti.reviewUnverifiable(a.unverifiable.join(joiner))}</div>}
    </div>
  );
}

function ConfirmDialog({ item, onClose, onDone, onShow }: { item: ItemView; onClose: () => void; onDone: (ok: boolean) => void; onShow: () => void }) {
  const toast = useToast();
  const lang = useLang();
  const t = useT();
  const ti = t.inbox;
  const cd = ti.confirmDialog;
  const [read, setRead] = useState(false);
  const [busy, setBusy] = useState<'later' | 'now' | null>(null);
  const approved = item.adversary?.verdict === 'approve';
  const run = async (now: boolean) => {
    setBusy(now ? 'now' : 'later');
    let ok = false;
    try {
      const r = await call('inbox.confirm', { itemId: item.id, now });
      ok = r.ok;
      toast({ tone: r.ok ? 'ok' : 'bad', title: r.ok ? cd.confirmedTitle : cd.notExecutedTitle, detail: plainDetail(r.detail, lang), ...(r.ok ? { action: { label: t.common.view, run: onShow } } : {}) });
      if (r.ok) onClose();
    } catch (e) { toast({ tone: 'bad', title: cd.notExecutedTitle, detail: (e as Error).message }); }
    setBusy(null);
    onDone(ok);
  };
  return (
    <Dialog wide title={cd.title} onClose={onClose} footer={<>
      <label className={cx('mr-auto flex items-center gap-2 text-sm text-ink-soft', !approved && 'opacity-50')}><input type="checkbox" checked={read} disabled={!approved} onChange={(e) => setRead(e.target.checked)} />{cd.checkbox}</label>
      <Button onClick={onClose}>{cd.notNow}</Button>
      {item.recipe?.desktop && <Button variant="dangerSoft" busy={busy === 'now'} disabled={!read || !approved || busy === 'later'} onClick={() => void run(true)}>{cd.runNow}</Button>}
      <Button variant="danger" busy={busy === 'later'} disabled={!read || !approved || busy === 'now'} onClick={() => void run(false)}>{item.recipe?.desktop ? cd.runAway : cd.confirmRun}</Button>
    </>}>
      {!approved && <div className="mb-4"><Notice tone="bad" title={cd.rejectedBanner} /></div>}
      <div className="selectable text-md font-semibold leading-snug text-ink">{item.title}</div>
      {(item.confirm ?? []).map((p) => (
        <div key={p.label} className="mt-5">
          <Label>{p.label}</Label>
          <pre className="selectable mt-1.5 whitespace-pre-wrap break-words rounded-xl bg-fill px-4 py-3 font-mono text-xs leading-relaxed text-ink">{p.text}</pre>
        </div>
      ))}
      {item.recipe?.desktop && <div className="mt-5"><Notice tone="warn" title={cd.desktopWarnTitle}>{cd.desktopWarnBody}</Notice></div>}
      <div className="mt-5 rounded-xl border border-line bg-paper/60 px-4 py-3">
        <Label className="mb-1.5">{ti.adversaryReview}</Label>
        <Review item={item} />
      </div>
      {item.whyNow && <div className="mt-5"><Label>{ti.whyNow}</Label><div className="selectable mt-1 text-sm leading-relaxed text-ink-soft">{item.whyNow}</div></div>}
      {item.detail && <div className="mt-5"><Label className="mb-1">{ti.detail}</Label><Markdown text={plainHints(item.detail, lang)} /></div>}
    </Dialog>
  );
}

function UndoDialog({ item, onClose, onDone }: { item: ItemView; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const lang = useLang();
  const t = useT();
  const ud = t.inbox.undoDialog;
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const r = await call('inbox.undo', { itemId: item.id, note: note.trim() });
      toast({ tone: r.ok ? 'ok' : 'bad', title: r.ok ? ud.doneTitle : ud.failedTitle, detail: plainDetail(r.detail, lang) });
      if (r.ok) onClose();
    } catch (e) { toast({ tone: 'bad', title: ud.failedTitle, detail: (e as Error).message }); }
    setBusy(false);
    onDone();
  };
  return (
    <Dialog title={ud.title(item.title)} onClose={onClose} footer={<><Button onClick={onClose}>{t.common.cancel}</Button><Button variant="danger" busy={busy} onClick={() => void run()}>{ud.confirm}</Button></>}>
      <p className="text-base leading-relaxed text-ink-soft">{ud.body}</p>
      <Label className="mt-4">{ud.whyLabel}</Label>
      <TextInput value={note} onChange={setNote} onEnter={() => void run()} className="mt-1.5 w-full" autoFocus />
    </Dialog>
  );
}
