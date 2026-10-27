import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TokenMeter } from '../src/daemon/tokens.ts';

test('TokenMeter：按累计增量记账，重复通知不多算，第一笔也算', () => {
  const m = new TokenMeter();
  const n = (total: number, last: number, threadId = 't') => ({ threadId, turnId: 'u', tokenUsage: { total: { totalTokens: total }, last: { totalTokens: last } } });
  assert.equal(m.delta(n(6488, 6488)), 6488);
  assert.equal(m.delta(n(13043, 6555)), 6555);
  assert.equal(m.delta(n(13043, 6555)), 0, 'turn 结束时重复的那条');
  assert.equal(m.delta(n(19725, 6682)), 6682);
  assert.equal(m.delta(n(100, 40, 'other')), 40, '另一条线程中途接上：只记 last');
  assert.equal(m.delta({ threadId: 'x', turnId: 'u', tokenUsage: { last: { totalTokens: 7 } } }), 7, '没有 total 就记 last');
});
