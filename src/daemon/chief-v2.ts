import { execCodex } from '../codex/exec.ts';
import { Store } from '../store/repo.ts';
import { readFileSync } from 'node:fs';
import { WorktreeManager } from './worktree.ts';
import { assessRisk } from './risk-assessor.ts';
import type { Digest, ChiefThinking, WorkIntent } from '../shared/types-v2.ts';

/**
 * Chief 唤醒：开放式架构
 *
 * 不再强制固定的决定类型，而是：
 * 1. Chief 理解状况，判断优先级
 * 2. 决定 sleep/work/ask
 * 3. 如果 work，描述意图（自然语言）
 * 4. Daemon 创建 worktree，执行任务
 * 5. 分析结果，评估风险
 */
export async function wakeChief(
  store: Store,
  digest: Digest,
  codexHome: string,
  memoryDir: string,
  worktreeManager: WorktreeManager
): Promise<void> {
  const startMs = Date.now();

  // 加载 charter（简化版，不再列举固定决定类型）
  const charter = readFileSync(`${memoryDir}/charter-v2.md`, 'utf8');

  const prompt = renderDigestText(digest, charter);

  try {
    // 执行 codex
    const result = await execCodex(prompt, {
      model: 'deepseek-v4.1-flash-mb',
      modelProvider: 'modelbest',
      cwd: memoryDir,
      sandbox: 'read-only',
      approvalPolicy: 'never',
      developerInstructions: charter,
      codexHome,
    });

    console.log(`[chief] codex completed, errors: ${result.errors.length}`);

    // 解析 thinking
    let thinking: ChiefThinking;
    try {
      const cleaned = result.output.trim().replace(/^```(?:json)?/, '').replace(/```$/, '');
      thinking = JSON.parse(cleaned);
    } catch (e) {
      throw new Error(`Failed to parse chief thinking: ${e}\nOutput: ${result.output.slice(0, 500)}`);
    }

    // 根据 nextMove 处理
    let outcome = '';

    if (thinking.nextMove === 'sleep') {
      outcome = `sleep: ${thinking.sleepWhy}`;
      console.log(`[chief] decided to sleep: ${thinking.sleepWhy}`);

    } else if (thinking.nextMove === 'work' && thinking.workIntent) {
      outcome = await handleWork(
        store,
        thinking.workIntent,
        worktreeManager,
        codexHome,
        memoryDir
      );

    } else if (thinking.nextMove === 'ask' && thinking.question) {
      // 生成收件箱条目
      store.insertItem({
        id: `item-${Date.now()}`,
        type: 'question',
        goalId: null,
        reportId: null,
        status: 'pending',
        title: thinking.question.text,
        detail: thinking.question.context,
        source: null,
        badges: [],
        rLevel: null,
        capability: null,
        options: thinking.question.options ?? null,
        whyNow: 'chief asked',
        nudge: thinking.question.blocking ? 3 : 1,
        createdAt: new Date().toISOString(),
        publishedAt: null,
        reaction: null,
        reactedAt: null,
      });
      outcome = `asked: ${thinking.question.text}`;
    }

    // 记录 wake
    const durationMs = Date.now() - startMs;
    store.insertWake({
      id: digest.wakeId,
      ts: digest.now,
      reason: digest.reason,
      urgent: digest.urgent,
      digestHash: hashDigest(digest),
      decisions: [thinking], // 存储完整 thinking
      selfNote: thinking.understanding, // 用 understanding 作为 selfNote
      tokens: result.usage?.totalTokens ?? null,
      durationMs,
      outcome,
    });

    console.log(`[chief] wake ${digest.wakeId} completed: ${outcome}`);

  } catch (err) {
    const durationMs = Date.now() - startMs;
    store.insertWake({
      id: digest.wakeId,
      ts: digest.now,
      reason: digest.reason,
      urgent: digest.urgent,
      digestHash: hashDigest(digest),
      decisions: [],
      selfNote: '',
      tokens: null,
      durationMs,
      outcome: `failed: ${err instanceof Error ? err.message : String(err)}`,
    });
    throw err;
  }
}

async function handleWork(
  store: Store,
  intent: WorkIntent,
  worktreeManager: WorktreeManager,
  codexHome: string,
  memoryDir: string
): Promise<string> {
  console.log(`[chief] starting work: ${intent.what}`);

  // 是否需要 worktree
  if (!intent.needsIsolation) {
    // 不需要隔离，直接在 memory 目录执行（例如更新 world.md）
    // TODO: 实现简单的内存更新逻辑
    return 'completed simple task (no worktree)';
  }

  // 创建 worktree
  const context = await worktreeManager.create(
    intent.goalId ?? `temp-${Date.now()}`,
    'main'
  );

  try {
    // 加载 hand charter
    const handCharter = readFileSync(`${memoryDir}/../charter/hand-charter-v2.md`, 'utf8');

    // 在 worktree 中执行
    const workResult = await worktreeManager.runWork(
      context,
      intent,
      handCharter,
      codexHome
    );

    console.log(`[chief] work completed: ${workResult.status}`);

    // 分析变更
    const changes = worktreeManager.analyzeChanges(context);

    // 评估风险
    const risk = assessRisk(changes, workResult);

    console.log(`[chief] risk level: ${risk.level}, decision: ${risk.decision}`);

    // 根据风险决定
    if (risk.decision === 'execute') {
      // 安全，直接 merge
      // TODO: 实现 merge 逻辑
      await worktreeManager.cleanup(context);
      return `executed: ${workResult.summary}`;

    } else if (risk.decision === 'ask-user') {
      // 生成收件箱条目
      store.insertItem({
        id: `item-${Date.now()}`,
        type: 'decide',
        goalId: intent.goalId,
        reportId: null,
        status: 'pending',
        title: `Work ready: ${intent.what.slice(0, 60)}`,
        detail: `${workResult.summary}\n\nChanges:\n${formatChanges(changes)}\n\nRisk: ${risk.explanation}`,
        source: null,
        badges: [risk.level],
        rLevel: null,
        capability: null,
        options: ['Y', 'N'],
        whyNow: 'prepared action needs confirmation',
        nudge: 2,
        createdAt: new Date().toISOString(),
        publishedAt: null,
        reaction: null,
        reactedAt: null,
      });

      return `prepared, waiting for user confirmation (worktree: ${context.path})`;

    } else {
      // 拒绝
      await worktreeManager.cleanup(context);
      return `rejected: ${risk.explanation}`;
    }

  } catch (err) {
    // 清理 worktree
    await worktreeManager.cleanup(context);
    throw err;
  }
}

function renderDigestText(digest: Digest, charter: string): string {
  const lines: string[] = [];

  lines.push('# 当前状况');
  lines.push('');
  lines.push(`**时间**：${digest.now}`);
  lines.push(`**距上次唤醒**：${Math.floor(digest.sinceLastWakeMs / 1000)}s`);
  lines.push('');

  lines.push('## 唤醒原因');
  for (const t of digest.reason.triggers) {
    lines.push(`- ${t.why}`);
  }
  lines.push('');

  lines.push('## 用户');
  lines.push(`注意力：${digest.user.attention}，空闲 ${digest.user.idleMinutes} 分钟`);
  lines.push('');

  lines.push('## 收件箱');
  lines.push(`待处理 ${digest.inbox.pending} 条`);
  lines.push('');

  lines.push('---');
  lines.push('');
  lines.push('请输出你的思考：');
  lines.push('');
  lines.push('```json');
  lines.push('{');
  lines.push('  "understanding": "对当前状况的理解",');
  lines.push('  "priority": "现在最重要的事",');
  lines.push('  "nextMove": "sleep | work | ask",');
  lines.push('  "reasoning": "推理过程"');
  lines.push('}');
  lines.push('```');

  return lines.join('\n');
}

function hashDigest(digest: Digest): string {
  return `${digest.now}-${digest.reason.triggers.length}`;
}

function formatChanges(changes: { modified: string[]; created: string[]; deleted: string[]; commits: Array<{ hash: string; message: string }> }): string {
  const lines: string[] = [];

  if (changes.modified.length > 0) {
    lines.push(`Modified: ${changes.modified.join(', ')}`);
  }
  if (changes.created.length > 0) {
    lines.push(`Created: ${changes.created.join(', ')}`);
  }
  if (changes.deleted.length > 0) {
    lines.push(`Deleted: ${changes.deleted.join(', ')}`);
  }
  if (changes.commits.length > 0) {
    lines.push(`Commits: ${changes.commits.length}`);
    for (const c of changes.commits) {
      lines.push(`  - ${c.message}`);
    }
  }

  return lines.join('\n');
}
