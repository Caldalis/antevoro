import { Badge, Button, Meter, PageHeader, Section, Stat, TextButton } from '../components.tsx';
import { Composer, TellEcho } from '../Composer.tsx';
import { ATTENTION_LABEL, ENDED_LABEL, HAND_STATE_LABEL, TYPE_LABEL, TYPE_ORDER, ago, clock, num, tokens, until } from '../format.ts';
import type { TellState } from '../tell.ts';
import type { Overview } from '../../api.ts';

// 总览：状态摘要与快捷说话入口居中，下方卡片与统计按窗口宽度自适应排布。

export function OverviewView({ o, go, tell, draft, setDraft, onSay }: { o: Overview; go: (to: string) => void; tell: TellState; draft: string; setDraft: (v: string) => void; onSay: (text: string) => void }) {
  const byType = TYPE_ORDER.filter((t) => o.inbox.byType[t]).map((t) => `${TYPE_LABEL[t]} ${o.inbox.byType[t]}`).join('、');
  const attention = `${ATTENTION_LABEL[o.attention.state] ?? o.attention.state}${o.attention.idleMinutes !== null && o.attention.state !== 'focused' ? `，键鼠空闲 ${o.attention.idleMinutes} 分钟` : ''}`;
  const headline = o.halt ? '它停着，等你解除' : !o.daemon.up ? '它没在运行' : o.inbox.open ? `有 ${o.inbox.open} 件事等你拿主意` : '现在没有等你的事';
  const next = o.halt || !o.daemon.up ? '' : o.chief.awake ? '它正在想' : o.nextWake ? `下次 ${clock(o.nextWake.at)} 醒（${until(o.nextWake.at)}）` : '它会按你的状态定期巡航，有事发生时也会醒来';

  return (
    <div className="flex h-full flex-col">
      <PageHeader title="总览"><div className="min-w-0 flex-1 truncate text-xs text-mute">你现在：{attention}</div></PageHeader>
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto max-w-4xl animate-rise space-y-7 px-7 pb-12 pt-8">
          <div className="mx-auto max-w-2xl" data-overview-composer>
            <h2 className="text-2xl font-semibold tracking-tight text-ink">{headline}</h2>
            <p className="mt-1.5 text-base text-mute">
              {next}{next && o.inbox.open > 0 ? '　' : ''}{o.inbox.open > 0 && <TextButton onClick={() => go('inbox')}>去收件箱处理</TextButton>}
            </p>
            <div className="mt-5 space-y-4">
              <TellEcho state={tell} go={go} compact />
              <Composer draft={draft} setDraft={setDraft} onSay={onSay} waiting={tell.waiting} daemonUp={o.daemon.up} />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <button type="button" className="no-drag group h-full rounded-2xl text-left transition-transform duration-150 active:scale-[0.99]" onClick={() => go('inbox')}>
              <Stat interactive label="等你处理" value={o.inbox.open} sub={o.inbox.open ? `${byType}${o.inbox.oldestPublishedAt ? ` · 最久 ${ago(o.inbox.oldestPublishedAt).replace('前', '')}` : ''}` : o.inbox.held ? `另有 ${o.inbox.held} 条压后` : '收件箱清爽'} />
            </button>
            <button type="button" className="no-drag group h-full rounded-2xl text-left transition-transform duration-150 active:scale-[0.99]" onClick={() => go('activity/hands')}>
              <Stat interactive label="执行中" value={o.hands.running.length} sub={o.hands.undisposed ? `${o.hands.undisposed} 项做完了、待处置` : '后台在隔离副本里干活的任务'} />
            </button>
            <Stat label="今日 token" value={tokens(o.budget.dayTokens)} sub={<><span className="mb-1.5 mt-0.5 block"><Meter value={o.budget.dayTokens} max={o.budget.dailyTokens} /></span>上限 {tokens(o.budget.dailyTokens)} · 本月 {tokens(o.budget.monthTokens)}</>} />
            <Stat label="本小时唤醒" value={`${o.budget.wakesThisHour} 次`} sub={<><span className="mb-1.5 mt-0.5 block"><Meter value={o.budget.wakesThisHour} max={o.budget.maxWakesPerHour} /></span>每小时上限 {o.budget.maxWakesPerHour} 次</>} />
          </div>

          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <Section title="此刻">
              <Line label="上次醒来">{o.chief.lastWake ? <>{clock(o.chief.lastWake.ts)} · {o.chief.awake ? '还在想' : ENDED_LABEL[o.chief.lastWake.endedWith ?? ''] ?? '被中断'}{o.chief.lastWake.outcome ? <span className="block text-mute">{o.chief.lastWake.outcome}</span> : null}</> : '还没醒过'}</Line>
              <Line label="下次会醒">{o.nextWake ? <>{clock(o.nextWake.at)}（{until(o.nextWake.at)}）<span className="block text-mute">{o.nextWake.why}</span></> : '没有约好的时间：它会按你的状态定期巡航，有事发生时也会醒'}</Line>
              {o.ceiling && <Line label="权限上限">{o.ceiling.level}{o.ceiling.until ? `，到 ${clock(o.ceiling.until)} 自动解除` : '，直到你解除'}</Line>}
              {o.pending.length > 0 && <Line label="排队等它">{o.pending.slice(0, 4).map((p) => <span key={p.reason} className="block">{p.reason}<span className="text-mute">（{p.tries ? `出错 ${p.tries} 次，${clock(p.notBefore)} 再试` : p.why || '节奏限制'}）</span></span>)}</Line>}
            </Section>

            <Section title="当前执行" actions={<Button small variant="ghost" onClick={() => go('activity/hands')}>全部</Button>}>
              {!o.hands.running.length && <div className="py-2 text-sm text-mute">现在没有正在后台执行的任务。</div>}
              {o.hands.running.map((h) => (
                <div key={h.id} className="border-b border-line py-2.5 first:pt-0.5 last:border-b-0 last:pb-0.5">
                  <div className="flex items-center gap-2"><Badge tone="info">{HAND_STATE_LABEL[h.state] ?? h.state}</Badge>{h.where && <span className="truncate text-xs text-mute">{h.where}</span>}<span className="ml-auto shrink-0 text-xs text-mute">{ago(h.startedAt)}开始</span></div>
                  <div className="selectable mt-1 text-sm leading-relaxed text-ink-soft">{h.what}</div>
                </div>
              ))}
            </Section>
          </div>

          <Section title="最近 7 天" actions={<Button small variant="ghost" onClick={() => go('metrics')}>看指标</Button>}>
            <div className="grid grid-cols-2 gap-x-6 gap-y-4 py-1 sm:grid-cols-3 lg:grid-cols-5">
              <Figure label="醒来" value={o.week.wakes} sub={`${o.week.wakesWithoutDecision} 次没做决定`} />
              <Figure label="有效决策唤醒" title="每个有用决定背后的唤醒数" value={num(o.week.wakesPerUsefulDecision)} sub="越小越精准" />
              <Figure label="放进收件箱" value={o.week.published} sub={`你反应了 ${o.week.reacted} 条`} />
              <Figure label="落地" value={o.week.landed} sub={o.week.undone ? `撤销 ${o.week.undone} 次` : '没有撤销'} />
              <Figure label="token" value={tokens(o.week.tokensChief + o.week.tokensHands)} sub={`思考 ${tokens(o.week.tokensChief)} · 干活 ${tokens(o.week.tokensHands)}`} />
            </div>
          </Section>

          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <Section title="目标" actions={<Button small variant="ghost" onClick={() => go('goals')}>管理</Button>}>
              <div className="text-sm leading-relaxed text-ink-soft">{o.goals.top} 个总目标，{o.goals.small} 个它自己拆出来的小目标{o.goals.trial ? `（${o.goals.trial} 个在试用期）` : ''}。</div>
            </Section>
            <Section title="工作区" actions={<Button small variant="ghost" onClick={() => go('settings/workspace')}>设置</Button>}>
              <div className="selectable text-sm leading-relaxed text-ink-soft">{o.repos.length ? `${o.repos.length} 个仓库：${o.repos.slice(0, 12).join('、')}${o.repos.length > 12 ? ' …' : ''}` : '还没有仓库：在设置里添加工作区目录。'}</div>
            </Section>
          </div>

          <Section title="它能感觉到什么" actions={<Button small variant="ghost" onClick={() => go('settings/perception')}>设置</Button>}>
            <div className="selectable space-y-1 text-sm leading-relaxed text-ink-soft"><div>{o.perception}</div>{o.plugins.map((l, k) => <div key={k}>{l}</div>)}</div>
          </Section>
        </div>
      </div>
    </div>
  );
}

function Line({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-4 border-b border-line py-2.5 first:pt-0.5 last:border-b-0 last:pb-0.5">
      <div className="w-20 shrink-0 text-xs leading-[1.3125rem] text-mute">{label}</div>
      <div className="selectable min-w-0 flex-1 text-sm leading-relaxed text-ink-soft">{children}</div>
    </div>
  );
}

function Figure({ label, value, sub, title }: { label: string; value: React.ReactNode; sub?: string; title?: string }) {
  return (
    <div title={title}>
      <div className="truncate text-xs text-mute">{label}</div>
      <div className="mt-1 text-xl font-semibold tabular-nums tracking-tight text-ink">{value}</div>
      {sub && <div className="mt-0.5 text-xs text-mute">{sub}</div>}
    </div>
  );
}
