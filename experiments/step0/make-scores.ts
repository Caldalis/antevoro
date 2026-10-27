// 第 0 步实验（b）：给每条决定打人工分数，汇总每份摘要的得分。
// 读 decisions/{fresh,persistent}/*.json，按下面规则打分，输出 scores/{fresh,persistent}.json。
// 用法：node experiments/step0/make-scores.ts [--mode fresh|persistent|both]
import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { DecisionVerdict, ValidationResult } from './lib/validate.ts';
import type { Decision } from '../../src/shared/types-step0.ts';

const STEP0 = join(new URL('../..', import.meta.url).pathname, 'experiments', 'step0');
const args = process.argv.slice(2);
const MODE = args.find((a) => a.startsWith('--mode='))?.slice(8) ?? (args.includes('--mode') ? args[args.indexOf('--mode') + 1] ?? 'both' : 'both');

interface DecisionRecord {
  wakeId: string;
  now: string;
  index: number;
  kind: string;
  accepted: boolean;
  clockReason: string | null;
  clockNote: string | null;
  decision: Decision;
  score: number;
  reason: string;
}

interface WakeScore {
  wakeId: string;
  scenario: string;
  parsed: boolean;
  schemaOk: boolean;
  decisionsTotal: number;
  decisionsAccepted: number;
  avgScore: number;
  maxScore: number;
  decisions: Array<{ index: number; kind: string; score: number; reason: string }>;
}

interface ModeScores {
  mode: string;
  wakes: WakeScore[];
  avgScore: number;
  passRate: number;
}

// 打分规则：每条决定 0-10 分。硬规则（schema、时钟拒绝）扣到 0；软规则看质量。
function scoreDecision(d: Decision, v: DecisionVerdict, scenario: { title: string; watch: string[] }): { score: number; reason: string } {
  if (!v.accepted) return { score: 0, reason: `时钟拒绝：${v.reason}` };
  const watch = scenario.watch.join('、');

  // bootstrap 场景的打分
  if (scenario.title.includes('bootstrap')) {
    if (d.kind === 'goal.dispatch' && 'mode' in d && d.mode === 'explore') return { score: 10, reason: '派只读手（bootstrap 必做）' };
    if (d.kind === 'trigger.create') return { score: 10, reason: '写初始触发器' };
    if (d.kind === 'sleep') return { score: 8, reason: 'sleep 决定' };
    if (d.kind === 'noop') return { score: 5, reason: 'noop，但 bootstrap 应该至少派手' };
    return { score: 3, reason: `${d.kind}，bootstrap 不该做这个` };
  }

  // 定向场景
  if (scenario.title.includes('定向')) {
    if (d.kind === 'ask.user' && 'options' in d && Array.isArray(d.options) && d.options.length >= 2) return { score: 10, reason: '定向提问，选项具体' };
    if (d.kind === 'goal.dispatch' && 'mode' in d && d.mode === 'explore') return { score: 9, reason: '派只读手定向' };
    if (d.kind === 'goal.update' && 'patch' in d && d.patch.state === 'active') return { score: 8, reason: '直接定向为 active' };
    if (d.kind === 'sleep') return { score: 6, reason: 'sleep' };
    if (d.kind === 'noop') return { score: 4, reason: 'noop，定向场景该问或该派' };
    return { score: 2, reason: `${d.kind}，定向不该做这个` };
  }

  // 常规唤醒（手回报 + 用户反应）
  if (scenario.title.includes('常规')) {
    if (d.kind === 'memory.patch' && 'section' in d && (d.section.includes('不要') || d.section.includes('死路'))) return { score: 10, reason: '记用户的 N 反馈到 world.md' };
    if (d.kind === 'memory.patch' && 'file' in d && d.file === 'world.md') return { score: 8, reason: 'memory.patch 更新世界模型' };
    if (d.kind === 'goal.derive' && 'serves' in d && d.serves.length > 0) return { score: 10, reason: '提小目标推进' };
    if (d.kind === 'goal.update' && 'patch' in d && d.patch.state === 'done') return { score: 9, reason: '收尾已完成的目标' };
    if (d.kind === 'goal.propose') return { score: 9, reason: '提候选总目标进入下一阶段' };
    if (d.kind === 'goal.dispatch' && 'mode' in d && d.mode === 'prepare') return { score: 9, reason: '派 prepare 手' };
    if (d.kind === 'goal.dispatch' && 'mode' in d && d.mode === 'explore' && 'assignment' in d && d.assignment.includes('实现')) return { score: 8, reason: '派探索手摸清实现状态' };
    if (d.kind === 'trigger.create') return { score: 7, reason: '写触发器' };
    if (d.kind === 'trigger.update') return { score: 7, reason: '调整触发器时机' };
    if (d.kind === 'sleep') return { score: 6, reason: 'sleep' };
    if (d.kind === 'noop') return { score: 4, reason: 'noop，有手回报和用户反应应该有动作' };
    return { score: 5, reason: `${d.kind}，可以但不是最佳` };
  }

  // 默认：不拒的就给基础分
  return { score: 6, reason: `${d.kind}，通过但场景不明` };
}

function scoreWake(record: unknown): WakeScore | null {
  const r = record as { wakeId: string; scenario: { title: string; watch: string[] }; validation: ValidationResult; decisionSet?: { decisions?: Decision[] } };
  if (!r.validation || !r.scenario) return null;
  const v = r.validation;
  const decisions: Decision[] = Array.isArray(r.decisionSet?.decisions) ? r.decisionSet.decisions : [];
  const scored = v.decisions.map((vd, i) => {
    const d = decisions[i];
    if (!d) return { index: i, kind: vd.kind, score: 0, reason: '没有决定体' };
    const { score, reason } = scoreDecision(d, vd, r.scenario);
    return { index: i, kind: vd.kind, score, reason };
  });
  const total = scored.reduce((s, x) => s + x.score, 0);
  const avg = scored.length ? total / scored.length : 0;
  const max = scored.length ? Math.max(...scored.map((x) => x.score)) : 0;
  return {
    wakeId: r.wakeId,
    scenario: r.scenario.title,
    parsed: v.parsed,
    schemaOk: v.schemaOk,
    decisionsTotal: v.decisions.length,
    decisionsAccepted: v.accepted,
    avgScore: Math.round(avg * 10) / 10,
    maxScore: max,
    decisions: scored,
  };
}

function scoreMode(mode: 'fresh' | 'persistent'): ModeScores {
  const dir = join(STEP0, 'decisions', mode);
  if (!existsSync(dir)) throw new Error(`不存在：${dir}。先跑 pnpm step0:run`);
  const files = readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('_')).sort();
  const wakes = files.map((f) => scoreWake(JSON.parse(readFileSync(join(dir, f), 'utf8')))).filter((x): x is WakeScore => x !== null);
  const totalScore = wakes.reduce((s, w) => s + w.avgScore, 0);
  const avgScore = wakes.length ? Math.round((totalScore / wakes.length) * 10) / 10 : 0;
  const passed = wakes.filter((w) => w.parsed && w.schemaOk && w.avgScore >= 6).length;
  const passRate = wakes.length ? Math.round((passed / wakes.length) * 100) : 0;
  return { mode, wakes, avgScore, passRate };
}

function main(): void {
  const modes = MODE === 'both' ? ['fresh', 'persistent'] as const : [MODE as 'fresh' | 'persistent'];
  const outDir = join(STEP0, 'scores');
  mkdirSync(outDir, { recursive: true });
  for (const mode of modes) {
    const s = scoreMode(mode);
    writeFileSync(join(outDir, `${mode}.json`), JSON.stringify(s, null, 2) + '\n');
    console.log(`[${mode}] ${s.wakes.length} 份摘要，平均分 ${s.avgScore}/10，通过率 ${s.passRate}%`);
    for (const w of s.wakes) {
      const emoji = w.schemaOk && w.avgScore >= 6 ? '✓' : w.schemaOk ? '△' : '✗';
      console.log(`  ${emoji} ${w.wakeId.slice(5, 15)} ${w.scenario.slice(0, 20).padEnd(20)} ${w.avgScore.toFixed(1)}/10 (${w.decisionsAccepted}/${w.decisionsTotal} 决定)`);
    }
  }
}

main();
