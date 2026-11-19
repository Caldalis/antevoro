import { Badge, Button, Meter, Page, Section, Stat } from '../components.tsx';
import { ATTENTION_LABEL, ENDED_LABEL, HAND_STATE_LABEL, TYPE_LABEL, TYPE_ORDER, ago, clock, num, tokens, until } from '../format.ts';
import { tellSummary, type TellState } from '../tell.ts';
import type { Overview } from '../../api.ts';

// 总览：它此刻在做什么、接下来什么时候醒、这一周的账。数字都是从库里数出来的。

export function OverviewView({ o, go, tell, onTell }: { o: Overview; go: (to: string) => void; tell: TellState; onTell: () => void }) {
  const byType = TYPE_ORDER.filter((t) => o.inbox.byType[t]).map((t) => `${TYPE_LABEL[t]} ${o.inbox.byType[t]}`).join('、');
  return (
    <Page title="总览" hint={`${ATTENTION_LABEL[o.attention.state] ?? o.attention.state}${o.attention.idleMinutes !== null && o.attention.state !== 'focused' ? `，键鼠空闲 ${o.attention.idleMinutes} 分钟` : ''}`} actions={<Button variant="primary" onClick={onTell}>对它说一句</Button>}>
      {(tell.waiting || tell.result) && (
        <Section title={tell.waiting ? '它在想你说的话' : '上一句话的回音'}>
          <div className="selectable text-[13px] text-ink">你说：{tell.text}</div>
          <div className="selectable mt-1.5 whitespace-pre-wrap text-[12.5px] leading-relaxed text-ink-soft">{tell.waiting ? '等这次醒来的结果，通常一到几分钟。' : tell.result ? tellSummary(tell.result) : ''}</div>
        </Section>
      )}

      <div className="grid grid-cols-4 gap-3">
        <button type="button" className="h-full text-left" onClick={() => go('inbox')}><Stat label="等你处理" value={o.inbox.open} sub={o.inbox.open ? `${byType}${o.inbox.oldestPublishedAt ? ` · 最久的等了 ${ago(o.inbox.oldestPublishedAt).replace('前', '')}` : ''}` : o.inbox.held ? `另有 ${o.inbox.held} 条压后` : '没有等你的事'} /></button>
        <button type="button" className="h-full text-left" onClick={() => go('activity/hands')}><Stat label="在做的事" value={o.hands.running.length} sub={o.hands.undisposed ? `${o.hands.undisposed} 件做完了、它还没处置` : '手：被它派出去干活的进程'} /></button>
        <Stat label="今天用的 token" value={tokens(o.budget.dayTokens)} sub={<><Meter value={o.budget.dayTokens} max={o.budget.dailyTokens} /><span className="mt-1 block">上限 {tokens(o.budget.dailyTokens)} · 本月 {tokens(o.budget.monthTokens)}</span></>} />
        <Stat label="这一小时醒了" value={`${o.budget.wakesThisHour} 次`} sub={<><Meter value={o.budget.wakesThisHour} max={o.budget.maxWakesPerHour} /><span className="mt-1 block">每小时最多 {o.budget.maxWakesPerHour} 次</span></>} />
      </div>

      <div className="grid grid-cols-2 gap-4">
        <Section title="此刻">
          <Line label="上次醒来">{o.chief.lastWake ? <>{clock(o.chief.lastWake.ts)} · {o.chief.awake ? '还在想' : ENDED_LABEL[o.chief.lastWake.endedWith ?? ''] ?? '被中断'}{o.chief.lastWake.outcome ? <span className="block text-mute">{o.chief.lastWake.outcome}</span> : null}</> : '还没醒过'}</Line>
          <Line label="下次会醒">{o.nextWake ? <>{clock(o.nextWake.at)}（{until(o.nextWake.at)}）<span className="block text-mute">{o.nextWake.why}</span></> : '没有约好的时间：等有事发生，或太久没醒时自己醒一次'}</Line>
          {o.ceiling && <Line label="权限上限">{o.ceiling.level}{o.ceiling.until ? `，到 ${clock(o.ceiling.until)} 自动解除` : '，直到你解除'}</Line>}
          {o.pending.length > 0 && <Line label="排队等它">{o.pending.slice(0, 4).map((p) => <span key={p.reason} className="block">{p.reason}<span className="text-mute">（{p.tries ? `出错 ${p.tries} 次，${clock(p.notBefore)} 再试` : p.why || '节奏限制'}）</span></span>)}</Line>}
        </Section>

        <Section title="正在做" actions={<Button small variant="ghost" onClick={() => go('activity/hands')}>全部</Button>}>
          {!o.hands.running.length && <div className="py-1 text-[12.5px] text-mute">现在没有在做的事。</div>}
          {o.hands.running.map((h) => (
            <div key={h.id} className="border-b border-line py-2 last:border-b-0">
              <div className="flex items-center gap-2"><Badge tone="info">{HAND_STATE_LABEL[h.state] ?? h.state}</Badge>{h.where && <span className="text-[12px] text-mute">{h.where}</span>}<span className="ml-auto text-[11.5px] text-mute">{ago(h.startedAt)}开始</span></div>
              <div className="selectable mt-1 text-[12.5px] leading-relaxed text-ink-soft">{h.what}</div>
            </div>
          ))}
        </Section>
      </div>

      <Section title="最近 7 天" actions={<Button small variant="ghost" onClick={() => go('metrics')}>看指标</Button>}>
        <div className="grid grid-cols-5 gap-x-6 gap-y-3">
          <Figure label="醒来" value={o.week.wakes} sub={`${o.week.wakesWithoutDecision} 次没做任何决定`} />
          <Figure label="每个有用决定背后的唤醒数" value={num(o.week.wakesPerUsefulDecision)} sub="越小越好" />
          <Figure label="放进收件箱" value={o.week.published} sub={`你反应了 ${o.week.reacted} 条`} />
          <Figure label="落地" value={o.week.landed} sub={o.week.undone ? `撤销 ${o.week.undone} 次` : '没有撤销'} />
          <Figure label="token" value={tokens(o.week.tokensChief + o.week.tokensHands)} sub={`思考 ${tokens(o.week.tokensChief)} · 干活 ${tokens(o.week.tokensHands)}`} />
        </div>
      </Section>

      <div className="grid grid-cols-2 gap-4">
        <Section title="目标" actions={<Button small variant="ghost" onClick={() => go('goals')}>管理</Button>}>
          <div className="text-[12.5px] leading-relaxed text-ink-soft">{o.goals.top} 个总目标，{o.goals.small} 个它自己拆出来的小目标{o.goals.trial ? `（${o.goals.trial} 个在试用期）` : ''}。</div>
        </Section>
        <Section title="工作区" actions={<Button small variant="ghost" onClick={() => go('settings/workspace')}>设置</Button>}>
          <div className="selectable text-[12.5px] leading-relaxed text-ink-soft">{o.repos.length ? `${o.repos.length} 个仓库：${o.repos.slice(0, 12).join('、')}${o.repos.length > 12 ? ' …' : ''}` : '还没有仓库：在设置里填工作区目录。'}</div>
        </Section>
      </div>

      <Section title="它能感觉到什么" actions={<Button small variant="ghost" onClick={() => go('settings/perception')}>设置</Button>}>
        <div className="selectable space-y-1 text-[12.5px] leading-relaxed text-ink-soft"><div>{o.perception}</div><div>{o.lark}</div></div>
      </Section>
    </Page>
  );
}

function Line({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-4 border-b border-line py-2 last:border-b-0">
      <div className="w-[72px] shrink-0 text-[12px] text-mute">{label}</div>
      <div className="selectable min-w-0 flex-1 text-[12.5px] leading-relaxed text-ink-soft">{children}</div>
    </div>
  );
}

function Figure({ label, value, sub }: { label: string; value: React.ReactNode; sub?: string }) {
  return (
    <div>
      <div className="text-[12px] text-mute">{label}</div>
      <div className="mt-0.5 text-[19px] font-semibold tabular-nums text-ink">{value}</div>
      {sub && <div className="text-[11.5px] text-mute">{sub}</div>}
    </div>
  );
}
