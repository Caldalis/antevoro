import { createClient } from '../codex/client.ts';
import { Store } from '../store/repo.ts';
import { readFileSync } from 'node:fs';
import type { Digest, DecisionSet } from '../shared/types.ts';

export async function wakeChief(store: Store, digest: Digest): Promise<void> {
  const startMs = Date.now();

  // Load charter
  const charter = readFileSync(`${process.env.HOME}/.antevoro/memory/charter.md`, 'utf8');

  // Create codex client
  const codexHome = `${process.env.HOME}/.antevoro/codex`;
  const client = createClient(codexHome);

  try {
    // Start thread
    const thread = await client.request('thread/start', {
      ephemeral: true,
      model: 'deepseek-v4.1-flash-mb',
      modelProvider: 'modelbest',
      cwd: `${process.env.HOME}/.antevoro/memory`,
      sandbox: 'read-only',
      approvalPolicy: 'never',
      developerInstructions: charter,
    });

    console.log(`[chief] thread started: ${thread.threadId}`);

    // Start turn with digest
    const turn = await client.request('turn/start', {
      threadId: thread.threadId,
      input: [{ type: 'text', text: renderDigestText(digest) }],
      outputSchema: {
        type: 'object',
        properties: {
          decisions: { type: 'array', items: { type: 'object' } },
          selfNote: { type: 'string' },
        },
        required: ['decisions', 'selfNote'],
      },
    });

    console.log(`[chief] turn completed: ${turn.turnId}`);

    // Parse decisions
    const decisionSet = turn.output as DecisionSet;

    // Execute decisions
    const executed = await executeDecisions(store, decisionSet);

    // Record wake
    const durationMs = Date.now() - startMs;
    store.insertWake({
      id: digest.wakeId,
      ts: digest.now,
      reason: digest.reason,
      urgent: digest.urgent,
      digestHash: hashDigest(digest),
      decisions: decisionSet.decisions,
      selfNote: decisionSet.selfNote,
      tokens: turn.usage?.totalTokens ?? null,
      durationMs,
      outcome: `executed ${executed.length} decisions`,
    });

    console.log(`[chief] wake ${digest.wakeId} completed in ${durationMs}ms`);
  } finally {
    client.close();
  }
}

function renderDigestText(digest: Digest): string {
  const lines: string[] = [];
  lines.push(`# Wake ${digest.wakeId}`);
  lines.push(`时间：${digest.now}`);
  lines.push(`距上次唤醒：${Math.floor(digest.sinceLastWakeMs / 1000)}s`);
  lines.push('');
  lines.push('## 唤醒原因');
  for (const t of digest.reason.triggers) {
    lines.push(`- 触发器 ${t.id}: ${t.why}`);
  }
  lines.push('');
  lines.push('## 用户');
  lines.push(`注意力：${digest.user.attention}，空闲 ${digest.user.idleMinutes} 分钟`);
  lines.push('');
  lines.push('## 收件箱');
  lines.push(`待处理 ${digest.inbox.pending} 条，已发布 ${digest.inbox.publishedUnread} 条`);
  lines.push('');
  lines.push('请输出决定集。');
  return lines.join('\n');
}

async function executeDecisions(store: Store, decisionSet: DecisionSet): Promise<string[]> {
  const executed: string[] = [];

  for (const dec of decisionSet.decisions) {
    try {
      switch (dec.kind) {
        case 'sleep':
          console.log(`[decision] sleep: ${dec.why}`);
          executed.push(dec.kind);
          break;

        case 'noop':
          console.log(`[decision] noop: ${dec.why}`);
          executed.push(dec.kind);
          break;

        case 'trigger.create':
          console.log(`[decision] trigger.create: ${dec.trigger.why}`);
          // TODO: validate and insert trigger
          executed.push(dec.kind);
          break;

        case 'goal.propose':
          console.log(`[decision] goal.propose: ${dec.statement}`);
          // TODO: create goal
          executed.push(dec.kind);
          break;

        default:
          console.log(`[decision] not yet implemented: ${dec.kind}`);
      }
    } catch (e) {
      console.error(`[decision] failed to execute ${dec.kind}:`, e);
    }
  }

  return executed;
}

function hashDigest(digest: Digest): string {
  return `${digest.now}-${digest.reason.triggers.length}`;
}
