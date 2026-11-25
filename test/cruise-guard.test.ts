import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard, type GuardContext } from '../src/daemon/guard.ts';

// 本地时间：安静时段按本地钟点算
const NOW = new Date('2026-11-25T10:00:00');
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
const ctx = (over: Partial<GuardContext> = {}): GuardContext => ({ now: NOW, attention: 'gap', wakesThisHour: 0, urgentWakesToday: 0, candidatesToday: 0, nudgesToday: { 3: 0, 4: 0 }, dayTokensUsed: 0, monthTokensUsed: 0, ...over });
const fresh = () => { const store = new Store(join(tmp('cruise'), 's.sqlite')); return { store, guard: new Guard(store) }; };

test('巡航：按注意状态各有各的间隔，没醒过的归冷启动管，改成 0 就是这一档不巡航', () => {
  const { store, guard } = fresh();
  assert.equal(guard.cruiseDue(ctx(), null), false, '从没醒过：冷启动的事');
  assert.equal(guard.cruiseDue(ctx({ attention: 'gap' }), ago(10)), false);
  assert.equal(guard.cruiseDue(ctx({ attention: 'gap' }), ago(31)), true);
  assert.equal(guard.cruiseDue(ctx({ attention: 'away' }), ago(21)), true, '你不在：每 20 分钟');
  assert.equal(guard.cruiseDue(ctx({ attention: 'focused' }), ago(31)), false, '你专注：每 60 分钟');
  assert.equal(guard.cruiseDue(ctx({ attention: 'focused' }), ago(61)), true);
  guard.set('cruiseEveryMin', { focused: 0, gap: 30, away: 20 });
  assert.equal(guard.cruiseDue(ctx({ attention: 'focused' }), ago(600)), false, '0 即关');
  assert.equal(guard.cruiseDue(ctx({ attention: 'gap' }), ago(31)), true, '别的档不受影响');
  store.close();
});

test('巡航：安静时段、预算用完、本小时已醒够时不算到期，免得叫不成的每拍挡一次', () => {
  const { store, guard } = fresh();
  const v = guard.values();
  assert.equal(guard.cruiseDue(ctx(), ago(31)), true);
  guard.set('quietHours', [{ from: '09:00', to: '11:00' }]);
  assert.equal(guard.cruiseDue(ctx(), ago(31)), false, '安静时段');
  guard.set('quietHours', []);
  assert.equal(guard.cruiseDue(ctx({ dayTokensUsed: v.dailyTokens }), ago(31)), false, '今日预算用完');
  assert.equal(guard.cruiseDue(ctx({ monthTokensUsed: v.monthlyTokens }), ago(31)), false, '本月预算用完');
  assert.equal(guard.cruiseDue(ctx({ wakesThisHour: v.maxChiefWakesPerHour }), ago(31)), false, '本小时已醒够');
  store.close();
});

test('重启不算事件：距上次醒不到 restartQuietMin 分钟才是噪声；没醒过、设成 0 都照常叫醒', () => {
  const { store, guard } = fresh();
  assert.equal(guard.restartIsNoise(NOW, ago(5)), true);
  assert.equal(guard.restartIsNoise(NOW, ago(29)), true);
  assert.equal(guard.restartIsNoise(NOW, ago(31)), false);
  assert.equal(guard.restartIsNoise(NOW, null), false, '从没醒过的第一次启动不是噪声');
  guard.set('restartQuietMin', 0);
  assert.equal(guard.restartIsNoise(NOW, ago(1)), false, '0 即每次重启都叫醒');
  store.close();
});
