import { useEffect, useState } from 'react';
import { useQuery } from '../hooks.ts';
import { Badge, Button, Empty, Label, Loading, PageHeader, Segmented, TextButton, TextInput } from '../components.tsx';
import { Dialog } from '../overlays.tsx';
import { openTell } from '../tell.ts';
import { ago, clock, cx, percent } from '../format.ts';
import { IconArrowLeft, IconClose, IconMemory, IconMessage, IconSearch } from '../icons.tsx';
import type { MemoryEntry } from '../../api.ts';

// 记忆：把搜索与筛选移出顶栏避免窄窗拥挤；支持一键带原文纠偏，体检内可就地查看单条不丢上下文。

const SOURCE_LABEL: Record<string, string> = { user_said: '你说的', user_edited: '你改的', user_reacted: '从你的反应里学的', observed: '它看到的', hand_reported: '手报告的', web: '网上查的', inferred: '它推断的' };
const STATUS_LABEL: Record<string, string> = { active: '有效', superseded: '被新的取代', archived: '已归档' };

export function MemoryView({ selected, go }: { selected: string | null; go: (to: string) => void }) {
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [layer, setLayer] = useState<'all' | 'fact' | 'experience'>('all');
  const [includeInactive, setIncludeInactive] = useState(false);
  const [review, setReview] = useState(false);
  useEffect(() => { const t = setTimeout(() => setQuery(text), 220); return () => clearTimeout(t); }, [text]);
  const q = useQuery('memory.list', { query, layer, includeInactive });
  const rows = q.data ?? [];

  return (
    <div className="flex h-full flex-col">
      <PageHeader title="记忆">
        <div className="min-w-0 flex-1 truncate text-xs text-mute">它记住的关于你与项目的事实和经验</div>
        <Button small onClick={() => setReview(true)}>记忆体检</Button>
      </PageHeader>

      <div className="shrink-0 border-b border-line bg-paper/60 px-6 py-2.5">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-2.5">
          <div className="no-drag relative min-w-48 flex-1 sm:max-w-xs" onKeyDown={(e) => { if (e.key === 'Escape' && text) { e.stopPropagation(); setText(''); } }}>
            <IconSearch size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-mute" />
            <TextInput value={text} onChange={setText} placeholder="搜它记住的事…" className={cx('w-full pl-8', text && 'pr-8')} />
            {text && (
              <button type="button" onClick={() => setText('')} aria-label="清空搜索" title="清空搜索 (Esc)" className="absolute right-1.5 top-1/2 inline-flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-mute transition-colors hover:bg-hover hover:text-ink">
                <IconClose size={12} />
              </button>
            )}
          </div>
          <Segmented value={layer} onChange={setLayer} options={[{ value: 'all', label: '全部' }, { value: 'fact', label: '事实' }, { value: 'experience', label: '经验' }]} />
          <Button small variant={includeInactive ? 'secondary' : 'ghost'} aria-pressed={includeInactive} onClick={() => setIncludeInactive(!includeInactive)}>
            {includeInactive ? '含失效记录' : '只看有效'}
          </Button>
          {q.data && <span className="ml-auto text-xs tabular-nums text-faint">{rows.length} 条</span>}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto">
        {q.loading && !q.data ? <Loading /> : !rows.length ? (
          <Empty icon={<IconMemory size={20} />} title={query ? '没有匹配的记忆' : '它还没记住什么'} action={query ? <Button onClick={() => setText('')}>清掉搜索</Button> : undefined}>
            {query ? undefined : '它在做事的过程中会记下关于你和项目的事实，以及什么做法管用。'}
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
  return (
    <button type="button" onClick={onClick} className={cx('no-drag block w-full rounded-xl px-3.5 py-2.5 text-left transition-colors duration-150 hover:bg-hover active:bg-press', m.status !== 'active' && 'opacity-60')}>
      <div className="line-clamp-2 text-base leading-relaxed text-ink">{m.text}</div>
      <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-mute">
        <Badge tone={m.layer === 'fact' ? 'info' : 'neutral'}>{m.layer === 'fact' ? '事实' : '经验'}</Badge>
        {m.status !== 'active' && <Badge tone="warn">{STATUS_LABEL[m.status]}</Badge>}
        <span>{SOURCE_LABEL[m.sourceType] ?? m.sourceType} · 把握 {percent(m.confidence)}</span>
        {m.tags.map((t) => <span key={t} className="text-faint">#{t}</span>)}
        <span className="ml-auto shrink-0 tabular-nums text-faint">{m.recallCount ? `回想过 ${m.recallCount} 次` : '未回想'}</span>
      </div>
    </button>
  );
}

function MemoryDetailBody({ id, onOpenId, onCorrect }: { id: string; onOpenId: (nextId: string) => void; onCorrect: (entry: MemoryEntry) => void }) {
  const q = useQuery('memory.get', { id });
  const d = q.data;
  const line = (label: string, body: React.ReactNode) => (
    <div className="flex gap-4 border-b border-line py-2.5 last:border-b-0">
      <div className="w-20 shrink-0 text-xs leading-[1.3125rem] text-mute">{label}</div>
      <div className="selectable min-w-0 flex-1 break-words text-sm leading-relaxed text-ink-soft">{body}</div>
    </div>
  );
  if (q.loading && !d) return <Loading />;
  if (!d) return <Empty title="这条记忆不在了" />;
  return (
    <>
      <div className="selectable rounded-xl bg-fill/75 px-4 py-3 text-md leading-relaxed text-ink">{d.entry.text}</div>
      <div className="mt-4">
        {line('类型', `${d.entry.layer === 'fact' ? '事实' : '经验'} · ${STATUS_LABEL[d.entry.status]}`)}
        {line('来源', `${SOURCE_LABEL[d.entry.sourceType] ?? d.entry.sourceType}${d.entry.sourceRef ? `：${d.entry.sourceRef}` : ''}`)}
        {line('把握', percent(d.entry.confidence))}
        {line('记下', `${clock(d.entry.createdAt)}，由${d.entry.by === 'user' ? '你' : d.entry.by === 'chief' ? '它' : '系统'}`)}
        {line('回想', d.entry.recallCount ? `${d.entry.recallCount} 次，最近 ${ago(d.entry.lastRecalledAt)}` : '还没被回想过')}
        {d.entry.tags.length > 0 && line('标签', d.entry.tags.join('、'))}
        {d.entry.archivedWhy && line('归档原因', d.entry.archivedWhy)}
        {d.entry.supersededBy && line('被取代', <TextButton onClick={() => onOpenId(d.entry.supersededBy!)}>看取代它的那一条</TextButton>)}
      </div>
      {d.chain.length > 0 && (
        <div className="mt-5">
          <Label>它取代了这些旧说法</Label>
          {d.chain.map((o) => <div key={o.id} className="selectable mt-1.5 rounded-xl bg-fill/75 px-3.5 py-2 text-sm leading-relaxed text-ink-soft"><span className="text-mute">{clock(o.createdAt)}　</span>{o.text}</div>)}
        </div>
      )}
      <div className="mt-5 flex items-center justify-between rounded-xl border border-line bg-paper/60 px-3.5 py-2.5 text-xs text-mute">
        <span>发现记错或过时了？可以直接告诉它纠正或归档。</span>
        <Button small onClick={() => onCorrect(d.entry)}><IconMessage size={12} />告诉它纠正</Button>
      </div>
    </>
  );
}

function MemoryDialog({ id, onClose, go }: { id: string; onClose: () => void; go: (to: string) => void }) {
  const correct = (entry: MemoryEntry) => {
    const snippet = entry.text.length > 48 ? `${entry.text.slice(0, 48)}…` : entry.text;
    onClose();
    openTell(`关于这条记忆「${snippet}」，我想纠正一下：`);
  };
  return (
    <Dialog title="记忆详情" onClose={onClose}>
      <MemoryDetailBody id={id} onOpenId={(next) => go(`memory/${next}`)} onCorrect={correct} />
    </Dialog>
  );
}

function ReviewDialog({ onClose }: { onClose: () => void }) {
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
    openTell(`关于这条记忆「${snippet}」，我想纠正一下：`);
  };

  return (
    <Dialog
      wide
      title={inspectId ? (
        <span className="inline-flex items-center gap-2">
          <button type="button" onClick={() => setInspectId(null)} className="inline-flex items-center gap-1 rounded-lg px-1.5 py-0.5 text-xs font-medium text-mute transition-colors hover:bg-hover hover:text-ink">
            <IconArrowLeft size={13} />返回体检
          </button>
          <span className="text-faint">/</span>
          <span>记忆详情</span>
        </span>
      ) : '记忆体检'}
      onClose={onClose}
    >
      {inspectId ? (
        <MemoryDetailBody id={inspectId} onOpenId={setInspectId} onCorrect={correct} />
      ) : q.loading && !r ? <Loading /> : !r ? <Empty title="算不出来">{q.error}</Empty> : (
        <>
          <div className="mb-5 grid grid-cols-2 gap-2.5 sm:grid-cols-5">
            {([['事实', r.volume.facts], ['经验', r.volume.experiences], ['被取代', r.volume.superseded], ['已归档', r.volume.archived], ['未回想', r.volume.neverRecalled]] as const).map(([l, n]) => (
              <div key={l} className="rounded-xl bg-fill/80 px-3.5 py-2.5">
                <div className="text-xs text-mute">{l}</div>
                <div className="mt-0.5 text-xl font-semibold tabular-nums tracking-tight text-ink">{n}</div>
              </div>
            ))}
          </div>
          {group('很久没回想', '把握不高、又长期没被用到的记忆', r.stale.map((s) => <>{link(s.id)}　{s.idleDays} 天没回想，把握 {percent(s.confidence)}</>))}
          {group('来源失效', '当初依据的文件或记录已经不在了', r.dangling.map((d) => <>{link(d.id)}　{d.ref}：{d.why}</>))}
          {group('疑似矛盾', '两条说的像是同一件事，但对不上', r.conflicts.map((c) => <>{link(c.a)} 与 {link(c.b)}　{c.why}{c.tag ? `（#${c.tag}）` : ''}</>))}
          {group('改过多次', '同一件事被反复修正', r.chains.map((c) => <>{link(c.id)}　{c.versions} 个版本，从 {clock(c.since)} 起</>))}
          {!r.stale.length && !r.dangling.length && !r.conflicts.length && !r.chains.length && <div className="py-6 text-center text-sm text-mute">没有需要留意的异常记忆。</div>}
          <div className="pt-2 text-xs text-mute">数据库 {r.volume.dbMb.toFixed(1)} MB · 经历 {r.volume.episodes} 条 · 信号 {r.volume.signals} 条 · 工具调用 {r.volume.toolCalls} 次</div>
        </>
      )}
    </Dialog>
  );
}
