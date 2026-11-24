import { useState } from 'react';
import { useQuery } from '../hooks.ts';
import { Badge, Button, Empty, Label, Loading, PageHeader, Segmented, Tabs } from '../components.tsx';
import { Dialog } from '../overlays.tsx';
import { ENDED_LABEL, HAND_STATE_LABEL, ago, clock, cx, seconds, tokens } from '../format.ts';
import type { Hand, ToolCallRecord, TriggerView, WakeRecord } from '../../api.ts';

// 活动：它每次醒来想了什么、派出去的手做了什么、约了什么时候再醒、调了哪些工具。全部只读。

type Tab = 'wakes' | 'hands' | 'triggers' | 'tools';
const TABS: Array<{ value: Tab; label: string }> = [{ value: 'wakes', label: '醒来' }, { value: 'hands', label: '手' }, { value: 'triggers', label: '约好的唤醒' }, { value: 'tools', label: '工具调用' }];

const TOOL_LABEL: Record<string, string> = {
  publish: '放进收件箱', ask_user: '问你', propose_goal: '提议目标', update_goal: '改目标', dispatch_hand: '派手', steer_hand: '给手补一句', stop_hand: '停手', hand_status: '看手的进展', discard_hand: '丢弃手的产物',
  remember: '记住', recall: '回想', forget: '归档记忆', introspect: '看自己的账', schedule_wake: '约唤醒', cancel_wake: '取消唤醒', nudge_item: '调提醒档位', hold_item: '压后条目', drop_item: '撤掉条目',
  request_guard_change: '申请改节奏', screenshot: '截图', sleep: '睡',
};
export const toolLabel = (t: string): string => TOOL_LABEL[t] ?? t;

const reasons = (w: WakeRecord): string[] => (Array.isArray(w.reason) ? w.reason.map(String) : [String(w.reason ?? '')]);
const wakeTone = (w: WakeRecord) => (w.endedWith === 'error' ? 'bad' : w.endedWith === 'no_sleep' ? 'warn' : 'neutral') as 'bad' | 'warn' | 'neutral';

const ROW = 'no-drag block w-full rounded-lg px-3 py-2.5 text-left transition-colors duration-150 hover:bg-hover active:bg-press';
const TIME = 'w-24 shrink-0 text-xs tabular-nums text-mute';

export function ActivityView({ tab, detail, go }: { tab: string; detail: string | null; go: (to: string) => void }) {
  const q = useQuery('activity', null, ['wake', 'hands']);
  const current = (TABS.some((t) => t.value === tab) ? tab : 'wakes') as Tab;
  const [hand, setHand] = useState<Hand | null>(null);
  const d = q.data;
  return (
    <div className="flex h-full flex-col">
      <PageHeader title="活动"><Tabs value={current} onChange={(t) => go(`activity/${t}`)} options={TABS} /></PageHeader>
      <div className="min-h-0 flex-1 overflow-auto">
        {q.loading && !d ? <Loading /> : !d ? <Empty title="读不到活动记录" action={<Button onClick={q.reload}>再试一次</Button>}>{q.error}</Empty> : (
          <div key={current} className="mx-auto max-w-5xl animate-rise space-y-0.5 px-5 py-4">
            {current === 'wakes' && (d.wakes.length ? d.wakes.map((w) => <WakeRow key={w.id} wake={w} onClick={() => go(`activity/wakes/${w.id}`)} />) : <Empty title="它还没醒过" />)}
            {current === 'hands' && (d.hands.length ? d.hands.map((h) => <HandRow key={h.id} hand={h} onClick={() => setHand(h)} />) : <Empty title="还没派过手">手是它派出去干活的进程：在隔离的副本里改代码、跑测试、查资料。</Empty>)}
            {current === 'triggers' && (d.triggers.length ? d.triggers.map((t) => <TriggerRow key={t.trigger.id} view={t} />) : <Empty title="没有约好的唤醒" />)}
            {current === 'tools' && (d.toolCalls.length ? d.toolCalls.map((c) => <ToolRow key={c.id} call={c} onClick={() => go(`activity/wakes/${c.wakeId}`)} showWake />) : <Empty title="还没有工具调用" />)}
          </div>
        )}
      </div>
      {current === 'wakes' && detail && <WakeDialog id={detail} onClose={() => go('activity/wakes')} />}
      {hand && <HandDialog hand={hand} onClose={() => setHand(null)} />}
    </div>
  );
}

function WakeRow({ wake, onClick }: { wake: WakeRecord; onClick: () => void }) {
  const flags = [wake.urgent && '插队', wake.flags.consolidation && '每日整理', wake.flags.heartbeat && '太久没醒', wake.flags.bootstrap && '首次启动', wake.flags.rebuilt && '换了新线程'].filter(Boolean) as string[];
  return (
    <button type="button" onClick={onClick} className={ROW}>
      <div className="flex items-baseline gap-3">
        <span className={TIME}>{clock(wake.ts)}</span>
        <span className="min-w-0 flex-1 truncate text-base text-ink">{reasons(wake).join('；')}</span>
        <span className="shrink-0 text-xs tabular-nums text-mute">{wake.toolCallCount} 次工具 · {seconds(wake.durationMs)} · {wake.tokens !== null ? tokens(wake.tokens) : '—'}</span>
      </div>
      <div className="mt-1 flex items-center gap-1.5 pl-27">
        <Badge tone={wakeTone(wake)}>{wake.endedWith ? ENDED_LABEL[wake.endedWith] : '进行中'}</Badge>
        {flags.map((f) => <Badge key={f}>{f}</Badge>)}
        {wake.outcome && wake.outcome !== 'ok' && <span className="min-w-0 truncate text-xs text-mute">{wake.outcome}</span>}
      </div>
    </button>
  );
}

function HandRow({ hand, onClick }: { hand: Hand; onClick: () => void }) {
  const tone = hand.state === 'working' || hand.state === 'queued' ? 'info' : hand.state === 'finished' ? 'neutral' : 'warn';
  const how = { worktree: '仓库副本', copy: '目录副本', read_only: '只读', sidecar: '旁路快照' }[hand.isolation];
  return (
    <button type="button" onClick={onClick} className={ROW}>
      <div className="flex items-baseline gap-3">
        <span className={TIME}>{clock(hand.startedAt)}</span>
        <span className="line-clamp-2 min-w-0 flex-1 text-base leading-snug text-ink">{hand.what}</span>
        <span className="shrink-0 text-xs tabular-nums text-mute">{tokens(hand.tokensUsed)}</span>
      </div>
      <div className="mt-1 flex items-center gap-1.5 pl-27">
        <Badge tone={tone}>{HAND_STATE_LABEL[hand.state] ?? hand.state}</Badge>
        <Badge>{how}</Badge>
        {hand.verification && <Badge tone={hand.verification.ok ? 'ok' : 'bad'}>{hand.verification.ok ? '验证通过' : '验证没过'}</Badge>}
        {!hand.disposed && hand.state !== 'working' && hand.state !== 'queued' && <Badge tone="warn">它还没处置</Badge>}
      </div>
    </button>
  );
}

function TriggerRow({ view }: { view: TriggerView }) {
  const t = view.trigger;
  const w = t.when;
  const when = 'at' in w ? clock(w.at) : 'every' in w ? `每 ${w.every}` : 'cron' in w ? w.cron : 'signal' in w ? `有「${w.signal.type}」信号时` : 'state' in w ? '状态满足时' : `脚本（每 ${w.script.every} 查一次）`;
  return (
    <div className={cx('rounded-lg px-3 py-2.5', !view.live && 'opacity-55')}>
      <div className="flex items-baseline gap-3">
        <span className="selectable w-40 shrink-0 text-sm font-medium tabular-nums text-ink">{when}</span>
        <span className="selectable min-w-0 flex-1 text-base leading-snug text-ink-soft">{t.why}</span>
        <span className="shrink-0 text-xs tabular-nums text-mute">{view.nextAt ? `下次 ${clock(view.nextAt)}` : ''}{t.fires ? `${view.nextAt ? ' · ' : ''}响过 ${t.fires} 次` : ''}</span>
      </div>
      <div className="mt-1 flex items-center gap-1.5 pl-43">
        <Badge tone={view.live ? 'info' : 'neutral'}>{view.spent === 'active' ? view.kind : view.spent === 'disabled' ? '停用' : view.spent}</Badge>
        <Badge>{t.by === 'chief' ? '它约的' : t.by === 'user' ? '你约的' : '系统'}</Badge>
      </div>
    </div>
  );
}

function ToolRow({ call, onClick, showWake }: { call: ToolCallRecord; onClick?: () => void; showWake?: boolean }) {
  const args = JSON.stringify(call.args);
  const body = (
    <>
      <span className={TIME}>{showWake ? clock(call.ts) : new Date(call.ts).toTimeString().slice(0, 8)}</span>
      <span className="w-28 shrink-0 text-sm font-medium text-ink">{toolLabel(call.tool)}</span>
      <span className={cx('min-w-0 flex-1 truncate font-mono text-xs', call.outcome === 'accepted' ? 'text-mute' : 'text-bad')}>{call.outcome === 'accepted' ? (args === '{}' ? '' : args) : `${call.outcome === 'rejected' ? '被拒' : '失败'}：${call.whyRejected ?? ''}`}</span>
    </>
  );
  if (onClick) return <button type="button" onClick={onClick} className="no-drag flex w-full items-baseline gap-3 rounded-lg px-3 py-2 text-left transition-colors duration-150 hover:bg-hover active:bg-press">{body}</button>;
  return <div className="flex items-baseline gap-3 rounded-lg px-3 py-2">{body}</div>;
}

function WakeDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const q = useQuery('wakes.get', { id });
  const [part, setPart] = useState<'calls' | 'digest' | 'replays'>('calls');
  const d = q.data;
  return (
    <Dialog wide title={d ? `${clock(d.wake.ts)} 醒来` : '醒来'} onClose={onClose}>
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
          {d.wake.selfNote && <div><Label>它睡前留给自己的话</Label><div className="selectable mt-1 whitespace-pre-wrap text-sm leading-relaxed text-ink-soft">{d.wake.selfNote}</div></div>}
          <Segmented value={part} onChange={setPart} options={[{ value: 'calls', label: `它做了什么 ${d.toolCalls.length}` }, { value: 'digest', label: '醒来时看到的' }, ...(d.replays.length ? [{ value: 'replays' as const, label: `回放 ${d.replays.length}` }] : [])]} />
          {part === 'calls' && (d.toolCalls.length ? <div className="rounded-xl border border-line p-1">{d.toolCalls.map((c) => <ToolRow key={c.id} call={c} />)}</div> : <div className="text-sm text-mute">这次没有调用任何工具。</div>)}
          {part === 'digest' && (d.digest ? <pre className="whitespace-pre-wrap break-words rounded-xl bg-fill px-4 py-3 font-mono text-xs leading-relaxed text-ink-soft">{d.digest}</pre> : <div className="text-sm text-mute">这次醒来时的摘要没有留存。</div>)}
          {part === 'replays' && d.replays.map((r) => <pre key={r.ts} className="whitespace-pre-wrap break-words rounded-xl bg-fill px-4 py-3 font-mono text-xs leading-relaxed text-ink-soft">{r.text}</pre>)}
        </div>
      )}
    </Dialog>
  );
}

function HandDialog({ hand, onClose }: { hand: Hand; onClose: () => void }) {
  const c = hand.changes;
  const files = c ? [...c.modified.map((f) => `改 ${f}`), ...c.created.map((f) => `新 ${f}`), ...c.deleted.map((f) => `删 ${f}`)] : [];
  const part = (label: string, body: React.ReactNode) => <div><Label>{label}</Label><div className="selectable mt-1 whitespace-pre-wrap break-words text-sm leading-relaxed text-ink-soft">{body}</div></div>;
  return (
    <Dialog wide title="手" onClose={onClose} footer={<Button onClick={onClose}>关闭</Button>}>
      <div className="space-y-5">
        {part('让它做什么', hand.what)}
        {part('为什么', hand.why)}
        <div className="flex flex-wrap gap-x-5 gap-y-1 text-xs text-mute">
          <span>{HAND_STATE_LABEL[hand.state] ?? hand.state}</span>
          <span>{clock(hand.startedAt)} 开始{hand.finishedAt ? `，${ago(hand.finishedAt)}结束` : ''}</span>
          <span>{tokens(hand.tokensUsed)} token</span>
          {hand.branch && <span className="selectable">分支 {hand.branch}{hand.baseBranch ? ` ← ${hand.baseBranch}` : ''}</span>}
          {(hand.repo ?? hand.dir) && <span className="selectable">{hand.repo ?? hand.dir}</span>}
        </div>
        {hand.report && part('它的报告', hand.report)}
        {files.length > 0 && part(`改动（${files.length} 个文件${c?.commits.length ? `，${c.commits.length} 个提交` : ''}）`, files.join('\n'))}
        {hand.verification && part(`验证：${hand.verification.ok ? '通过' : '没过'}（${hand.verification.command}，${seconds(hand.verification.durationMs)}）`, hand.verification.tail || '（没有输出）')}
        {hand.scale?.drift && part('基线', hand.scale.drift)}
      </div>
    </Dialog>
  );
}
