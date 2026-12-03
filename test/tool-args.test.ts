import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeToolArgs } from '../src/daemon/tools/index.ts';

// 2026-12-03 的真实唤醒里，心智把 schedule_wake 写成 {"at": "...", "why": "..."}，被 schema 拒掉，
// 它却在 sleep 里说"约了 13:20"。兼容这种形状，别让一次写法错误丢掉一次约醒。

test('schedule_wake：模型把 when 里的字段放在最外层时自动包回去', () => {
  const args = { at: '2026-12-04T05:20:00.000Z', why: '会前检查' };
  assert.deepEqual(normalizeToolArgs('schedule_wake', args), { when: { at: '2026-12-04T05:20:00.000Z' }, why: '会前检查' });
  assert.equal(args.at, '2026-12-04T05:20:00.000Z', '不改原对象');
  assert.deepEqual(normalizeToolArgs('schedule_wake', { when: { at: 'x' }, why: 'y' }), { when: { at: 'x' }, why: 'y' }, '已经写对的原样');
  assert.deepEqual(normalizeToolArgs('schedule_wake', { why: 'y' }), { why: 'y' }, '没有 when 字段就原样，让 schema 报错');
  assert.deepEqual(normalizeToolArgs('schedule_wake', { every: '7d', why: 'y' }), { when: { every: '7d' }, why: 'y' });
  assert.deepEqual(normalizeToolArgs('other', { at: 'x' }), { at: 'x' }, '别的工具不动');
});
