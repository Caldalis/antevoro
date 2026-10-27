import { execCodex } from '../codex/exec.ts';
import { Store } from '../store/repo.ts';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { WorktreeManager } from './worktree.ts';
import { assessRisk } from './risk-assessor.ts';
import type { Goal, InboxItem, ItemType, Nudge } from '../shared/types.ts';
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
  const notes = store.listWakes(5).map((w) => w.selfNote).filter((n): n is string => !!n);
  const reacted = store.listItems({ status: ['reacted'] }).slice(0, 8);
  const prompt = renderDigestText(digest, goals, notes, worktreeManager.getWorkspaceRoot(), reacted);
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

  const ctx = await wm.create(intent.goalId ?? 'adhoc');
  try {
    const depsNote = await wm.prepareDeps(ctx, codexHome);
    const r = await wm.runWork(ctx, intent, charter, codexHome, depsNote);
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
    // 用户看到的 diff 必须就是落地的东西：手没提交的部分由 daemon 补一个提交
    const leftover = wm.commitLeftovers(ctx);
    const leftoverNote = leftover === 'committed'
      ? '\n（手没提交的改动已由 daemon 补成一个提交）'
      : leftover === 'refused'
        ? '\n（worktree 里有依赖目录之类不该提交的东西，daemon 没有补提交；Y 会被拒绝，用 E 接手或 N 丢弃）'
        : '';
    insertItem(store, {
      type: 'decide', goalId: intent.goalId, title: `已准备：${intent.what.slice(0, 60)}`,
      detail: `${r.summary}\n\n${formatChanges(changes)}${leftoverNote}\n\nworktree: ${ctx.path}\nbranch: ${ctx.workBranch} → ${ctx.baseBranch}\n风险：${risk.explanation}`,
      options: null, nudge: 2, whyNow: intent.why,
      landing: JSON.stringify({ kind: 'git.merge', repo: wm.getWorkspaceRoot(), worktree: ctx.path, branch: ctx.workBranch, into: ctx.baseBranch }),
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

function renderDigestText(digest: Digest, goals: Goal[], notes: string[], workspaceRoot: string, reacted: InboxItem[]): string {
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
  L.push('## 用户最近的反应');
  if (!reacted.length) L.push('（无）');
  for (const i of reacted) L.push(`- ${i.reactedAt?.slice(0, 16) ?? ''} ${i.reaction}「${i.title.slice(0, 60)}」`);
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
  options: string[] | null; nudge: Nudge; whyNow: string; landing?: string;
}

function insertItem(store: Store, d: ItemDraft): void {
  // goalId 来自模型：不在库里就置空，免得外键失败把整次唤醒弄丢
  const goalId = d.goalId && store.getGoal(d.goalId) ? d.goalId : null;
  store.insertItem({
    id: `item-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    type: d.type, goalId, reportId: null, handId: null, status: 'pending',
    title: d.title, detail: d.detail, source: 'hand', badges: [],
    rLevel: null, capability: null, options: d.options, whyNow: d.whyNow, nudge: d.nudge,
    landing: d.landing ?? null, undo: null,
    createdAt: new Date().toISOString(), publishedAt: null, reaction: null, reactedAt: null,
  });
}

function recordWake(
  store: Store, digest: Digest, startMs: number, decisions: unknown[],
  selfNote: string, tokens: number | null, outcome: string
): void {
  store.insertWake({ id: digest.wakeId, ts: digest.now, reason: digest.reason, urgent: digest.urgent, digestHash: `${digest.now}-${digest.reason.triggers.length}`, flags: {} });
  store.finishWake(digest.wakeId, { selfNote, tokens, durationMs: Date.now() - startMs, outcome, toolCallCount: decisions.length, endedWith: null, sleepUntil: null });
}

function formatChanges(c: { modified: string[]; created: string[]; deleted: string[]; commits: Array<{ hash: string; message: string }> }): string {
  const L: string[] = [];
  if (c.commits.length) L.push(`提交：\n${c.commits.map(x => `  ${x.hash.slice(0, 7)} ${x.message}`).join('\n')}`);
  // analyzeChanges 是相对出发分支的全部改动（已提交加未提交）
  if (c.modified.length) L.push(`改动的文件：${c.modified.join('、')}`);
  if (c.created.length) L.push(`新增的文件：${c.created.join('、')}`);
  if (c.deleted.length) L.push(`删除的文件：${c.deleted.join('、')}`);
  return L.join('\n');
}
