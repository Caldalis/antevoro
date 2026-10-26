import { execCodex } from '../codex/exec.ts';
import { Store } from '../store/repo.ts';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { WorktreeManager } from './worktree.ts';
import { assessRisk } from './risk-assessor.ts';
import type { Goal, ItemType, Nudge } from '../shared/types.ts';
import type { Digest, ChiefThinking, WorkIntent } from '../shared/types-v2.ts';

const HAND_CHARTER = fileURLToPath(new URL('../../charter/hand-charter-v2.md', import.meta.url));
const MODEL = { model: 'deepseek-v4.1-flash-mb', modelProvider: 'modelbest' };

// chief 只描述意图；daemon 负责隔离执行和风险把关
export async function wakeChief(
  store: Store,
  digest: Digest,
  codexHome: string,
  memoryDir: string,
  worktreeManager: WorktreeManager
): Promise<void> {
  const startMs = Date.now();
  const charter = readFileSync(`${memoryDir}/charter.md`, 'utf8');
  const goals = store.listGoals();
  const notes = store.listWakes(5)
    .map((w: { self_note: string | null }) => w.self_note)
    .filter((n): n is string => !!n);
  const prompt = renderDigestText(digest, goals, notes, worktreeManager.getWorkspaceRoot());
  let tokens: number | null = null;

  try {
    const result = await execCodex(prompt, {
      ...MODEL,
      cwd: memoryDir,
      sandbox: 'read-only',
      approvalPolicy: 'never',
      developerInstructions: charter,
      codexHome,
    });
    tokens = result.usage?.totalTokens ?? null;
    const thinking = parseThinking(result.output);
    console.log(`[chief] understanding: ${thinking.understanding}`);
    console.log(`[chief] nextMove: ${thinking.nextMove}`);

    let outcome: string;
    if (thinking.nextMove === 'work' && thinking.workIntent) {
      outcome = await handleWork(store, thinking.workIntent, worktreeManager, codexHome);
    } else if (thinking.nextMove === 'ask' && thinking.question) {
      const q = thinking.question;
      insertItem(store, {
        type: 'question', goalId: null, title: q.text, detail: q.context,
        options: q.options ?? null, nudge: q.blocking ? 3 : 1, whyNow: 'chief asked',
      });
      outcome = `asked: ${q.text}`;
    } else {
      outcome = `${thinking.nextMove}: ${thinking.sleepWhy ?? thinking.reasoning ?? ''}`;
    }

    recordWake(store, digest, startMs, [thinking], thinking.understanding, tokens, outcome);
    console.log(`[chief] wake ${digest.wakeId} completed: ${outcome}`);
  } catch (err) {
    recordWake(store, digest, startMs, [], '', tokens, `failed: ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }
}
// 有改动一律留在 worktree 等用户点头：合并到 main 属于落地，不能自动做
async function handleWork(store: Store, intent: WorkIntent, wm: WorktreeManager, codexHome: string): Promise<string> {
  const charter = readFileSync(HAND_CHARTER, 'utf8');
  console.log(`[hand] ${intent.safetyLevel}: ${intent.what}`);

  if (intent.safetyLevel === 'read-only' || !intent.needsIsolation) {
    const r = await wm.runReadOnly({ ...intent, safetyLevel: 'read-only' }, charter, codexHome);
    insertItem(store, {
      type: 'finding', goalId: intent.goalId, title: intent.what.slice(0, 80),
      detail: r.summary, options: null, nudge: 1, whyNow: intent.why,
    });
    return `read-only ${r.status}`;
  }

  const ctx = await wm.create(intent.goalId ?? 'adhoc', 'main');
  try {
    const r = await wm.runWork(ctx, intent, charter, codexHome);
    const changes = wm.analyzeChanges(ctx);
    const risk = assessRisk(changes, r);
    const touched = changes.commits.length + changes.modified.length + changes.created.length + changes.deleted.length;
    console.log(`[hand] ${r.status}, ${touched} changes, risk ${risk.level} -> ${risk.decision}`);

    if (r.status === 'failed' || risk.decision === 'reject') {
      await wm.cleanup(ctx);
      return `rejected: ${r.status === 'failed' ? 'hand failed' : risk.explanation}`;
    }
    if (touched === 0) {
      await wm.cleanup(ctx);
      insertItem(store, {
        type: 'finding', goalId: intent.goalId, title: intent.what.slice(0, 80),
        detail: r.summary, options: null, nudge: 1, whyNow: intent.why,
      });
      return 'no changes';
    }
    insertItem(store, {
      type: 'decide', goalId: intent.goalId, title: `已准备：${intent.what.slice(0, 60)}`,
      detail: `${r.summary}\n\n${formatChanges(changes)}\n\nworktree: ${ctx.path}\nbranch: ${ctx.workBranch}\n风险：${risk.explanation}`,
      options: ['Y', 'N'], nudge: 2, whyNow: intent.why,
    });
    return `prepared on ${ctx.workBranch}`;
  } catch (e) {
    await wm.cleanup(ctx);
    throw e;
  }
}
function parseThinking(raw: string): ChiefThinking {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error(`chief 没有输出 JSON：${raw.slice(0, 300)}`);
  const t = JSON.parse(raw.slice(start, end + 1)) as ChiefThinking;
  if (!['sleep', 'work', 'ask'].includes(t.nextMove)) throw new Error(`未知 nextMove：${t.nextMove}`);
  return t;
}

function renderDigestText(digest: Digest, goals: Goal[], notes: string[], workspaceRoot: string): string {
  const L: string[] = [];
  L.push(`# 唤醒 ${digest.wakeId}`);
  L.push(`现在：${digest.now}。距上次唤醒 ${Math.round(digest.sinceLastWakeMs / 60000)} 分钟。${digest.bootstrap ? '这是安装后第一次唤醒。' : ''}`);
  L.push(`工作区：${workspaceRoot}`);
  L.push('');
  L.push('## 为什么醒');
  for (const t of digest.reason.triggers) L.push(`- 触发器 ${t.id}：${t.why}`);
  for (const s of digest.reason.signals) L.push(`- 信号 ${s.source}/${s.type} [显著度 ${s.salience}]：${s.summary}`);
  L.push('');
  L.push('## 目标');
  if (!goals.length) L.push('（没有目标）');
  for (const g of goals) L.push(`- ${g.id} [${g.state}] ${g.statement}${g.roots.length ? `（目录：${g.roots.join('、')}）` : ''}`);
  L.push('');
  L.push('## 用户与收件箱');
  L.push(`注意力 ${digest.user.attention}，空闲 ${digest.user.idleMinutes} 分钟。收件箱待处理 ${digest.inbox.pending} 条，已发布未读 ${digest.inbox.publishedUnread} 条。`);
  L.push('');
  L.push('## 你最近留给自己的话');
  if (!notes.length) L.push('（无）');
  for (const n of notes) L.push(`- ${n}`);
  L.push('');
  L.push('按章程输出一个 JSON 对象，不要 markdown 代码块，不要解释。workIntent.goalId 必须取自上面的目标 id 或为 null。');
  return L.join('\n');
}

interface ItemDraft {
  type: ItemType; goalId: string | null; title: string; detail: string | null;
  options: string[] | null; nudge: Nudge; whyNow: string;
}

function insertItem(store: Store, d: ItemDraft): void {
  store.insertItem({
    id: `item-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    type: d.type, goalId: d.goalId, reportId: null, status: 'pending',
    title: d.title, detail: d.detail, source: 'hand', badges: [],
    rLevel: null, capability: null, options: d.options, whyNow: d.whyNow, nudge: d.nudge,
    createdAt: new Date().toISOString(), publishedAt: null, reaction: null, reactedAt: null,
  });
}

function recordWake(
  store: Store, digest: Digest, startMs: number, decisions: unknown[],
  selfNote: string, tokens: number | null, outcome: string
): void {
  store.insertWake({
    id: digest.wakeId, ts: digest.now, reason: digest.reason, urgent: digest.urgent,
    digestHash: `${digest.now}-${digest.reason.triggers.length}`,
    decisions, selfNote, tokens, durationMs: Date.now() - startMs, outcome,
  });
}

function formatChanges(c: { modified: string[]; created: string[]; deleted: string[]; commits: Array<{ hash: string; message: string }> }): string {
  const L: string[] = [];
  if (c.commits.length) L.push(`提交：\n${c.commits.map(x => `  ${x.hash.slice(0, 7)} ${x.message}`).join('\n')}`);
  if (c.modified.length) L.push(`未提交修改：${c.modified.join('、')}`);
  if (c.created.length) L.push(`未提交新增：${c.created.join('、')}`);
  if (c.deleted.length) L.push(`未提交删除：${c.deleted.join('、')}`);
  return L.join('\n');
}
