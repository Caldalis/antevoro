import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { ensureStoreDefaults } from '../src/daemon/init.ts';
import { nextWake, cruiseOf } from '../src/cli/overview.ts';
import { DEFAULT_GUARD } from '../src/shared/types.ts';

const NOW = new Date('2026-11-25T10:00:00');
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();

// 只留每日整理（明早 03:30）这一条约好的醒，免得首次唤醒的触发器干扰
function fresh(lastWakeMinAgo: number | null): Store {
  const store = new Store(join(tmp('cruisenext'), 's.sqlite'));
  ensureStoreDefaults(store, new Guard(store), NOW);
  store.updateTrigger('sys-bootstrap', { state: 'disabled' });
  if (lastWakeMinAgo !== null) store.insertWake({ id: 'w1', ts: ago(lastWakeMinAgo), reason: ['x'], urgent: false, digestHash: '', flags: {} });
  return store;
}

test('下次会醒：巡航排在整理前面，时刻是上次醒加按状态定的间隔，原因写明', () => {
  const store = fresh(10);
  const r = nextWake(store, NOW, { everyMin: 30, state: 'gap' })!;
  assert.equal(r.at, NOW.getTime() + 20 * 60_000);
  assert.match(r.why, /Cruise: every 30m while available/);
  assert.match(nextWake(store, NOW, { everyMin: 20, state: 'away' })!.why, /every 20m while away/);
  assert.match(nextWake(store, NOW, { everyMin: 30, state: 'gap' }, 'zh')!.why, /巡航.*有空档.*30 分钟/);
  store.close();
});

test('下次会醒：巡航已经到期就是下一拍（30 秒后），不显示成过去的时刻', () => {
  const store = fresh(40);
  const r = nextWake(store, NOW, { everyMin: 30, state: 'gap' })!;
  assert.equal(r.at, NOW.getTime() + 30_000);
  assert.match(r.why, /Cruise/);
  store.close();
});

test('下次会醒：这一档关了巡航、没传巡航、从没醒过，都退回约好的触发器', () => {
  const store = fresh(10);
  assert.match(nextWake(store, NOW, { everyMin: 0, state: 'focused' })!.why, /Every 1d/);
  assert.match(nextWake(store, NOW)!.why, /Every 1d/);
  assert.match(nextWake(store, NOW, undefined, 'zh')!.why, /周期 1d/);
  const never = fresh(null);
  assert.match(nextWake(never, NOW, { everyMin: 30, state: 'gap' })!.why, /Every 1d/, '从没醒过：归冷启动管');
  store.close(); never.close();
});

test('cruiseOf：按注意状态取那一档的间隔', () => {
  const v = { ...DEFAULT_GUARD, cruiseEveryMin: { focused: 60, gap: 30, away: 20 } };
  assert.deepEqual(cruiseOf(v, 'away'), { everyMin: 20, state: 'away' });
  assert.deepEqual(cruiseOf(v, 'focused'), { everyMin: 60, state: 'focused' });
});
