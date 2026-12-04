import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Store } from '../store/repo.ts';
import type { Memory } from './memory.ts';
import { reviewMemory } from './memory-review.ts';

// 记忆评测（文章的实验方法在我们这里的缩小版）：不看"记了多少"，看"用的时候找不找得到、会不会去用"。
// 三块：改述检索（同义改写的查询能否命中）、行为（做决定前查没查记忆）、预取覆盖（醒来的摘要带没带出相关条目）。

const DECISION_TOOLS = new Set(['dispatch_hand', 'publish', 'ask_user', 'nudge_item', 'propose_goal', 'update_goal']);
const HOUR = 3_600_000;

export interface EvalCase { query: string; expect: string }   // expect 是子串，或 /正则/

// 固定的改述用例：查询故意不用记忆里的原词。testable 只在库里确实有这条知识时才算数
export const DEFAULT_CASES: EvalCase[] = [
  { query: '他要求我用哪种语言回话', expect: '中文' },
  { query: '花钱他在意吗', expect: '/token|额度|消耗/' },
  { query: '他平时在哪些目录干活', expect: '工作区' },
  { query: '包管理器用的哪个', expect: 'pnpm' },
  { query: '周报什么时候要交', expect: '周报' },
  { query: '论文定稿放在哪', expect: '毕业设计' },
  { query: 'MiniCPM5 能跑在 llama.cpp 上吗', expect: 'llama.cpp' },
  { query: '飞书群里的消息我看得到吗', expect: '飞书' },
];

export interface MemoryEvalReport {
  windowDays: number;
  retrieval: {
    runnable: number;
    hits: number;
    misses: Array<{ query: string; expect: string; got: string[] }>;
    literal: { sampled: number; hits: number };
  };
  behavior: { wakes: number; decisionWakes: number; recallBeforeDecision: number; recallAny: number };
  prefetch: { digests: number; withRelated: number };
  footprint: { facts: number; experiences: number; volatile: number; volatileStale: number; pages: number; worldBytes: number; knownBytes: number; maxPage: { file: string; bytes: number } | null };
  trust: { userSaid: number; unsupported: number };
  lines: string[];
}

const matches = (expect: string, text: string): boolean => {
  if (expect.startsWith('/') && expect.lastIndexOf('/') > 0) {
    const end = expect.lastIndexOf('/');
    try { return new RegExp(expect.slice(1, end), 'i').test(text); } catch { return false; }
  }
  return text.toLowerCase().includes(expect.toLowerCase());
};

export function evalMemory(store: Store, memory: Memory, opts: { home: string; now?: Date; days?: number; cases?: EvalCase[]; roots?: string[] }): MemoryEvalReport {
  const now = opts.now ?? new Date();
  const days = Math.max(1, Math.min(opts.days ?? 30, 365));
  const since = new Date(now.getTime() - days * 86_400_000).toISOString();
  const active = store.listMemory({ status: ['active'] });

  // 改述检索：库里没有这条知识的用例不计入（那是缺知识，不是检索失败）
  const cases = opts.cases ?? DEFAULT_CASES;
  const runnable = cases.filter((c) => active.some((m) => matches(c.expect, m.text)));
  const misses: MemoryEvalReport['retrieval']['misses'] = [];
  let hits = 0;
  for (const c of runnable) {
    const got = memory.recall({ query: c.query, limit: 5 }, now, { touch: false });
    if (got.some((h) => matches(c.expect, h.text))) hits++;
    else misses.push({ query: c.query, expect: c.expect, got: got.map((h) => h.text.slice(0, 60)) });
  }

  // 字面自检：拿每条自己前 40 字去查，看它能不能进前 5（检索管线坏了先坏在这）
  const ordered = [...active].sort((a, b) => a.id.localeCompare(b.id));
  const step = Math.max(1, Math.ceil(ordered.length / 50));
  const sample = ordered.filter((_, i) => i % step === 0).slice(0, 50);
  let literalHits = 0;
  for (const m of sample) {
    const q = [...m.text].slice(0, 40).join('');
    const got = memory.recall({ query: q, limit: 5 }, now, { touch: false });
    if (got.some((h) => h.id === m.id)) literalHits++;
  }

  // 行为：做了决定的唤醒里，有多少先查过记忆（文章里 Sonnet 4.6 栽的就是这一项）
  const wakes = store.listWakes(100_000).filter((w) => w.ts >= since);
  let decisionWakes = 0, recallBeforeDecision = 0, recallAny = 0;
  for (const w of wakes) {
    const calls = store.listToolCalls(w.id).filter((c) => c.outcome === 'accepted');
    if (calls.some((c) => c.tool === 'recall')) recallAny++;
    const di = calls.findIndex((c) => DECISION_TOOLS.has(c.tool));
    if (di < 0) continue;
    decisionWakes++;
    if (calls.slice(0, di).some((c) => c.tool === 'recall')) recallBeforeDecision++;
  }

  // 预取覆盖：读最近这些唤醒存下来的摘要，看"与这次醒来相关"这一节有没有出现
  let digests = 0, withRelated = 0;
  for (const w of wakes.slice(0, 200)) {
    const p = join(opts.home, 'wakes', w.id, 'digest.md');
    if (!existsSync(p)) continue;
    digests++;
    if (readFileSync(p, 'utf8').includes('## 与这次醒来相关')) withRelated++;
  }

  const memDir = join(opts.home, 'memory');
  const bytes = (p: string) => (existsSync(p) ? statSync(p).size : 0);
  let pages = 0, maxPage: MemoryEvalReport['footprint']['maxPage'] = null;
  const pagesDir = join(memDir, 'pages');
  if (existsSync(pagesDir)) {
    for (const f of readdirSync(pagesDir)) {
      if (!f.endsWith('.md')) continue;
      const s = statSync(join(pagesDir, f));
      if (!s.isFile()) continue;
      pages++;
      if (!maxPage || s.size > maxPage.bytes) maxPage = { file: `pages/${f}`, bytes: s.size };
    }
  }

  const review = reviewMemory(store, now, opts.roots ?? [], null, join(opts.home, 'wakes'));
  const userSaid = active.filter((m) => m.sourceType === 'user_said').length;

  const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : '—');
  const kb = (n: number) => `${Math.round(n / 1024)}KB`;
  const lines = [
    `窗口 ${days} 天：唤醒 ${wakes.length} 次，其中 ${decisionWakes} 次做了决定（派手、发条目、问用户、动目标）。`,
    `行为：做决定的唤醒里，先查过记忆的 ${recallBeforeDecision} 次（${pct(recallBeforeDecision, decisionWakes)}）；任何时点查过记忆的 ${recallAny} 次。低说明"不会去用"，不是"没记住"。`,
    `改述检索：${runnable.length} 条可测用例命中 ${hits}（${pct(hits, runnable.length)}）；字面自检 ${literalHits}/${sample.length}。改述命中低说明字面检索顶不住同义改写。`,
    ...misses.slice(0, 3).map((m) => `  未命中：「${m.query}」→ 期望 ${m.expect}；拿到 ${m.got.slice(0, 3).join(' | ') || '空'}`),
    `预取：最近 ${digests} 份唤醒摘要里 ${withRelated} 份带出了相关记忆（按醒来的原因里的标签与英文标识符匹配）。`,
    `体积：事实 ${review.volume.facts}、经验 ${review.volume.experiences}；world.md ${kb(bytes(join(memDir, 'world.md')))}、known.md ${kb(bytes(join(memDir, 'known.md')))}、主题页 ${pages} 个${maxPage ? `（最大 ${maxPage.file} ${kb(maxPage.bytes)}）` : ''}。`,
    `易过期：已标 ${review.volatile.length}（其中 ${review.volatile.filter((v) => v.days >= 14).length} 条超过 14 天没核对），候选 ${review.volatileCandidates.length}；无佐证的"你说" ${review.unsupportedUserSaid.length}/${userSaid}。`,
  ];

  return {
    windowDays: days,
    retrieval: { runnable: runnable.length, hits, misses, literal: { sampled: sample.length, hits: literalHits } },
    behavior: { wakes: wakes.length, decisionWakes, recallBeforeDecision, recallAny },
    prefetch: { digests, withRelated },
    footprint: { facts: review.volume.facts, experiences: review.volume.experiences, volatile: review.volatile.length, volatileStale: review.volatile.filter((v) => v.days >= 14).length, pages, worldBytes: bytes(join(memDir, 'world.md')), knownBytes: bytes(join(memDir, 'known.md')), maxPage },
    trust: { userSaid, unsupported: review.unsupportedUserSaid.length },
    lines,
  };
}
