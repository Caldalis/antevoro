import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { dropRestartNoise, matchBuiltinWakes } from '../src/daemon/wakes.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { resume, writeHalt, type HaltState } from '../src/daemon/halt.ts';
import { ensureInitialized } from '../src/daemon/init.ts';
import { Daemon } from '../src/daemon/tick.ts';
import { loadConfig } from '../src/shared/config.ts';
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

test('解除紧急停止不是重启噪音：刚醒过几分钟也照样叫醒，停着期间说的话才有人看', () => {
  const { store, guard } = fresh();
  const bus = new SignalBus();
  const state: HaltState = { at: ago(4), why: '我要演示', by: 'user' };
  writeHalt(store, state);
  resume({ store, bus, log: () => {}, chief: null, hands: null, current: state });
  const kept = dropRestartNoise([sig('system.started'), ...bus.drain()], guard, NOW, ago(5));
  const woke = matchBuiltinWakes(kept);
  assert.equal(woke.length, 1, '真的重启照旧滤掉，解除停止留下');
  assert.match(woke[0]!.reason, /用户解除了紧急停止/);
  store.close();
});

test('解除紧急停止：马上转一拍，不等 30 秒的节拍', async () => {
  const home = tmp('resume-tick');
  ensureInitialized(home);
  const ws = join(home, 'ws'); mkdirSync(ws, { recursive: true });
  const daemon = new Daemon({ config: loadConfig(home), workspaceRoots: [ws], log: () => {} });
  const d = daemon as unknown as { halt: HaltState | null; scheduleTick(ms: number): void; handleRequest(r: unknown): Promise<{ ok: boolean }> };
  const asked: number[] = [];
  d.scheduleTick = (ms) => { asked.push(ms); };
  d.halt = { at: new Date().toISOString(), why: '测试', by: 'user' };
  try {
    assert.equal((await d.handleRequest({ kind: 'resume', id: 'r1' })).ok, true);
    assert.equal(d.halt, null);
    assert.ok(asked.length === 1 && asked[0]! <= 1000, `该马上转一拍，实际 ${JSON.stringify(asked)}`);
  } finally { daemon.stop(); }
});
