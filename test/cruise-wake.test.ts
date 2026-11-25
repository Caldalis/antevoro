import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard, type GuardContext } from '../src/daemon/guard.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { ensureStoreDefaults } from '../src/daemon/init.ts';
import { renderDigest, type WakeFlags } from '../src/daemon/digest.ts';
import { cruiseMatch, idleWake, CRUISE, HEARTBEAT } from '../src/daemon/wakes.ts';
import { wakeCause } from '../src/daemon/introspection.ts';
import type { Attention, WakeRecord } from '../src/shared/types.ts';

// 本地时间：安静时段按本地钟点算
const NOW = new Date('2026-11-25T10:00:00');
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
const ctx = (attention: Attention): GuardContext => ({ now: NOW, attention, wakesThisHour: 0, urgentWakesToday: 0, candidatesToday: 0, nudgesToday: { 3: 0, 4: 0 }, dayTokensUsed: 0, monthTokensUsed: 0 });
const fresh = () => { const store = new Store(join(tmp('cruisewake'), 's.sqlite')); const guard = new Guard(store); ensureStoreDefaults(store, guard, NOW); return { store, guard }; };

test('巡航的原因写明距上次多久、用户此刻在什么状态，来路是 builtin:cruise', () => {
  const m = cruiseMatch('away', 25);
  assert.equal(m.triggerId, CRUISE.triggerId);
  assert.equal(m.triggerId, 'builtin:cruise');
  assert.equal(m.deliver, 'chief');
  assert.equal(m.salience, 1);
  assert.match(m.reason, /距上次醒 25 分钟.*不在电脑前/);
  assert.match(cruiseMatch('focused', 60).reason, /在专注/);
  assert.match(cruiseMatch('gap', 30).reason, /有空档/);
});

test('没有别的原因时的兜底：巡航到期先巡航；停着不巡航；这一档关了或没到期就退回心跳或不叫', () => {
  const { store, guard } = fresh();
  const m = idleWake(guard, ctx('gap'), ago(31), false);
  assert.equal(m?.triggerId, 'builtin:cruise');
  assert.match(m!.reason, /距上次醒 31 分钟/);
  assert.equal(idleWake(guard, ctx('gap'), ago(10), false), null, '没到期');
  assert.equal(idleWake(guard, ctx('gap'), ago(31), true), null, '停着：不巡航，心跳也没到点');
  assert.equal(idleWake(guard, ctx('gap'), ago(7 * 60), true), HEARTBEAT, '停着但太久没醒：心跳照旧（由闸门挡下并记一笔）');
  guard.set('cruiseEveryMin', { focused: 0, gap: 30, away: 20 });
  assert.equal(idleWake(guard, ctx('focused'), ago(61), false), null, '这一档关了巡航');
  assert.equal(idleWake(guard, ctx('focused'), ago(7 * 60), false), HEARTBEAT, '关了巡航也还有 6 小时心跳兜底');
  assert.equal(idleWake(guard, ctx('gap'), null, false), HEARTBEAT, '从没醒过：沿用原来的行为');
  store.close();
});

function digestOf(attention: Attention, flags: WakeFlags): string {
  const { store, guard } = fresh();
  const text = renderDigest(store, { wakeId: 'wake-1', now: NOW, reasons: [cruiseMatch(attention, 30).reason], flags, attention: { state: attention, idleMinutes: 1 }, guardCtx: guard.context(NOW, attention), guard: guard.values(), terminalAttached: false, workspace: new Workspace([tmp('cruisewake-ws')]) });
  store.close();
  return text;
}

test('摘要：巡航那次醒来先说明这是巡航，再按用户的注意状态说明做事范围', () => {
  const f = digestOf('focused', { cruise: true });
  assert.ok(f.includes('cruise=true'));
  assert.match(f, /这是巡航.*不是出了什么事/);
  assert.match(f, /他正在专注：只做不打扰/);
  assert.match(digestOf('gap', { cruise: true }), /他有空档：/);
  assert.match(digestOf('away', { cruise: true }), /他不在：放手做/);
  const plain = digestOf('away', {});
  assert.ok(!plain.includes('这是巡航'));
  assert.ok(plain.includes('cruise=false'));
});

test('唤醒分类：巡航有自己的一类，不混进兜底心跳', () => {
  const w = (flags: Record<string, boolean>) => ({ id: 'w', ts: ago(0), reason: ['x'], urgent: false, flags, endedWith: 'sleep' }) as unknown as WakeRecord;
  assert.equal(wakeCause(w({ cruise: true })), '巡航');
  assert.equal(wakeCause(w({ heartbeat: true })), '兜底心跳');
});
