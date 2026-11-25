import { useState } from 'react';
import { useQuery } from '../hooks.ts';
import { Button, Empty, Loading, Page, Section, Segmented, Stat } from '../components.tsx';
import { REACTION_LABEL, clock, num, percent, tokens } from '../format.ts';

// 指标：所有统计按实际库数据计算，卡片标签精简对齐并自适应窗口宽度。

const RANGES = [{ value: '1', label: '今天' }, { value: '7', label: '7 天' }, { value: '30', label: '30 天' }, { value: 'all', label: '全部' }];
const TIER_LABEL: Record<number, string> = { 1: '第 1 档　收件箱与菜单栏数字', 2: '第 2 档　终端里的一行提示', 3: '第 3 档　静默通知或飞书私聊', 4: '第 4 档　横幅加声音兜底' };

export function MetricsView() {
  const [range, setRange] = useState('7');
  const q = useQuery('metrics', { days: range === 'all' ? null : Number(range) }, ['wake', 'inbox']);
  const m = q.data;
  const reactions = Object.entries(m?.reactions ?? {}).sort((a, b) => b[1] - a[1]);
  const maxReaction = Math.max(1, ...reactions.map(([, n]) => n));
  const totalTokens = m ? m.tokens.chief + m.tokens.hands + m.tokens.adversary + m.tokens.replay : 0;

  return (
    <Page title="指标" hint={m ? `从 ${clock(m.since)} 起` : undefined} actions={<Segmented value={range} onChange={setRange} options={RANGES} />}>
      {q.loading && !m ? <Loading /> : !m ? <Empty title="算不出来" action={<Button onClick={q.reload}>再试一次</Button>}>{q.error}</Empty> : (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label="有效决策唤醒" title="每个有用决定背后的唤醒数" value={num(m.wakesPerUsefulDecision)} sub="醒几次才换来你一次认可，越小越好" />
            <Stat label="醒来" value={m.wakes} sub={`${m.wakesWithoutDecision} 次没做决定 · ${m.urgentWakes} 次插队`} />
            <Stat label="落地" value={m.landed} sub={m.undone ? `撤销 ${m.undone} 次` : '没有撤销'} tone={m.undone ? 'warn' : undefined} />
            <Stat label="点头 / 完成" value={num(m.nodsPerCompleted)} sub="平均点几次头完成一件事" />
          </div>

          <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
            <Section title="收件箱" hint={`放进 ${m.items.published} 条，你反应了 ${m.items.reacted} 条，${m.items.ignoredOrDropped} 条被撤掉或没人理`}>
              {!reactions.length && <div className="py-1 text-sm text-mute">这段时间你还没反应过。</div>}
              {reactions.map(([k, n]) => <Bar key={k} label={k === '=k' ? '回答了问题' : REACTION_LABEL[k] ?? k} ratio={n / maxReaction} value={String(n)} />)}
            </Section>

            <Section title="token 消耗" hint={`合计 ${tokens(totalTokens)}`}>
              {([['思考（心智）', m.tokens.chief], ['干活（手）', m.tokens.hands], ['复核（对手）', m.tokens.adversary], ['回放', m.tokens.replay]] as const).map(([label, n]) => (
                <Bar key={label} label={label} ratio={totalTokens ? n / totalTokens : 0} value={tokens(n)} />
              ))}
            </Section>
          </div>

          <Section title="提醒送到了吗" hint="按打扰程度分四档提醒你：送出去多少、看到后反应了多少" flush>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[34rem] text-sm">
                <thead>
                  <tr className="border-b border-line bg-paper/45 text-left text-xs text-mute">
                    <th className="px-5 py-2.5 font-normal">档位</th>
                    <th className="px-4 py-2.5 text-right font-normal">送出</th>
                    <th className="px-4 py-2.5 text-right font-normal">有反应</th>
                    <th className="px-4 py-2.5 text-right font-normal">反应率</th>
                    <th className="px-5 py-2.5 text-right font-normal">多久反应（中位数）</th>
                  </tr>
                </thead>
                <tbody>
                  {m.tiers.map((t) => (
                    <tr key={t.tier} className="border-b border-line transition-colors last:border-b-0 hover:bg-hover/60">
                      <td className="px-5 py-2.5 text-ink-soft">{TIER_LABEL[t.tier] ?? `第 ${t.tier} 档`}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums text-ink">{t.delivered}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums text-ink">{t.reacted}</td>
                      <td className="px-4 py-2.5 text-right tabular-nums text-ink">{t.delivered ? percent(t.reacted / t.delivered) : '—'}</td>
                      <td className="px-5 py-2.5 text-right tabular-nums text-ink">{t.medianDelayMin === null ? '—' : `${t.medianDelayMin} 分钟`}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Section>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            <Stat label="重复已知的发现" value={percent(m.aRatio)} sub="高了说明它在重复你已经知道的事" />
            <Stat label="候选目标采纳率" value={percent(m.candidateConfirmRate)} sub={`小目标有战绩的 ${m.smallGoalsSupported.supported} / ${m.smallGoalsSupported.total}`} />
            <Stat label="每日整理连续成功" value={`${m.consolidation.streakDays} 天`} sub={m.consolidation.lastOkAt ? `上次 ${clock(m.consolidation.lastOkAt)}${m.consolidation.failed ? ` · 失败 ${m.consolidation.failed} 次` : ''}` : '还没有成功过'} />
            <Stat label="专注时被打扰" value={m.focusedLoudDeliveries} sub="专注时送出的第 2 档以上提醒，理想值为 0" tone={m.focusedLoudDeliveries ? 'bad' : undefined} />
            <Stat label="顺手发现无用率" value={m.sidecar.reacted ? percent(m.sidecar.b / m.sidecar.reacted) : '—'} sub={`你工作时它顺手查到的 ${m.sidecar.findings} 条`} />
            <Stat label="没收尾的唤醒" value={m.noSleepWakes} sub="想完没有正常结束的次数" tone={m.noSleepWakes ? 'warn' : undefined} />
          </div>
        </>
      )}
    </Page>
  );
}

function Bar({ label, ratio, value }: { label: string; ratio: number; value: string }) {
  return (
    <div className="flex items-center gap-3 py-1.5">
      <div className="w-24 shrink-0 truncate text-sm text-ink-soft">{label}</div>
      <div className="h-2 flex-1 overflow-hidden rounded-full bg-fill"><div className="h-full rounded-full bg-ink-soft/80 transition-[width] duration-500 ease-swift" style={{ width: `${ratio * 100}%` }} /></div>
      <div className="w-12 shrink-0 text-right text-sm tabular-nums text-ink">{value}</div>
    </div>
  );
}
