import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Memory } from '../src/daemon/memory.ts';
import { evalMemory } from '../src/daemon/memory-eval.ts';

const NOW = new Date('2026-12-03T12:00:00Z');

function setup() {
  const dir = tmp('meval');
  const store = new Store(join(dir, 's.sqlite'));
  const memory = new Memory(store, join(dir, 'memory'));
  mkdirSync(join(dir, 'memory'), { recursive: true });
  return { dir, store, memory };
}

test('记忆评测：改述命中与未命中分开算、字面自检、行为、预取覆盖', () => {
  const { dir, store, memory } = setup();
  memory.remember({ layer: 'fact', text: '用户要求始终用中文交流', source: { type: 'user_said' }, confidence: 0.9, tags: ['偏好'] }, 'chief', NOW);
  memory.remember({ layer: 'fact', text: 'antevoro 用 pnpm 管理依赖', source: { type: 'observed' }, confidence: 0.8, tags: ['antevoro'] }, 'chief', NOW);
  memory.remember({ layer: 'fact', text: '当前打包版本 13.0', source: { type: 'observed' }, confidence: 0.6, tags: ['打包'], volatile: true }, 'chief', NOW);

  const finish = (id: string) => store.finishWake(id, { selfNote: null, tokens: 10, durationMs: 1000, outcome: 'ok', toolCallCount: 2, endedWith: 'sleep', sleepUntil: null });
  const call = (id: string, wakeId: string, ts: string, tool: string) => store.insertToolCall({ id, wakeId, ts, tool, args: {}, outcome: 'accepted', result: { ok: true }, whyRejected: null, durationMs: 1 });
  store.insertWake({ id: 'wake-a', ts: NOW.toISOString(), reason: ['r'], urgent: false, digestHash: '', flags: {} }); finish('wake-a');
  call('tc-a-1', 'wake-a', '2026-12-03T11:59:00Z', 'recall');
  call('tc-a-2', 'wake-a', '2026-12-03T11:59:10Z', 'dispatch_hand');
  store.insertWake({ id: 'wake-b', ts: NOW.toISOString(), reason: ['r'], urgent: false, digestHash: '', flags: {} }); finish('wake-b');
  call('tc-b-1', 'wake-b', '2026-12-03T11:58:00Z', 'dispatch_hand');
  call('tc-b-2', 'wake-b', '2026-12-03T11:58:10Z', 'recall');

  mkdirSync(join(dir, 'wakes', 'wake-a'), { recursive: true });
  writeFileSync(join(dir, 'wakes', 'wake-a', 'digest.md'), '## 与这次醒来相关（预取）\n- x\n');
  mkdirSync(join(dir, 'wakes', 'wake-b'), { recursive: true });
  writeFileSync(join(dir, 'wakes', 'wake-b', 'digest.md'), '# 唤醒\n');

  const r = evalMemory(store, memory, {
    home: dir, now: NOW, days: 30,
    cases: [
      { query: 'pnpm', expect: 'pnpm' },
      { query: '他要求用什么语言回话', expect: '中文' },
      { query: '火星上的天气', expect: '火星' },
    ],
  });
  assert.equal(r.retrieval.runnable, 2, '库里没有的知识不计入检索失败');
  assert.equal(r.retrieval.hits, 2, 'pnpm 命中；"什么语言"现在能靠二字片段兜底命中');
  assert.equal(r.retrieval.misses.length, 0, '两条可测用例都能命中');
  assert.equal(r.retrieval.literal.sampled, 3);
  assert.equal(r.retrieval.literal.hits, 3, '拿自己的前 40 字查自己，都应进前 5');
  assert.deepEqual(r.behavior, { wakes: 2, decisionWakes: 2, recallBeforeDecision: 1, recallAny: 2 });
  assert.deepEqual(r.prefetch, { digests: 2, withRelated: 1 });
  assert.equal(r.footprint.facts, 3);
  assert.equal(r.footprint.volatile, 1, '已标的按活跃记忆数报，不是只报超过 14 天的');
  assert.equal(r.footprint.volatileStale, 0);
  assert.ok(r.lines.some((l) => l.includes('改述检索')) && r.lines.some((l) => l.includes('先查过记忆')));
  store.close();
});

test('记忆评测：未命中时给出拿到的条目，方便判断是检索问题还是知识缺失', () => {
  const { dir, store, memory } = setup();
  memory.remember({ layer: 'fact', text: '周报每周五截止', source: { type: 'observed' }, confidence: 0.8, tags: ['周报'] }, 'chief', NOW);
  const r = evalMemory(store, memory, { home: dir, now: NOW, cases: [{ query: '火星天气怎么样', expect: '周报' }] });
  assert.equal(r.retrieval.runnable, 1);
  assert.equal(r.retrieval.hits, 0);
  assert.equal(r.retrieval.misses[0]!.query, '火星天气怎么样');
  assert.ok(r.lines.some((l) => l.includes('未命中')));
  store.close();
});
