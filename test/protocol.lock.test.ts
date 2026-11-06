import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';

// 协议锁：v3.3 依赖 codex-cli 的这些字段。codex 升级或字段变了，这里先红。
// 0.162.1 → 0.166.0：2026-11-05 16:37 homebrew 升了全局包，app-server 崩溃重拉后两次唤醒正常，18 个字段 11-06 重验全在
const LOCKED_VERSION = '0.166.0';

function codexAvailable(): string | null {
  try { return execFileSync('codex', ['--version'], { encoding: 'utf8' }).trim(); } catch { return null; }
}

test('协议锁：codex 版本与 v3.3 依赖的字段', (t) => {
  const v = codexAvailable();
  if (!v) { t.skip('没有 codex'); return; }
  assert.ok(v.includes(LOCKED_VERSION), `codex 版本 ${v}，锁定的是 ${LOCKED_VERSION}；升级前先重验 experiments/mcp-probe`);
  const out = tmp('protocol');
  try {
    execFileSync('codex', ['app-server', 'generate-ts', '--experimental', '--out', out], { stdio: 'ignore' });
    const read = (f: string) => readFileSync(join(out, f), 'utf8');
    assert.match(read('v2/ThreadStartParams.ts'), /dynamicTools\?: Array<DynamicToolSpec>/);
    assert.match(read('v2/ThreadStartParams.ts'), /permissions\?: string \| null/);
    assert.match(read('v2/ThreadStartParams.ts'), /config\?: \{/);
    assert.match(read('v2/ThreadResumeParams.ts'), /excludeTurns\?: boolean/);
    assert.match(read('v2/TurnStartParams.ts'), /cwd\?: string \| null/);
    assert.match(read('ServerRequest.ts'), /"method": "item\/tool\/call"/);
    assert.match(read('ServerRequest.ts'), /"method": "item\/tool\/requestUserInput"/);
    assert.match(read('v2/DynamicToolCallResponse.ts'), /contentItems: Array<DynamicToolCallOutputContentItem>, success: boolean/);
    assert.match(read('v2/DynamicToolCallOutputContentItem.ts'), /"type": "inputText", text: string/);
    assert.match(read('v2/ToolRequestUserInputResponse.ts'), /answers: \{/);
    assert.match(read('ClientRequest.ts'), /"method": "thread\/resume"/);
    assert.match(read('ClientRequest.ts'), /"method": "thread\/fork"/);
    assert.match(read('v2/ThreadForkParams.ts'), /beforeTurnId\?: string \| null/);
    assert.match(read('v2/ThreadForkParams.ts'), /excludeTurns\?: boolean/);
    assert.match(read('ClientRequest.ts'), /"method": "turn\/interrupt"/);
    assert.match(read('ServerNotification.ts'), /"method": "thread\/tokenUsage\/updated"/);
    assert.match(read('ServerNotification.ts'), /"method": "turn\/completed"/);
    assert.match(read('InitializeCapabilities.ts'), /experimentalApi: boolean/);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
