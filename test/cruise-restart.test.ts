import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { dropRestartNoise, matchBuiltinWakes } from '../src/daemon/wakes.ts';
import type { Signal } from '../src/shared/types.ts';

const NOW = new Date('2026-11-25T10:00:00');
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();
const sig = (type: string, source = 'system'): Signal => ({ id: `s-${type}`, ts: NOW.toISOString(), source, type, summary: type, salience: 2 }) as Signal;
const fresh = () => { const store = new Store(join(tmp('restart'), 's.sqlite')); return { store, guard: new Guard(store) }; };

test('重启不叫醒：刚醒过就重启，system.started 不再变成唤醒原因，别的信号照旧', () => {
  const { store, guard } = fresh();
  const signals = [sig('system.started'), sig('user.told', 'user')];
  const kept = dropRestartNoise(signals, guard, NOW, ago(5));
  assert.deepEqual(kept.map((s) => s.type), ['user.told']);
  assert.deepEqual(matchBuiltinWakes(kept).map((m) => m.triggerId), ['builtin:user.told'], '你说的话照样叫醒');
  assert.equal(signals.length, 2, '不改原数组：信号照常进库');
  store.close();
});

test('重启照常叫醒的情形：隔得久、从没醒过的第一次启动、静默期设成 0', () => {
  const { store, guard } = fresh();
  const started = [sig('system.started')];
  assert.equal(dropRestartNoise(started, guard, NOW, ago(40)).length, 1, '隔了 40 分钟的重启算事件');
  assert.equal(dropRestartNoise(started, guard, NOW, null).length, 1, '第一次启动');
  guard.set('restartQuietMin', 0);
  assert.equal(dropRestartNoise(started, guard, NOW, ago(1)).length, 1, '设成 0：每次重启都叫醒');
  store.close();
});
