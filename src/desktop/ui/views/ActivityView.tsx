import { useState } from 'react';
import { useQuery } from '../hooks.ts';
import { Badge, Button, Empty, Label, Loading, PageHeader, Segmented, Tabs } from '../components.tsx';
import { Dialog } from '../overlays.tsx';
import { Markdown } from '../Markdown.tsx';
import { ago, clock, cx, endedLabel, handStateLabel, seconds, summarizeArgs, tokens } from '../format.ts';
import { useLang, useT } from '../i18n/index.ts';
import { IconChevronDown, IconChevronRight } from '../icons.tsx';
import type { Hand, ToolCallRecord, TriggerView, WakeRecord, WebCallView } from '../../api.ts';

type Tab = 'wakes' | 'hands' | 'triggers' | 'tools' | 'web';
const TAB_IDS: Tab[] = ['wakes', 'hands', 'triggers', 'tools', 'web'];

const reasons = (w: WakeRecord): string[] => (Array.isArray(w.reason) ? w.reason.map(String) : [String(w.reason ?? '')]);
const wakeTone = (w: WakeRecord) => (w.endedWith === 'error' ? 'bad' : w.endedWith === 'no_sleep' ? 'warn' : 'neutral') as 'bad' | 'warn' | 'neutral';

const ROW = 'no-drag flex w-full items-start gap-3.5 rounded-xl px-3.5 py-2.5 text-left transition-colors duration-150 hover:bg-hover active:bg-press';

export function ActivityView({ tab, detail, go }: { tab: string; detail: string | null; go: (to: string) => void }) {
  const t = useT();
  const ta = t.activity;
  const q = useQuery('activity', null, ['wake', 'hands']);
  const wq = useQuery('web.get', null, ['wake', 'hands']);
  const current = (TAB_IDS.includes(tab as Tab) ? tab : 'wakes') as Tab;
  const [hand, setHand] = useState<Hand | null>(null);
  const [inspectWake, setInspectWake] = useState<string | null>(null);
  const [webCallId, setWebCallId] = useState<string | null>(null);
  const d = q.data;
  const webCalls = wq.data?.calls ?? [];

  const tabs = TAB_IDS.map((value) => ({ value, label: ta.tabs[value] }));
  const activeWakeId = current === 'wakes' && detail ? detail : inspectWake;
  const closeWake = () => {
    if (current === 'wakes' && detail) go('activity/wakes');
    setInspectWake(null);
  };

  return (
    <div className="flex h-full flex-col">
      <PageHeader title={ta.title}><Tabs value={current} onChange={(next) => { setInspectWake(null); go(`activity/${next}`); }} options={tabs} /></PageHeader>
      <div className="min-h-0 flex-1 overflow-auto">
        {current === 'web' ? (
          wq.loading && !wq.data ? <Loading /> : !webCalls.length ? (
            <Empty title={ta.emptyWebTitle}>{ta.emptyWebBody}</Empty>
          ) : (
            <div key="web" className="mx-auto max-w-5xl animate-rise space-y-0.5 px-5 py-4">
              {wq.data && (
                <div className="mb-2 flex items-center justify-between px-3.5 text-xs text-mute">
                  <span>{ta.webUsage(wq.data.usedToday, wq.data.cap, wq.data.enabled)}</span>
                  <Button small variant="ghost" onClick={() => go('settings/web')}>{ta.webSettingsBtn}</Button>
                </div>
              )}
              {webCalls.map((r) => <WebRow key={r.id} row={r} onClick={() => setWebCallId(r.id)} />)}
            </div>
          )
        ) : q.loading && !d ? <Loading /> : !d ? <Empty title={ta.loadError} action={<Button onClick={q.reload}>{t.common.retry}</Button>}>{q.error}</Empty> : (
          <div key={current} className="mx-auto max-w-5xl animate-rise space-y-0.5 px-5 py-4">
            {current === 'wakes' && (d.wakes.length ? d.wakes.map((w) => <WakeRow key={w.id} wake={w} onClick={() => go(`activity/wakes/${w.id}`)} />) : <Empty title={ta.emptyWakes} />)}
            {current === 'hands' && (d.hands.length ? d.hands.map((h) => <HandRow key={h.id} hand={h} onClick={() => setHand(h)} />) : <Empty title={ta.emptyHandsTitle}>{ta.emptyHandsBody}</Empty>)}
            {current === 'triggers' && (d.triggers.length ? d.triggers.map((tr) => <TriggerRow key={tr.trigger.id} view={tr} />) : <Empty title={ta.emptyTriggers} />)}
            {current === 'tools' && (d.toolCalls.length ? d.toolCalls.map((c) => <ToolRow key={c.id} call={c} onClick={() => setInspectWake(c.wakeId)} showWake />) : <Empty title={ta.emptyTools} />)}
          </div>
        )}
      </div>
      {activeWakeId && <WakeDialog id={activeWakeId} onClose={closeWake} />}
      {hand && <HandDialog hand={hand} onClose={() => setHand(null)} />}
      {webCallId && <WebCallDialog id={webCallId} onClose={() => setWebCallId(null)} />}
    </div>
  );
}

function WakeRow({ wake, onClick }: { wake: WakeRecord; onClick: () => void }) {
  const lang = useLang();
  const ta = useT().activity;
  const f = ta.wakeFlags;
  const flags = [wake.urgent && f.urgent, wake.flags.consolidation && f.consolidation, wake.flags.cruise && f.cruise, wake.flags.heartbeat && f.heartbeat, wake.flags.bootstrap && f.bootstrap, wake.flags.rebuilt && f.rebuilt].filter(Boolean) as string[];
  const joiner = lang === 'zh' ? '；' : '; ';
  return (
    <button type="button" onClick={onClick} className={ROW}>
      <span className="mt-0.5 w-24 shrink-0 text-xs tabular-nums text-mute">{clock(wake.ts, lang)}</span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-3">
          <span className="min-w-0 flex-1 truncate text-base text-ink">{reasons(wake).join(joiner)}</span>
          <span className="shrink-0 text-xs tabular-nums text-mute">{ta.wakeMeta(wake.toolCallCount, seconds(wake.durationMs, lang), wake.tokens !== null ? tokens(wake.tokens) : '—')}</span>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          <Badge tone={wakeTone(wake)}>{wake.endedWith ? endedLabel(wake.endedWith, lang) : ta.inProgress}</Badge>
          {flags.map((fl) => <Badge key={fl}>{fl}</Badge>)}
          {wake.outcome && wake.outcome !== 'ok' && <span className="min-w-0 truncate text-xs text-mute">{wake.outcome}</span>}
        </div>
      </div>
    </button>
  );
}

function HandRow({ hand, onClick }: { hand: Hand; onClick: () => void }) {
  const lang = useLang();
  const ta = useT().activity;
  const tone = hand.state === 'working' || hand.state === 'queued' ? 'info' : hand.state === 'finished' ? 'neutral' : 'warn';
  const how = ta.isolation[hand.isolation];
  return (
    <button type="button" onClick={onClick} className={ROW}>
      <span className="mt-0.5 w-24 shrink-0 text-xs tabular-nums text-mute">{clock(hand.startedAt, lang)}</span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-3">
          <span className="line-clamp-2 min-w-0 flex-1 text-base leading-snug text-ink">{hand.what}</span>
          <span className="shrink-0 text-xs tabular-nums text-mute">{tokens(hand.tokensUsed)}</span>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          <Badge tone={tone}>{handStateLabel(hand.state, lang)}</Badge>
          <Badge>{how}</Badge>
          {hand.verification && <Badge tone={hand.verification.ok ? 'ok' : 'bad'}>{hand.verification.ok ? ta.verifiedOk : ta.verifiedBad}</Badge>}
          {!hand.disposed && hand.state !== 'working' && hand.state !== 'queued' && <Badge tone="warn">{ta.undisposed}</Badge>}
        </div>
      </div>
    </button>
  );
}

function TriggerRow({ view }: { view: TriggerView }) {
  const lang = useLang();
  const ta = useT().activity;
  const tr = view.trigger;
  const w = tr.when;
  const when = 'at' in w ? clock(w.at, lang) : 'every' in w ? ta.triggerWhen.every(w.every) : 'cron' in w ? w.cron : 'signal' in w ? ta.triggerWhen.signal(w.signal.type) : 'state' in w ? ta.triggerWhen.state : ta.triggerWhen.script(w.script.every);
  const badgeText = view.spent === 'active' ? (ta.triggerKind[view.kind] ?? view.kind) : (ta.triggerSpent[view.spent] ?? view.spent);
  return (
    <div className={cx('flex items-start gap-3.5 rounded-xl px-3.5 py-2.5', !view.live && 'opacity-55')}>
      <span className="selectable mt-0.5 w-36 shrink-0 text-sm font-medium tabular-nums text-ink">{when}</span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-3">
          <span className="selectable min-w-0 flex-1 text-base leading-snug text-ink-soft">{tr.why}</span>
          <span className="shrink-0 text-xs tabular-nums text-mute">{ta.triggerMeta(view.nextAt ? clock(view.nextAt, lang) : null, tr.fires)}</span>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          <Badge tone={view.live ? 'info' : 'neutral'}>{badgeText}</Badge>
          <Badge>{tr.by === 'chief' ? ta.triggerBy.chief : tr.by === 'user' ? ta.triggerBy.user : ta.triggerBy.system}</Badge>
        </div>
      </div>
    </div>
  );
}

function WebRow({ row, onClick }: { row: WebCallView; onClick: () => void }) {
  const lang = useLang();
  const ta = useT().activity;
  const sep = lang === 'zh' ? '：' : ': ';
  return (
    <button type="button" onClick={onClick} className={ROW}>
      <span className="mt-0.5 w-24 shrink-0 text-xs tabular-nums text-mute">{clock(row.ts, lang)}</span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2.5">
          <Badge>{row.by === 'chief' ? ta.actorChief : ta.actorHand}</Badge>
          <span className="min-w-0 flex-1 truncate text-sm text-ink">{row.kind === 'search' ? ta.webSearch(row.input) : ta.webFetch(row.input)}</span>
          <span className={cx('shrink-0 text-xs', row.status !== 'ok' ? 'text-bad' : 'text-mute')}>
            {row.status !== 'ok' ? `${ta.webStatus[row.status] ?? row.status}${row.why ? `${sep}${row.why.slice(0, 24)}` : ''}` : row.kind === 'search' ? ta.webSources(row.sources) : row.cached ? ta.webCached : row.via === 'provider' ? ta.webViaProvider : ''}
          </span>
        </div>
      </div>
    </button>
  );
}

function ToolRow({ call, onClick, showWake, expandable }: { call: ToolCallRecord; onClick?: () => void; showWake?: boolean; expandable?: boolean }) {
  const lang = useLang();
  const ta = useT().activity;
  const [open, setOpen] = useState(false);
  const summary = summarizeArgs(call.args);
  const raw = JSON.stringify(call.args, null, 2);
  const hasArgs = raw !== '{}';
  const time = showWake ? clock(call.ts, lang) : new Date(call.ts).toTimeString().slice(0, 8);
  const sep = lang === 'zh' ? '：' : ': ';
  const detail = call.outcome === 'accepted' ? summary : `${call.outcome === 'rejected' ? ta.toolRejected : ta.toolFailed}${sep}${call.whyRejected ?? ''}`;
  const label = ta.tools[call.tool] ?? call.tool;

  if (expandable && hasArgs) {
    return (
      <div className="rounded-lg">
        <button type="button" onClick={() => setOpen((v) => !v)} className="no-drag flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover active:bg-press">
          {open ? <IconChevronDown size={12} className="shrink-0 text-mute" /> : <IconChevronRight size={12} className="shrink-0 text-faint" />}
          <span className="w-16 shrink-0 text-xs tabular-nums text-mute">{time}</span>
          <span className="w-32 shrink-0 truncate text-sm font-medium text-ink">{label}</span>
          <span className={cx('min-w-0 flex-1 truncate text-xs', call.outcome === 'accepted' ? 'text-mute' : 'text-bad')}>{detail}</span>
        </button>
        {open && <pre className="selectable mx-2.5 mb-2 overflow-x-auto rounded-lg bg-paper/75 px-3 py-2 font-mono text-2xs leading-relaxed text-ink-soft">{raw}</pre>}
      </div>
    );
  }

  const body = (
    <>
      <span className="w-24 shrink-0 text-xs tabular-nums text-mute">{time}</span>
      <span className="w-32 shrink-0 truncate text-sm font-medium text-ink">{label}</span>
      <span className={cx('min-w-0 flex-1 truncate text-xs', call.outcome === 'accepted' ? 'text-mute' : 'text-bad')}>{detail}</span>
    </>
  );
  if (onClick) return <button type="button" onClick={onClick} className="no-drag flex w-full items-baseline gap-3 rounded-xl px-3.5 py-2 text-left transition-colors duration-150 hover:bg-hover active:bg-press">{body}</button>;
  return <div className="flex items-baseline gap-3 rounded-lg px-3 py-2">{body}</div>;
}

function WakeDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const lang = useLang();
  const ta = useT().activity;
  const wd = ta.wakeDialog;
  const q = useQuery('wakes.get', { id });
  const [part, setPart] = useState<'calls' | 'digest' | 'replays'>('calls');
  const d = q.data;
  return (
    <Dialog wide title={d ? wd.titleAt(clock(d.wake.ts, lang)) : wd.titleDefault} onClose={onClose}>
      {q.loading && !d ? <Loading /> : !d ? <Empty title={wd.notFound} /> : (
        <div className="space-y-5">
          <div>
            <Label>{wd.whyLabel}</Label>
            {reasons(d.wake).map((r, k) => <div key={k} className="selectable mt-1 text-base leading-relaxed text-ink">{r}</div>)}
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-mute">
            <Badge tone={wakeTone(d.wake)}>{d.wake.endedWith ? endedLabel(d.wake.endedWith, lang) : ta.inProgress}</Badge>
            <span>{wd.meta(seconds(d.wake.durationMs, lang), d.wake.tokens !== null ? tokens(d.wake.tokens) : '', d.wake.toolCallCount)}</span>
            {d.wake.outcome && <span className="selectable text-ink-soft">{d.wake.outcome}</span>}
          </div>
          {d.wake.selfNote && (
            <div className="rounded-xl bg-fill/75 px-4 py-3">
              <Label className="mb-1">{wd.selfNoteLabel}</Label>
              <Markdown text={d.wake.selfNote} className="text-sm" />
            </div>
          )}
          <Segmented value={part} onChange={setPart} options={[{ value: 'calls', label: wd.segCalls(d.toolCalls.length) }, { value: 'digest', label: wd.segDigest }, ...(d.replays.length ? [{ value: 'replays' as const, label: wd.segReplays(d.replays.length) }] : [])]} />
          {part === 'calls' && (d.toolCalls.length ? <div className="rounded-xl border border-line p-1.5">{d.toolCalls.map((c) => <ToolRow key={c.id} call={c} expandable />)}</div> : <div className="text-sm text-mute">{wd.noCalls}</div>)}
          {part === 'digest' && (d.digest ? <pre className="selectable whitespace-pre-wrap break-words rounded-xl bg-fill px-4 py-3 font-mono text-xs leading-relaxed text-ink-soft">{d.digest}</pre> : <div className="text-sm text-mute">{wd.noDigest}</div>)}
          {part === 'replays' && d.replays.map((r) => <pre key={r.ts} className="selectable whitespace-pre-wrap break-words rounded-xl bg-fill px-4 py-3 font-mono text-xs leading-relaxed text-ink-soft">{r.text}</pre>)}
        </div>
      )}
    </Dialog>
  );
}

function HandDialog({ hand, onClose }: { hand: Hand; onClose: () => void }) {
  const lang = useLang();
  const hd = useT().activity.handDialog;
  const c = hand.changes;
  const files = c ? [...c.modified.map(hd.fileMod), ...c.created.map(hd.fileAdd), ...c.deleted.map(hd.fileDel)] : [];
  return (
    <Dialog wide title={hd.title} onClose={onClose}>
      <div className="space-y-5">
        <div>
          <Label>{hd.whatLabel}</Label>
          <div className="selectable mt-1 text-base font-medium leading-relaxed text-ink">{hand.what}</div>
        </div>
        {hand.why && (
          <div>
            <Label>{hd.whyLabel}</Label>
            <div className="selectable mt-1 whitespace-pre-wrap break-words text-sm leading-relaxed text-ink-soft">{hand.why}</div>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-xl bg-fill/75 px-3.5 py-2.5 text-xs text-mute">
          <Badge>{handStateLabel(hand.state, lang)}</Badge>
          <span>{hd.startedMeta(clock(hand.startedAt, lang), hand.finishedAt ? ago(hand.finishedAt, lang) : null)}</span>
          <span>{tokens(hand.tokensUsed)} tokens</span>
          {hand.branch && <span className="selectable font-mono">{hd.branchLabel(hand.branch, hand.baseBranch)}</span>}
          {(hand.repo ?? hand.dir) && <span className="selectable font-mono">{hand.repo ?? hand.dir}</span>}
        </div>
        {hand.report && (
          <div>
            <Label className="mb-1.5">{hd.reportLabel}</Label>
            <Markdown text={hand.report} className="text-sm" />
          </div>
        )}
        {files.length > 0 && (
          <div>
            <Label>{hd.changesLabel(files.length, c?.commits.length ?? 0)}</Label>
            <pre className="selectable mt-1.5 whitespace-pre-wrap break-words rounded-xl bg-fill px-4 py-3 font-mono text-xs leading-relaxed text-ink-soft">{files.join('\n')}</pre>
          </div>
        )}
        {hand.verification && (
          <div>
            <Label>{hd.verifyLabel(hand.verification.ok, hand.verification.command, seconds(hand.verification.durationMs, lang))}</Label>
            <pre className="selectable mt-1.5 whitespace-pre-wrap break-words rounded-xl bg-fill px-4 py-3 font-mono text-xs leading-relaxed text-ink-soft">{hand.verification.tail || hd.noOutput}</pre>
          </div>
        )}
        {hand.scale?.drift && (
          <div>
            <Label>{hd.baselineLabel}</Label>
            <div className="selectable mt-1 text-sm text-ink-soft">{hand.scale.drift}</div>
          </div>
        )}
      </div>
    </Dialog>
  );
}

function WebCallDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const wd = useT().activity.webDialog;
  const shown = useQuery('web.show', { id });
  return (
    <Dialog title={wd.title} wide onClose={onClose}>
      {shown.loading ? <Loading /> : <pre className="selectable max-h-[60vh] overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-ink-soft">{shown.data?.text ?? wd.notFound}</pre>}
    </Dialog>
  );
}
