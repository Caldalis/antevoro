import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { Badge, Button, Dot, Kbd } from './components.tsx';
import { clock, cx, typeLabel } from './format.ts';
import { useLang, useT } from './i18n/index.ts';
import { IconChevronRight } from './icons.tsx';
import { tellSummary, type TellEntry, type TellState } from './tell.ts';
import type { ItemType } from '../api.ts';

export function Composer({ draft, setDraft, onSay, waiting, daemonUp, autoFocus, flat, inputRef }: {
  draft: string; setDraft: (v: string) => void; onSay: (text: string) => void; waiting: boolean; daemonUp: boolean; autoFocus?: boolean; flat?: boolean; inputRef?: RefObject<HTMLTextAreaElement | null>;
}) {
  const c = useT().composer;
  const localRef = useRef<HTMLTextAreaElement>(null);
  const box = inputRef ?? localRef;
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
  }, [draft, box]);
  const send = () => { const t = draft.trim(); if (!t || waiting) return; onSay(t); setDraft(''); };
  return (
    <div
      onMouseDown={(e) => { if (!(e.target as HTMLElement).closest('button, textarea')) { e.preventDefault(); box.current?.focus(); } }}
      className={cx('rounded-2xl border bg-raise transition-[border-color,box-shadow] duration-150 focus-within:border-ring focus-within:shadow-float', flat ? 'border-line-strong' : 'border-line shadow-card')}
    >
      <textarea
        ref={box}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        autoFocus={autoFocus}
        rows={1}
        spellCheck={false}
        placeholder={waiting ? c.placeholderWaiting : c.placeholderIdle}
        onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }}
        className="no-drag block max-h-56 w-full resize-none bg-transparent px-4 pb-1.5 pt-3.5 text-base leading-relaxed text-ink placeholder:text-faint focus:outline-none"
      />
      <div className="flex items-center gap-3 pb-2.5 pl-4 pr-2.5 pt-1">
        <span className="min-w-0 flex-1 truncate text-xs text-mute">
          {waiting ? c.hintWaiting : daemonUp ? c.hintUp : c.hintDown}
        </span>
        <span className="hidden shrink-0 items-center gap-1.5 text-2xs text-faint sm:flex"><Kbd>↵</Kbd>{c.keySend}<Kbd>⇧↵</Kbd>{c.keyNewline}</span>
        <Button variant="primary" small disabled={!draft.trim() || waiting} onClick={send} aria-label={c.send}>{c.send}</Button>
      </div>
    </div>
  );
}

function Elapsed({ since }: { since: number }) {
  const c = useT().composer;
  const [sec, setSec] = useState(() => Math.max(0, Math.floor((Date.now() - since) / 1000)));
  useEffect(() => {
    const id = setInterval(() => setSec(Math.max(0, Math.floor((Date.now() - since) / 1000))), 1000);
    return () => clearInterval(id);
  }, [since]);
  return <span className="tabular-nums text-mute">{sec < 60 ? c.elapsedSec(sec) : c.elapsedMinSec(Math.floor(sec / 60), sec % 60)}</span>;
}

function Turn({ entry, go }: { entry: TellEntry; go: (to: string) => void }) {
  const lang = useLang();
  const t = useT();
  const c = t.composer;
  const r = entry.result;
  const liveText = entry.liveHint === 'hands' ? t.shell.liveHands : entry.liveHint === 'inbox' ? t.shell.liveInbox : entry.liveHint === 'wake' ? t.shell.liveWake : c.thinkingDefault;
  return (
    <div className="animate-rise space-y-2.5">
      <div className="flex flex-col items-end">
        <div className="selectable max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-fill px-3.5 py-2 text-base leading-relaxed text-ink">{entry.text}</div>
        <span className="mt-1 pr-1 text-2xs tabular-nums text-faint">{clock(entry.at, lang)}</span>
      </div>
      <div className="flex items-start gap-2.5">
        <span className="mt-[0.45rem]"><Dot tone="brand" live={entry.waiting} /></span>
        <div className="min-w-0 flex-1">
          {entry.waiting && (
            <div className="space-y-0.5 text-sm leading-relaxed text-mute">
              <div className="flex items-center gap-2 text-ink-soft">
                <span>{liveText}</span>
                <Elapsed since={entry.startedAt} />
              </div>
              <div className="text-xs text-mute">{c.safeToLeave}</div>
            </div>
          )}
          {r && <div className="selectable whitespace-pre-wrap text-base leading-relaxed text-ink-soft">{tellSummary(r, lang)}</div>}
          {r?.state === 'done' && r.items.length > 0 && (
            <div className="mt-2 space-y-1">
              {r.items.map((i) => (
                <button key={i.id} type="button" onClick={() => go(`inbox/${i.id}`)} className="no-drag group flex w-full items-center gap-2 rounded-xl border border-line bg-raise px-3 py-2 text-left shadow-xs transition-[border-color,background-color] hover:border-line-strong hover:bg-hover active:bg-press">
                  <Badge>{typeLabel(i.type as ItemType, lang)}</Badge>
                  <span className="min-w-0 flex-1 truncate text-sm text-ink">{i.title}</span>
                  <IconChevronRight size={13} className="shrink-0 text-faint transition-transform group-hover:translate-x-0.5 group-hover:text-ink-soft" />
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function TellEcho({ state, go, compact, onClear }: { state: TellState; go: (to: string) => void; compact?: boolean; onClear?: () => void }) {
  const c = useT().composer;
  const [expanded, setExpanded] = useState(false);
  const all = state.history;
  if (!all.length) return null;
  const shown = compact && !expanded && all.length > 1 ? all.slice(-1) : all;
  const hiddenCount = all.length - shown.length;
  return (
    <div className="space-y-4">
      {(hiddenCount > 0 || (onClear && !state.waiting && all.length > 0)) && (
        <div className="flex items-center justify-between text-xs text-mute">
          {hiddenCount > 0
            ? <button type="button" onClick={() => setExpanded(true)} className="rounded-md px-1.5 py-0.5 text-mute transition-colors hover:bg-hover hover:text-ink">{c.expandEarlier(hiddenCount)}</button>
            : compact && expanded && all.length > 1
              ? <button type="button" onClick={() => setExpanded(false)} className="rounded-md px-1.5 py-0.5 text-mute transition-colors hover:bg-hover hover:text-ink">{c.collapseEarlier}</button>
              : <span />}
          {onClear && !state.waiting && <button type="button" onClick={onClear} className="rounded-md px-1.5 py-0.5 text-faint transition-colors hover:bg-hover hover:text-ink">{c.clearHistory}</button>}
        </div>
      )}
      {shown.map((entry) => <Turn key={entry.id} entry={entry} go={go} />)}
    </div>
  );
}
