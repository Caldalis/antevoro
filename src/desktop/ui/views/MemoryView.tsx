import { useEffect, useState } from 'react';
import { useQuery } from '../hooks.ts';
import { Badge, Button, Empty, Label, Loading, PageHeader, Segmented, TextButton, TextInput } from '../components.tsx';
import { Dialog } from '../overlays.tsx';
import { openTell } from '../tell.ts';
import { ago, clock, cx, percent } from '../format.ts';
import { useLang, useT } from '../i18n/index.ts';
import { IconArrowLeft, IconClose, IconSearch } from '../icons.tsx';
import type { MemoryEntry } from '../../api.ts';

export function MemoryView({ selected, go }: { selected: string | null; go: (to: string) => void }) {
  const tm = useT().memory;
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [layer, setLayer] = useState<'all' | 'fact' | 'experience'>('all');
  const [includeInactive, setIncludeInactive] = useState(false);
  const [review, setReview] = useState(false);
  useEffect(() => { const timer = setTimeout(() => setQuery(text), 220); return () => clearTimeout(timer); }, [text]);
  const q = useQuery('memory.list', { query, layer, includeInactive });
  const rows = q.data ?? [];

  return (
    <div className="flex h-full flex-col">
      <PageHeader title={tm.title}>
        <div className="min-w-0 flex-1 truncate text-xs text-mute">{tm.subtitle}</div>
        <Button small onClick={() => setReview(true)}>{tm.healthCheckBtn}</Button>
      </PageHeader>

      <div className="shrink-0 border-b border-line bg-paper/60 px-6 py-2.5">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-2.5">
          <div className="no-drag relative min-w-48 flex-1 sm:max-w-xs" onKeyDown={(e) => { if (e.key === 'Escape' && text) { e.stopPropagation(); setText(''); } }}>
            <IconSearch size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-mute" />
            <TextInput value={text} onChange={setText} placeholder={tm.searchPlaceholder} className={cx('w-full pl-8', text && 'pr-8')} />
            {text && (
              <button type="button" onClick={() => setText('')} aria-label={tm.clearSearch} title={tm.clearSearchTitle} className="absolute right-1.5 top-1/2 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-mute transition-colors hover:bg-hover hover:text-ink">
                <IconClose size={12} />
              </button>
            )}
          </div>
          <Segmented value={layer} onChange={setLayer} options={[{ value: 'all', label: tm.layerAll }, { value: 'fact', label: tm.layerFact }, { value: 'experience', label: tm.layerExp }]} />
          <Button small variant={includeInactive ? 'secondary' : 'ghost'} aria-pressed={includeInactive} onClick={() => setIncludeInactive(!includeInactive)}>
            {includeInactive ? tm.includeInactive : tm.activeOnly}
          </Button>
          {q.data && <span className="ml-auto text-xs tabular-nums text-faint">{tm.count(rows.length)}</span>}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {q.loading && !q.data ? <Loading /> : !rows.length ? (
          <Empty title={query ? tm.emptySearchTitle : tm.emptyTitle} action={query ? <Button onClick={() => setText('')}>{tm.clearSearchBtn}</Button> : undefined}>
            {query ? undefined : tm.emptyBody}
          </Empty>
        ) : (
          <div className="mx-auto max-w-5xl animate-rise space-y-1 px-6 py-4">
            {rows.map((m) => <MemoryRow key={m.id} m={m} onClick={() => go(`memory/${m.id}`)} />)}
          </div>
        )}
      </div>

      {selected && <MemoryDialog id={selected} onClose={() => go('memory')} go={go} />}
      {review && <ReviewDialog onClose={() => setReview(false)} />}
    </div>
  );
}

function MemoryRow({ m, onClick }: { m: MemoryEntry; onClick: () => void }) {
  const tm = useT().memory;
  return (
    <button type="button" onClick={onClick} className={cx('no-drag block w-full rounded-xl px-3.5 py-2.5 text-left transition-colors duration-150 hover:bg-hover active:bg-press', m.status !== 'active' && 'opacity-60')}>
      <div className="line-clamp-2 text-base leading-relaxed text-ink">{m.text}</div>
      <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-mute">
        <Badge tone={m.layer === 'fact' ? 'info' : 'neutral'}>{m.layer === 'fact' ? tm.layerFact : tm.layerExp}</Badge>
        {m.status !== 'active' && <Badge tone="warn">{tm.statuses[m.status] ?? m.status}</Badge>}
        <span>{tm.sources[m.sourceType] ?? m.sourceType} · {tm.confidence(percent(m.confidence))}</span>
        {m.tags.map((tg) => <span key={tg} className="text-faint">#{tg}</span>)}
        <span className="ml-auto shrink-0 tabular-nums text-faint">{m.recallCount ? tm.recalledTimes(m.recallCount) : tm.neverRecalled}</span>
      </div>
    </button>
  );
}

function MemoryDetailBody({ id, onOpenId, onCorrect }: { id: string; onOpenId: (nextId: string) => void; onCorrect: (entry: MemoryEntry) => void }) {
  const lang = useLang();
  const t = useT();
  const tm = t.memory;
  const q = useQuery('memory.get', { id });
  const d = q.data;
  const line = (label: string, body: React.ReactNode) => (
    <div className="flex gap-4 border-b border-line py-2.5 last:border-b-0">
      <div className="w-24 shrink-0 text-xs leading-[1.3125rem] text-mute">{label}</div>
      <div className="selectable min-w-0 flex-1 break-words text-sm leading-relaxed text-ink-soft">{body}</div>
    </div>
  );
  if (q.loading && !d) return <Loading />;
  if (!d) return <Empty title={tm.notFound} />;
  const who = d.entry.by === 'user' ? t.common.you : d.entry.by === 'chief' ? t.common.assistant : t.common.system;
  const sep = lang === 'zh' ? '：' : ': ';
  const listJoin = lang === 'zh' ? '、' : ', ';
  return (
    <>
      <div className="selectable rounded-xl bg-fill/75 px-4 py-3 text-md leading-relaxed text-ink">{d.entry.text}</div>
      <div className="mt-4">
        {line(tm.detailType, `${d.entry.layer === 'fact' ? tm.layerFact : tm.layerExp} · ${tm.statuses[d.entry.status] ?? d.entry.status}`)}
        {line(tm.detailSource, `${tm.sources[d.entry.sourceType] ?? d.entry.sourceType}${d.entry.sourceRef ? `${sep}${d.entry.sourceRef}` : ''}`)}
        {line(tm.detailConfidence, percent(d.entry.confidence))}
        {line(tm.detailRecorded, tm.recordedBy(clock(d.entry.createdAt, lang), who))}
        {line(tm.detailRecall, d.entry.recallCount ? tm.recallSummary(d.entry.recallCount, ago(d.entry.lastRecalledAt, lang)) : tm.neverRecalledDetail)}
        {d.entry.tags.length > 0 && line(tm.detailTags, d.entry.tags.join(listJoin))}
        {d.entry.archivedWhy && line(tm.detailArchiveWhy, d.entry.archivedWhy)}
        {d.entry.supersededBy && line(tm.detailSupersededBy, <TextButton onClick={() => onOpenId(d.entry.supersededBy!)}>{tm.viewReplacement}</TextButton>)}
      </div>
      {d.chain.length > 0 && (
        <div className="mt-5">
          <Label>{tm.supersededChain}</Label>
          {d.chain.map((o) => <div key={o.id} className="selectable mt-1.5 rounded-xl bg-fill/75 px-3.5 py-2 text-sm leading-relaxed text-ink-soft"><span className="text-mute">{clock(o.createdAt, lang)}{lang === 'zh' ? '　' : ' · '}</span>{o.text}</div>)}
        </div>
      )}
      <div className="mt-5 flex items-center justify-between gap-3 rounded-xl border border-line bg-paper/60 px-3.5 py-2.5 text-xs text-mute">
        <span>{tm.correctHint}</span>
        <Button small onClick={() => onCorrect(d.entry)}>{tm.correctBtn}</Button>
      </div>
    </>
  );
}

function MemoryDialog({ id, onClose, go }: { id: string; onClose: () => void; go: (to: string) => void }) {
  const tm = useT().memory;
  const correct = (entry: MemoryEntry) => {
    const snippet = entry.text.length > 48 ? `${entry.text.slice(0, 48)}…` : entry.text;
    onClose();
    openTell(tm.correctPrefill(snippet));
  };
  return (
    <Dialog title={tm.dialogTitle} onClose={onClose}>
      <MemoryDetailBody id={id} onOpenId={(next) => go(`memory/${next}`)} onCorrect={correct} />
    </Dialog>
  );
}

function ReviewDialog({ onClose }: { onClose: () => void }) {
  const lang = useLang();
  const tm = useT().memory;
  const rd = tm.reviewDialog;
  const q = useQuery('memory.review', null);
  const [inspectId, setInspectId] = useState<string | null>(null);
  const r = q.data;
  const link = (id: string) => <TextButton key={id} className="font-mono text-xs" onClick={() => setInspectId(id)}>{id}</TextButton>;
  const group = (title: string, hint: string, rows: React.ReactNode[]) => rows.length > 0 && (
    <div className="mb-5"><div className="text-sm font-semibold text-ink">{title} <span className="font-normal text-mute">{rows.length}</span></div><div className="mb-1.5 text-xs text-mute">{hint}</div>{rows.map((row, k) => <div key={k} className="selectable border-b border-line py-2 text-sm text-ink-soft last:border-b-0">{row}</div>)}</div>
  );

  const correct = (entry: MemoryEntry) => {
    const snippet = entry.text.length > 48 ? `${entry.text.slice(0, 48)}…` : entry.text;
    onClose();
    openTell(tm.correctPrefill(snippet));
  };
  const sp = lang === 'zh' ? '　' : ' · ';
  const sep = lang === 'zh' ? '：' : ': ';

  return (
    <Dialog
      wide
      title={inspectId ? (
        <span className="inline-flex items-center gap-2">
          <button type="button" onClick={() => setInspectId(null)} className="inline-flex items-center gap-1 rounded-lg px-1.5 py-0.5 text-xs font-medium text-mute transition-colors hover:bg-hover hover:text-ink">
            <IconArrowLeft size={13} />{rd.back}
          </button>
          <span className="text-faint">/</span>
          <span>{tm.dialogTitle}</span>
        </span>
      ) : rd.title}
      onClose={onClose}
    >
      {inspectId ? (
        <MemoryDetailBody id={inspectId} onOpenId={setInspectId} onCorrect={correct} />
      ) : q.loading && !r ? <Loading /> : !r ? <Empty title={rd.loadError}>{q.error}</Empty> : (
        <>
          <div className="mb-5 grid grid-cols-2 gap-2.5 sm:grid-cols-5">
            {([[rd.statFacts, r.volume.facts], [rd.statExperiences, r.volume.experiences], [rd.statSuperseded, r.volume.superseded], [rd.statArchived, r.volume.archived], [rd.statNeverRecalled, r.volume.neverRecalled]] as const).map(([l, n]) => (
              <div key={l} className="rounded-xl bg-fill/80 px-3.5 py-2.5">
                <div className="text-xs text-mute">{l}</div>
                <div className="mt-0.5 text-xl font-semibold tabular-nums tracking-tight text-ink">{n}</div>
              </div>
            ))}
          </div>
          {group(rd.staleTitle, rd.staleHint, r.stale.map((s) => <>{link(s.id)}{sp}{rd.staleRow(s.idleDays, percent(s.confidence))}</>))}
          {group(rd.danglingTitle, rd.danglingHint, r.dangling.map((d) => <>{link(d.id)}{sp}{d.ref}{sep}{d.why}</>))}
          {group(rd.conflictsTitle, rd.conflictsHint, r.conflicts.map((c) => <>{link(c.a)} {rd.conflictsAnd} {link(c.b)}{sp}{c.why}{c.tag ? ` (#${c.tag})` : ''}</>))}
          {group(rd.chainsTitle, rd.chainsHint, r.chains.map((c) => <>{link(c.id)}{sp}{rd.chainsRow(c.versions, clock(c.since, lang))}</>))}
          {!r.stale.length && !r.dangling.length && !r.conflicts.length && !r.chains.length && <div className="py-6 text-center text-sm text-mute">{rd.allClear}</div>}
          <div className="pt-2 text-xs text-mute">{rd.dbFooter(r.volume.dbMb.toFixed(1), r.volume.episodes, r.volume.signals, r.volume.toolCalls)}</div>
        </>
      )}
    </Dialog>
  );
}
