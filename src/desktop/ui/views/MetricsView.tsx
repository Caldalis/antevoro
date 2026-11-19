import { useState } from 'react';
import { useQuery } from '../hooks.ts';
import { Empty, Loading, Page, Section, Segmented, Stat } from '../components.tsx';
import { REACTION_LABEL, clock, num, percent, tokens } from '../format.ts';

// 指标：全是从库里数出来的，不估计。它每天整理时读的是同一份。

const RANGES = [{ value: '1', label: '今天' }, { value: '7', label: '7 天' }, { value: '30', label: '30 天' }, { value: 'all', label: '全部' }];
const TIER_LABEL: Record<number, string> = { 1: '第 1 档　收件箱与菜单栏的数字', 2: '第 2 档　终端里的一行提示', 3: '第 3 档　通知或飞书私聊', 4: '第 4 档　兜底提醒' };

export function MetricsView() {
  const [range, setRange] = useState('7');
  const q = useQuery('metrics', { days: range === 'all' ? null : Number(range) }, ['wake', 'inbox']);
  const m = q.data;
  const reactions = Object.entries(m?.reactions ?? {}).sort((a, b) => b[1] - a[1]);
  const maxReaction = Math.max(1, ...reactions.map(([, n]) => n));
  const totalTokens = m ? m.tokens.chief + m.tokens.hands + m.tokens.adversary + m.tokens.replay : 0;
  return (
    <Page title="指标" hint={m ? `从 ${clock(m.since)} 起` : undefined} actions={<Segmented value={range} onChange={setRange} options={RANGES} />}>
      {q.loading && !m ? <Loading /> : !m ? <Empty title="算不出来">{q.error}</Empty> : (
        <>
          <div className="grid grid-cols-4 gap-3">
            <Stat label="每个有用决定背后的唤醒数" value={num(m.wakesPerUsefulDecision)} sub="它醒几次才换来你一次认可，越小越好" />
            <Stat label="醒来" value={m.wakes} sub={`${m.wakesWithoutDecision} 次没做任何决定 · ${m.urgentWakes} 次插队`} />
            <Stat label="落地" value={m.landed} sub={m.undone ? `撤销 ${m.undone} 次` : '没有撤销'} tone={m.undone ? 'warn' : undefined} />
            <Stat label="点头 / 完成的事" value={num(m.nodsPerCompleted)} sub="你点几次头才完成一件事" />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <Section title="收件箱" hint={`放进 ${m.items.published} 条，你反应了 ${m.items.reacted} 条，${m.items.ignoredOrDropped} 条被撤掉或没人理`}>
              {!reactions.length && <div className="py-1 text-[12.5px] text-mute">这段时间你还没反应过。</div>}
              {reactions.map(([k, n]) => (
                <div key={k} className="flex items-center gap-3 py-1">
                  <div className="w-[92px] shrink-0 text-[12.5px] text-ink-soft">{k === '=k' ? '回答了问题' : REACTION_LABEL[k] ?? k}</div>
                  <div className="h-[6px] flex-1 overflow-hidden rounded-full bg-sunken"><div className="h-full rounded-full bg-ink-soft" style={{ width: `${(n / maxReaction) * 100}%` }} /></div>
                  <div className="w-8 shrink-0 text-right text-[12.5px] tabular-nums text-ink">{n}</div>
                </div>
              ))}
            </Section>

            <Section title="token" hint={`合计 ${tokens(totalTokens)}`}>
              {[['思考（心智）', m.tokens.chief], ['干活（手）', m.tokens.hands], ['复核（对手）', m.tokens.adversary], ['回放', m.tokens.replay]].map(([label, n]) => (
                <div key={label as string} className="flex items-center gap-3 py-1">
                  <div className="w-[92px] shrink-0 text-[12.5px] text-ink-soft">{label}</div>
                  <div className="h-[6px] flex-1 overflow-hidden rounded-full bg-sunken"><div className="h-full rounded-full bg-ink-soft" style={{ width: `${totalTokens ? ((n as number) / totalTokens) * 100 : 0}%` }} /></div>
                  <div className="w-12 shrink-0 text-right text-[12.5px] tabular-nums text-ink">{tokens(n as number)}</div>
                </div>
              ))}
            </Section>
          </div>

          <Section title="提醒送到了吗" hint="它按打扰程度分四档提醒你。送出去多少、你在看到后反应了多少" flush>
            <table className="w-full text-[12.5px]">
              <thead><tr className="border-b border-line text-left text-mute"><th className="px-4 py-2 font-normal">档位</th><th className="px-4 py-2 text-right font-normal">送出</th><th className="px-4 py-2 text-right font-normal">有反应</th><th className="px-4 py-2 text-right font-normal">反应率</th><th className="px-4 py-2 text-right font-normal">多久反应（中位数）</th></tr></thead>
              <tbody>
                {m.tiers.map((t) => (
                  <tr key={t.tier} className="border-b border-line last:border-b-0">
                    <td className="px-4 py-2 text-ink-soft">{TIER_LABEL[t.tier] ?? `第 ${t.tier} 档`}</td>
                    <td className="px-4 py-2 text-right tabular-nums text-ink">{t.delivered}</td>
                    <td className="px-4 py-2 text-right tabular-nums text-ink">{t.reacted}</td>
                    <td className="px-4 py-2 text-right tabular-nums text-ink">{t.delivered ? percent(t.reacted / t.delivered) : '—'}</td>
                    <td className="px-4 py-2 text-right tabular-nums text-ink">{t.medianDelayMin === null ? '—' : `${t.medianDelayMin} 分钟`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Section>

          <div className="grid grid-cols-3 gap-3">
            <Stat label="发现里你已经知道的" value={percent(m.aRatio)} sub="高了说明它在重复你知道的事" />
            <Stat label="候选目标被采纳" value={percent(m.candidateConfirmRate)} sub={`小目标有战绩的 ${m.smallGoalsSupported.supported} / ${m.smallGoalsSupported.total}`} />
            <Stat label="每日整理连续成功" value={`${m.consolidation.streakDays} 天`} sub={m.consolidation.lastOkAt ? `上次 ${clock(m.consolidation.lastOkAt)}${m.consolidation.failed ? ` · 失败 ${m.consolidation.failed} 次` : ''}` : '还没有成功过'} />
            <Stat label="你专注时的打扰" value={m.focusedLoudDeliveries} sub="专注时送出的第 2 档以上提醒，应该是 0" tone={m.focusedLoudDeliveries ? 'bad' : undefined} />
            <Stat label="顺手的发现被说没用" value={m.sidecar.reacted ? percent(m.sidecar.b / m.sidecar.reacted) : '—'} sub={`你工作时它顺手查到的 ${m.sidecar.findings} 条`} />
            <Stat label="没收尾的唤醒" value={m.noSleepWakes} sub="想完没有正常结束的次数" tone={m.noSleepWakes ? 'warn' : undefined} />
          </div>
        </>
      )}
    </Page>
  );
}
