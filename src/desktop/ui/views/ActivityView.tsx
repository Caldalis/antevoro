import { useState } from 'react';
import { useQuery } from '../hooks.ts';
import { Badge, Button, Empty, Label, Loading, PageHeader, Segmented, Tabs } from '../components.tsx';
import { Dialog } from '../overlays.tsx';
import { Markdown } from '../Markdown.tsx';
import { ENDED_LABEL, HAND_STATE_LABEL, ago, clock, cx, seconds, summarizeArgs, tokens } from '../format.ts';
import { IconActivity, IconChevronDown, IconChevronRight, IconGlobe } from '../icons.tsx';
import type { Hand, ToolCallRecord, TriggerView, WakeRecord, WebCallView } from '../../api.ts';

// 活动：醒来、后台任务（手）、约好的唤醒、工具调用与联网记录。

type Tab = 'wakes' | 'hands' | 'triggers' | 'tools' | 'web';
const TABS: Array<{ value: Tab; label: string }> = [
  { value: 'wakes', label: '醒来' },
  { value: 'hands', label: '任务' },
  { value: 'triggers', label: '约好的唤醒' },
  { value: 'tools', label: '工具调用' },
  { value: 'web', label: '联网' },
];

const TOOL_LABEL: Record<string, string> = {
  publish: '放进收件箱', ask_user: '问你', propose_goal: '提议目标', update_goal: '改目标', dispatch_hand: '派手', steer_hand: '给手补一句', stop_hand: '停手', hand_status: '看手的进展', discard_hand: '丢弃手的产物',
  remember: '记住', recall: '回想', forget: '归档记忆', introspect: '看自己的账', schedule_wake: '约唤醒', cancel_wake: '取消唤醒', nudge_item: '调提醒档位', hold_item: '压后条目', drop_item: '撤掉条目',
  request_guard_change: '申请改节奏', screenshot: '截图', sleep: '睡', look: '看窗口', web_search: '上网搜', web_fetch: '读网页',
};
export const toolLabel = (t: string): string => TOOL_LABEL[t] ?? t;

const WEB_STATUS: Record<string, string> = { error: '失败', rejected: '被拒' };
const reasons = (w: WakeRecord): string[] => (Array.isArray(w.reason) ? w.reason.map(String) : [String(w.reason ?? '')]);
const wakeTone = (w: WakeRecord) => (w.endedWith === 'error' ? 'bad' : w.endedWith === 'no_sleep' ? 'warn' : 'neutral') as 'bad' | 'warn' | 'neutral';

const ROW = 'no-drag flex w-full items-start gap-3.5 rounded-xl px-3.5 py-2.5 text-left transition-colors duration-150 hover:bg-hover active:bg-press';

export function ActivityView({ tab, detail, go }: { tab: string; detail: string | null; go: (to: string) => void }) {
  const q = useQuery('activity', null, ['wake', 'hands']);
  const wq = useQuery('web.get', null, ['wake', 'hands']);
  const current = (TABS.some((t) => t.value === tab) ? tab : 'wakes') as Tab;
  const [hand, setHand] = useState<Hand | null>(null);
  const [inspectWake, setInspectWake] = useState<string | null>(null);
  const [webCallId, setWebCallId] = useState<string | null>(null);
  const d = q.data;
  const webCalls = wq.data?.calls ?? [];

  const activeWakeId = current === 'wakes' && detail ? detail : inspectWake;
  const closeWake = () => {
    if (current === 'wakes' && detail) go('activity/wakes');
    setInspectWake(null);
  };

  return (
    <div className="flex h-full flex-col">
      <PageHeader title="活动"><Tabs value={current} onChange={(t) => { setInspectWake(null); go(`activity/${t}`); }} options={TABS} /></PageHeader>
      <div className="min-h-0 flex-1 overflow-auto">
        {current === 'web' ? (
          wq.loading && !wq.data ? <Loading /> : !webCalls.length ? (
            <Empty icon={<IconGlobe size={20} />} title="还没有联网记录">它上网查资料或读网页时，每一次搜索词和网址都会记在这里。</Empty>
          ) : (
            <div key="web" className="mx-auto max-w-5xl animate-rise space-y-0.5 px-5 py-4">
              {wq.data && (
                <div className="mb-2 flex items-center justify-between px-3.5 text-xs text-mute">
                  <span>今天已查 {wq.data.usedToday} / {wq.data.cap} 次{!wq.data.enabled ? '（当前已关闭联网）' : ''}</span>
                  <Button small variant="ghost" onClick={() => go('settings/web')}>联网设置</Button>
                </div>
              )}
              {webCalls.map((r) => <WebRow key={r.id} row={r} onClick={() => setWebCallId(r.id)} />)}
            </div>
          )
        ) : q.loading && !d ? <Loading /> : !d ? <Empty title="读不到活动记录" action={<Button onClick={q.reload}>再试一次</Button>}>{q.error}</Empty> : (
          <div key={current} className="mx-auto max-w-5xl animate-rise space-y-0.5 px-5 py-4">
            {current === 'wakes' && (d.wakes.length ? d.wakes.map((w) => <WakeRow key={w.id} wake={w} onClick={() => go(`activity/wakes/${w.id}`)} />) : <Empty icon={<IconActivity size={20} />} title="它还没醒过" />)}
            {current === 'hands' && (d.hands.length ? d.hands.map((h) => <HandRow key={h.id} hand={h} onClick={() => setHand(h)} />) : <Empty icon={<IconActivity size={20} />} title="还没派过任务">它会在隔离的副本里派出“手”来改代码、跑测试和查资料。</Empty>)}
            {current === 'triggers' && (d.triggers.length ? d.triggers.map((t) => <TriggerRow key={t.trigger.id} view={t} />) : <Empty icon={<IconActivity size={20} />} title="没有约好的唤醒" />)}
            {current === 'tools' && (d.toolCalls.length ? d.toolCalls.map((c) => <ToolRow key={c.id} call={c} onClick={() => setInspectWake(c.wakeId)} showWake />) : <Empty icon={<IconActivity size={20} />} title="还没有工具调用" />)}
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
  const flags = [wake.urgent && '插队', wake.flags.consolidation && '每日整理', wake.flags.heartbeat && '太久没醒', wake.flags.bootstrap && '首次启动', wake.flags.rebuilt && '换了新线程'].filter(Boolean) as string[];
  return (
    <button type="button" onClick={onClick} className={ROW}>
      <span className="mt-0.5 w-24 shrink-0 text-xs tabular-nums text-mute">{clock(wake.ts)}</span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-3">
          <span className="min-w-0 flex-1 truncate text-base text-ink">{reasons(wake).join('；')}</span>
          <span className="shrink-0 text-xs tabular-nums text-mute">{wake.toolCallCount} 次工具 · {seconds(wake.durationMs)} · {wake.tokens !== null ? tokens(wake.tokens) : '—'}</span>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          <Badge tone={wakeTone(wake)}>{wake.endedWith ? ENDED_LABEL[wake.endedWith] : '进行中'}</Badge>
          {flags.map((f) => <Badge key={f}>{f}</Badge>)}
          {wake.outcome && wake.outcome !== 'ok' && <span className="min-w-0 truncate text-xs text-mute">{wake.outcome}</span>}
        </div>
      </div>
    </button>
  );
}

function HandRow({ hand, onClick }: { hand: Hand; onClick: () => void }) {
  const tone = hand.state === 'working' || hand.state === 'queued' ? 'info' : hand.state === 'finished' ? 'neutral' : 'warn';
  const how = { worktree: '仓库副本', copy: '目录副本', read_only: '只读', sidecar: '旁路快照' }[hand.isolation];
  return (
    <button type="button" onClick={onClick} className={ROW}>
      <span className="mt-0.5 w-24 shrink-0 text-xs tabular-nums text-mute">{clock(hand.startedAt)}</span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-3">
          <span className="line-clamp-2 min-w-0 flex-1 text-base leading-snug text-ink">{hand.what}</span>
          <span className="shrink-0 text-xs tabular-nums text-mute">{tokens(hand.tokensUsed)}</span>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          <Badge tone={tone}>{HAND_STATE_LABEL[hand.state] ?? hand.state}</Badge>
          <Badge>{how}</Badge>
          {hand.verification && <Badge tone={hand.verification.ok ? 'ok' : 'bad'}>{hand.verification.ok ? '验证通过' : '验证没过'}</Badge>}
          {!hand.disposed && hand.state !== 'working' && hand.state !== 'queued' && <Badge tone="warn">待处置</Badge>}
        </div>
      </div>
    </button>
  );
}

function TriggerRow({ view }: { view: TriggerView }) {
  const t = view.trigger;
  const w = t.when;
  const when = 'at' in w ? clock(w.at) : 'every' in w ? `每 ${w.every}` : 'cron' in w ? w.cron : 'signal' in w ? `有「${w.signal.type}」信号时` : 'state' in w ? '状态满足时' : `脚本（每 ${w.script.every} 查一次）`;
  return (
    <div className={cx('flex items-start gap-3.5 rounded-xl px-3.5 py-2.5', !view.live && 'opacity-55')}>
      <span className="selectable mt-0.5 w-36 shrink-0 text-sm font-medium tabular-nums text-ink">{when}</span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-3">
          <span className="selectable min-w-0 flex-1 text-base leading-snug text-ink-soft">{t.why}</span>
          <span className="shrink-0 text-xs tabular-nums text-mute">{view.nextAt ? `下次 ${clock(view.nextAt)}` : ''}{t.fires ? `${view.nextAt ? ' · ' : ''}响过 ${t.fires} 次` : ''}</span>
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          <Badge tone={view.live ? 'info' : 'neutral'}>{view.spent === 'active' ? view.kind : view.spent === 'disabled' ? '停用' : view.spent}</Badge>
          <Badge>{t.by === 'chief' ? '它约的' : t.by === 'user' ? '你约的' : '系统'}</Badge>
        </div>
      </div>
    </div>
  );
}

function WebRow({ row, onClick }: { row: WebCallView; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className={ROW}>
      <span className="mt-0.5 w-24 shrink-0 text-xs tabular-nums text-mute">{clock(row.ts)}</span>
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-2.5">
          <Badge>{row.by === 'chief' ? '思考' : '干活'}</Badge>
          <span className="min-w-0 flex-1 truncate text-sm text-ink">{row.kind === 'search' ? `搜「${row.input}」` : `读 ${row.input}`}</span>
          <span className={cx('shrink-0 text-xs', row.status !== 'ok' ? 'text-bad' : 'text-mute')}>
            {row.status !== 'ok' ? `${WEB_STATUS[row.status] ?? row.status}${row.why ? `：${row.why.slice(0, 24)}` : ''}` : row.kind === 'search' ? `${row.sources} 个来源` : row.cached ? '缓存' : row.via === 'provider' ? '经服务' : ''}
          </span>
        </div>
      </div>
    </button>
  );
}

function ToolRow({ call, onClick, showWake, expandable }: { call: ToolCallRecord; onClick?: () => void; showWake?: boolean; expandable?: boolean }) {
  const [open, setOpen] = useState(false);
  const summary = summarizeArgs(call.args);
  const raw = JSON.stringify(call.args, null, 2);
  const hasArgs = raw !== '{}';
  const time = showWake ? clock(call.ts) : new Date(call.ts).toTimeString().slice(0, 8);
  const detail = call.outcome === 'accepted' ? summary : `${call.outcome === 'rejected' ? '被拒' : '失败'}：${call.whyRejected ?? ''}`;

  if (expandable && hasArgs) {
    return (
      <div className="rounded-lg">
        <button type="button" onClick={() => setOpen((v) => !v)} className="no-drag flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover active:bg-press">
          {open ? <IconChevronDown size={12} className="shrink-0 text-mute" /> : <IconChevronRight size={12} className="shrink-0 text-faint" />}
          <span className="w-16 shrink-0 text-xs tabular-nums text-mute">{time}</span>
          <span className="w-24 shrink-0 text-sm font-medium text-ink">{toolLabel(call.tool)}</span>
          <span className={cx('min-w-0 flex-1 truncate text-xs', call.outcome === 'accepted' ? 'text-mute' : 'text-bad')}>{detail}</span>
        </button>
        {open && <pre className="selectable mx-2.5 mb-2 overflow-x-auto rounded-lg bg-paper/75 px-3 py-2 font-mono text-2xs leading-relaxed text-ink-soft">{raw}</pre>}
      </div>
    );
  }

  const body = (
    <>
      <span className="w-24 shrink-0 text-xs tabular-nums text-mute">{time}</span>
      <span className="w-28 shrink-0 text-sm font-medium text-ink">{toolLabel(call.tool)}</span>
      <span className={cx('min-w-0 flex-1 truncate text-xs', call.outcome === 'accepted' ? 'text-mute' : 'text-bad')}>{detail}</span>
    </>
  );
  if (onClick) return <button type="button" onClick={onClick} className="no-drag flex w-full items-baseline gap-3 rounded-xl px-3.5 py-2 text-left transition-colors duration-150 hover:bg-hover active:bg-press">{body}</button>;
  return <div className="flex items-baseline gap-3 rounded-lg px-3 py-2">{body}</div>;
}

function WakeDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const q = useQuery('wakes.get', { id });
  const [part, setPart] = useState<'calls' | 'digest' | 'replays'>('calls');
  const d = q.data;
  return (
    <Dialog wide title={d ? `${clock(d.wake.ts)} 醒来` : '醒来详情'} onClose={onClose}>
      {q.loading && !d ? <Loading /> : !d ? <Empty title="这次唤醒的记录不在了" /> : (
        <div className="space-y-5">
          <div>
            <Label>为什么醒</Label>
            {reasons(d.wake).map((r, k) => <div key={k} className="selectable mt-1 text-base leading-relaxed text-ink">{r}</div>)}
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-mute">
            <Badge tone={wakeTone(d.wake)}>{d.wake.endedWith ? ENDED_LABEL[d.wake.endedWith] : '进行中'}</Badge>
            <span>{seconds(d.wake.durationMs)} · {d.wake.tokens !== null ? `${tokens(d.wake.tokens)} token` : ''} · {d.wake.toolCallCount} 次工具</span>
            {d.wake.outcome && <span className="selectable text-ink-soft">{d.wake.outcome}</span>}
          </div>
          {d.wake.selfNote && (
            <div className="rounded-xl bg-fill/75 px-4 py-3">
              <Label className="mb-1">它睡前留给自己的话</Label>
              <Markdown text={d.wake.selfNote} className="text-sm" />
            </div>
          )}
          <Segmented value={part} onChange={setPart} options={[{ value: 'calls', label: `它做了什么 ${d.toolCalls.length}` }, { value: 'digest', label: '醒来时看到的' }, ...(d.replays.length ? [{ value: 'replays' as const, label: `回放 ${d.replays.length}` }] : [])]} />
          {part === 'calls' && (d.toolCalls.length ? <div className="rounded-xl border border-line p-1.5">{d.toolCalls.map((c) => <ToolRow key={c.id} call={c} expandable />)}</div> : <div className="text-sm text-mute">这次没有调用任何工具。</div>)}
          {part === 'digest' && (d.digest ? <pre className="selectable whitespace-pre-wrap break-words rounded-xl bg-fill px-4 py-3 font-mono text-xs leading-relaxed text-ink-soft">{d.digest}</pre> : <div className="text-sm text-mute">这次醒来时的摘要没有留存。</div>)}
          {part === 'replays' && d.replays.map((r) => <pre key={r.ts} className="selectable whitespace-pre-wrap break-words rounded-xl bg-fill px-4 py-3 font-mono text-xs leading-relaxed text-ink-soft">{r.text}</pre>)}
        </div>
      )}
    </Dialog>
  );
}

function HandDialog({ hand, onClose }: { hand: Hand; onClose: () => void }) {
  const c = hand.changes;
  const files = c ? [...c.modified.map((f) => `改 ${f}`), ...c.created.map((f) => `新 ${f}`), ...c.deleted.map((f) => `删 ${f}`)] : [];
  return (
    <Dialog wide title="后台任务详情" onClose={onClose}>
      <div className="space-y-5">
        <div>
          <Label>让它做什么</Label>
          <div className="selectable mt-1 text-base font-medium leading-relaxed text-ink">{hand.what}</div>
        </div>
        {hand.why && (
          <div>
            <Label>为什么</Label>
            <div className="selectable mt-1 whitespace-pre-wrap break-words text-sm leading-relaxed text-ink-soft">{hand.why}</div>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-xl bg-fill/75 px-3.5 py-2.5 text-xs text-mute">
          <Badge>{HAND_STATE_LABEL[hand.state] ?? hand.state}</Badge>
          <span>{clock(hand.startedAt)} 开始{hand.finishedAt ? `，${ago(hand.finishedAt)}结束` : ''}</span>
          <span>{tokens(hand.tokensUsed)} token</span>
          {hand.branch && <span className="selectable font-mono">分支 {hand.branch}{hand.baseBranch ? ` ← ${hand.baseBranch}` : ''}</span>}
          {(hand.repo ?? hand.dir) && <span className="selectable font-mono">{hand.repo ?? hand.dir}</span>}
        </div>
        {hand.report && (
          <div>
            <Label className="mb-1.5">它的报告</Label>
            <Markdown text={hand.report} className="text-sm" />
          </div>
        )}
        {files.length > 0 && (
          <div>
            <Label>改动（{files.length} 个文件{c?.commits.length ? `，${c.commits.length} 个提交` : ''}）</Label>
            <pre className="selectable mt-1.5 whitespace-pre-wrap break-words rounded-xl bg-fill px-4 py-3 font-mono text-xs leading-relaxed text-ink-soft">{files.join('\n')}</pre>
          </div>
        )}
        {hand.verification && (
          <div>
            <Label>验证：{hand.verification.ok ? '通过' : '没过'}（{hand.verification.command}，{seconds(hand.verification.durationMs)}）</Label>
            <pre className="selectable mt-1.5 whitespace-pre-wrap break-words rounded-xl bg-fill px-4 py-3 font-mono text-xs leading-relaxed text-ink-soft">{hand.verification.tail || '（没有输出）'}</pre>
          </div>
        )}
        {hand.scale?.drift && (
          <div>
            <Label>基线</Label>
            <div className="selectable mt-1 text-sm text-ink-soft">{hand.scale.drift}</div>
          </div>
        )}
      </div>
    </Dialog>
  );
}

function WebCallDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const shown = useQuery('web.show', { id });
  return (
    <Dialog title="联网记录" wide onClose={onClose}>
      {shown.loading ? <Loading /> : <pre className="selectable max-h-[60vh] overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-ink-soft">{shown.data?.text ?? '找不到这一条'}</pre>}
    </Dialog>
  );
}
