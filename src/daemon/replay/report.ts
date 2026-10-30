import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { localTime } from '../../shared/time.ts';
import { join } from 'node:path';
import { gist, type CallLike } from './compare.ts';
import type { ReplayReport, ReplayCall } from './index.ts';

// 回放报告的渲染与列举。报告以 JSON 落在 wakes/<wakeId>/replay-<时刻>.json，旁边一份同名 .md 给人看

export function renderReplay(r: ReplayReport): string {
  const L = [`# 回放 ${r.wakeId}（${localTime(r.ts)}）`, '', `模型 ${r.model}；章程 ${r.charter}；${Math.round(r.durationMs / 1000)}s，${r.tokens} token；${r.endedWith}${r.outcome !== r.endedWith ? `（${r.outcome}）` : ''}`];
  const ctx: string[] = [];
  if (r.seed === 'fork') ctx.push(`从原线程在这次唤醒之前分叉，前文一致${r.seedNote ? `（${r.seedNote}）` : ''}`);
  else ctx.push(`新线程${r.context.priorWakesInThread !== null && r.context.priorWakesInThread > 0 ? `，原唤醒前同一线程里还有 ${r.context.priorWakesInThread} 次唤醒的上下文，回放没有` : ''}${r.seedNote ? `（${r.seedNote}）` : ''}`);
  if (r.context.midWakeMessages) ctx.push(`原唤醒醒着时收到 ${r.context.midWakeMessages} 条追加消息，回放没有`);
  L.push(`线程：${ctx.join('；')}`);
  if (r.commands.replay.length || r.commands.original?.length) L.push(`命令：心智自己跑的，看到的是现在的仓库，不是当时的。原唤醒 ${r.commands.original ? r.commands.original.map((c) => cutCmd(c.command)).join('；') || '0 条' : '没记'}；回放 ${r.commands.replay.map((c) => cutCmd(c.command)).join('；') || '0 条'}`);
  L.push(`应答：记录 ${r.answers.record}、现读 ${r.answers.live}、合成 ${r.answers.synth}`, '', `## 结论：${r.comparison.verdict}`, '');
  const c = r.comparison;
  L.push(`对外的动作：原唤醒 ${c.decisions.original.length}，回放 ${c.decisions.replay.length}${c.verdict === '决定一致' && c.decisions.original.length ? '，相同' : ''}；对齐 ${c.sameTools} 步（要点不同 ${c.gistDiffers}），只有原唤醒 ${c.onlyOriginal} 步，只有回放 ${c.onlyReplay} 步`);
  if (c.decisions.missing.length) L.push('', '原唤醒做了、回放没做：', ...c.decisions.missing.map((g) => `- ${g}`));
  if (c.decisions.extra.length) L.push('', '回放做了、原唤醒没做：', ...c.decisions.extra.map((g) => `- ${g}`));
  L.push('', '## 逐步', '', '| 原唤醒 | 回放 | 应答 |', '| --- | --- | --- |');
  for (const s of c.steps) {
    const rc = s.replayIndex === null ? null : r.calls[s.replayIndex] ?? null;
    const mark = (x: CallLike | null) => (x ? `${gist(x)}${x.outcome !== 'accepted' ? ` ✗${x.outcome === 'rejected' ? '' : '失败'}` : ''}` : '—');
    L.push(`| ${s.same ? '' : '**≠** '}${esc(mark(s.original))} | ${esc(mark(s.replay))} | ${rc ? from(rc.from) : ''} |`);
  }
  if (r.lastMessage) L.push('', '## 回放的留言', '', r.lastMessage);
  return L.join('\n') + '\n';
}

const esc = (s: string) => s.replace(/\|/g, '\\|');
const cutCmd = (c: string) => c.replace(/\s+/g, ' ').trim().slice(0, 60);
const from = (f: ReplayCall['from']) => ({ record: '记录', live: '现读', synth: '合成', gate: '门禁' })[f];

// 一次唤醒留下的回放报告，新的在前
export function listReplays(wakesDir: string, wakeId: string): ReplayReport[] {
  const dir = join(wakesDir, wakeId);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => /^replay-.*\.json$/.test(f)).sort().reverse().map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as ReplayReport);
}
