import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import type { Hand } from '../src/shared/types.ts';
import { userInitiated, originOfWake } from '../src/daemon/origin.ts';

const hand = (id: string, origin: Hand['origin']): Hand => ({
  id, goalId: null, threadId: null, state: 'finished', what: 'w', why: 'y', isolation: 'scratch', network: false, worktree: null, branch: null, baseBranch: null,
  budgetTokens: null, tokensUsed: 0, startedAt: null, finishedAt: null, report: null, risk: null, changes: null, turnId: null, wakeId: null, disposed: false,
  repo: null, dir: null, verification: null, origin,
});
const done = (id: string) => `手 ${id} finished（goal-help）：缩图。改了 2 个文件`;
const open = (name: string) => new Store(join(tmp(name), 's.sqlite'));

test('用户说话的那次唤醒算用户主动，哪怕同一批里还混着巡航', () => {
  const store = open('origin-told');
  assert.equal(userInitiated(store, { triggers: ['builtin:user.told'], reasons: ['用户说了一句话：缩图'] }), true);
  assert.equal(userInitiated(store, { triggers: ['builtin:cruise', 'builtin:user.told'], reasons: ['巡航', '用户说了一句话：缩图'] }), true);
  assert.equal(userInitiated(store, { triggers: ['builtin:cruise'], reasons: ['巡航'] }), false);
  store.close();
});

test('手做完叫醒心智：带着的全是用户主动派的手才继承；混着别的、老数据、查不到的手都按项目主动算', () => {
  const store = open('origin-hand');
  store.insertHand(hand('hand-aaa-111', 'user'));
  store.insertHand(hand('hand-bbb-222', 'user'));
  store.insertHand(hand('hand-ccc-333', 'self'));
  store.insertHand(hand('hand-ddd-444', null));
  const h = 'builtin:hand';
  assert.equal(userInitiated(store, { triggers: [h], reasons: [done('hand-aaa-111')] }), true);
  assert.equal(userInitiated(store, { triggers: [h, h], reasons: [done('hand-aaa-111'), done('hand-bbb-222')] }), true);
  assert.equal(userInitiated(store, { triggers: [h, h], reasons: [done('hand-aaa-111'), done('hand-ccc-333')] }), false);
  assert.equal(userInitiated(store, { triggers: [h, 'builtin:cruise'], reasons: [done('hand-aaa-111'), '巡航'] }), false);
  assert.equal(userInitiated(store, { triggers: [h], reasons: [done('hand-ddd-444')] }), false, '老数据没有来源');
  assert.equal(userInitiated(store, { triggers: [h], reasons: [done('hand-nope-999')] }), false, '库里没有这只手');
  assert.equal(userInitiated(store, { triggers: [], reasons: [] }), false);
  store.close();
});

test('手的来源跟着派它的那次唤醒走，存取不丢；没有唤醒或老唤醒按项目主动算', () => {
  const path = join(tmp('origin-wake'), 's.sqlite');
  const store = new Store(path);
  store.insertWake({ id: 'wake-user', ts: new Date().toISOString(), reason: ['用户说了一句话'], urgent: true, digestHash: '', flags: { userInitiated: true } });
  store.insertWake({ id: 'wake-self', ts: new Date().toISOString(), reason: ['巡航'], urgent: false, digestHash: '', flags: { cruise: true } });
  assert.equal(originOfWake(store, 'wake-user'), 'user');
  assert.equal(originOfWake(store, 'wake-self'), 'self');
  assert.equal(originOfWake(store, 'wake-nope'), 'self');
  assert.equal(originOfWake(store, null), 'self');
  store.insertHand(hand('hand-eee-555', 'user'));
  store.close();
  const again = new Store(path);
  assert.equal(again.getHand('hand-eee-555')?.origin, 'user');
  again.close();
});
