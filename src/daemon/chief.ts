import { execCodex } from '../codex/exec.ts';
import { Store } from '../store/repo.ts';
import { readFileSync } from 'node:fs';
import { executeDecisions } from './executor.ts';
import type { Digest, DecisionSet } from '../shared/types.ts';

export async function wakeChief(store: Store, digest: Digest, codexHome: string, memoryDir: string): Promise<void> {
  const startMs = Date.now();

  // Load charter
  const charter = readFileSync(`${memoryDir}/charter.md`, 'utf8');

  // Compose prompt with schema
  const schemaPath = `${process.env.HOME}/.antevoro/memory/decision-set.schema.json`;
  const schema = readFileSync(schemaPath, 'utf8');
  const fullCharter = `${charter}\n\n## 附录 A：DecisionSet JSON Schema\n\n最终回复必须是严格符合下面 schema 的一个 JSON 对象。\n\n\`\`\`json\n${schema}\n\`\`\`\n`;

  const prompt = renderDigestText(digest);

  try {
    // Execute codex
    const result = await execCodex(prompt, {
      model: 'deepseek-v4.1-flash-mb',
      modelProvider: 'modelbest',
      cwd: memoryDir,
      sandbox: 'read-only',
      approvalPolicy: 'never',
      developerInstructions: fullCharter,
      codexHome,
    });

    console.log(`[chief] codex completed, errors: ${result.errors.length}`);

    // Parse decision set
    let decisionSet: DecisionSet;
    try {
      const cleaned = result.output.trim().replace(/^```(?:json)?/, '').replace(/```$/, '');
      decisionSet = JSON.parse(cleaned);
    } catch (e) {
      throw new Error(`Failed to parse decision set: ${e}\nOutput: ${result.output.slice(0, 500)}`);
    }

    // Execute decisions
    const execResult = await executeDecisions(store, decisionSet, memoryDir);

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
      tokens: result.usage?.totalTokens ?? null,
      durationMs,
      outcome: `executed ${execResult.executed.length}, rejected ${execResult.rejected.length}`,
    });

    console.log(`[chief] wake ${digest.wakeId} completed: ${execResult.executed.length} executed, ${execResult.rejected.length} rejected`);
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

function hashDigest(digest: Digest): string {
  return `${digest.now}-${digest.reason.triggers.length}`;
}
