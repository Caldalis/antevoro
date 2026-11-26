import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { ensureStoreDefaults } from '../src/daemon/init.ts';
import { Waker } from '../src/daemon/waker.ts';
import { Outage } from '../src/daemon/outage.ts';
import type { WakeBatch } from '../src/daemon/pending.ts';
import type { Reachability } from '../src/daemon/reachability.ts';
import { toldReason } from '../src/daemon/wakes.ts';

// 线程 systemError：巡航和停手不原样补跑；连着两次就停一阵；成功一次复位；暂停到几点落库，重启不丢

const MIN = 60_000;
const SYS = '线程 systemError';
const batch = (reasons: string[], triggers: string[], urgent = false): WakeBatch => ({ deliver: 'chief', triggers, reasons, urgent });
const hand = (): WakeBatch => batch(['手 hand-1 finished'], ['builtin:hand']);

function setup() {
  const dir = tmp('cruise-breaker');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  let n = 0;
  const chief = {
    awake: false, current: '',
    async wake(input: { reasons: string[]; flags: Record<string, boolean | undefined> }): Promise<string> {
      if (!this.awake) {
        this.current = `wake-${++n}`;
        store.insertWake({ id: this.current, ts: new Date().toISOString(), reason: input.reasons, urgent: !!input.flags.urgent, digestHash: '', flags: input.flags });
        this.awake = true;
      }
      return this.current;
    },
  };
  const gateway = { host: 'gw.test', port: 443, check: async () => true } as unknown as Reachability;
  const make = () => new Waker({
    store, guard, log: () => {}, chief: () => chief as never, gateway, halted: () => null, attention: () => 'gap', sleptAt: () => 0,
    context: () => ({ attention: { state: 'gap' as const, idleMinutes: 1 } }), framing: async () => [], inboxChanged: () => {}, soon: () => {},
  });
  const waker = make();
  const finish = (endedWith: 'sleep' | 'error', outcome = '') => {
    store.finishWake(chief.current, { selfNote: null, tokens: 0, durationMs: 4000, outcome, toolCallCount: 0, endedWith, sleepUntil: null });
    chief.awake = false;
    return waker.ended(chief.current, endedWith, outcome, false);
  };
  const t0 = Date.now();
  return { store, waker, make, finish, at: (ms: number) => new Date(t0 + ms) };
}

test('巡航和停手出错：不原样补跑；别的原因照补；同一批里别的原因也照补', async () => {
  for (const trigger of ['builtin:cruise', 'builtin:settled']) {
    const { store, waker, finish, at } = setup();
    await waker.process([batch(['x'], [trigger])], at(0));
    finish('error', SYS);
    assert.equal(waker.waiting, 0, `${trigger} 不补跑`);
    store.close();
  }
  const { store, waker, finish, at } = setup();
  await waker.process([hand()], at(0));
  finish('error', SYS);
  assert.equal(waker.waiting, 1, '手的原因照补');
  store.close();
  const mixed = setup();
  await mixed.waker.process([batch(['巡航', '手 hand-1 finished'], ['builtin:cruise', 'builtin:hand'])], mixed.at(0));
  mixed.finish('error', SYS);
  assert.deepEqual(mixed.waker.pending.list().map((e) => e.trigger), ['builtin:hand']);
  mixed.store.close();
});

test('连着两次线程 systemError：巡航和停手暂停 60 分钟并落库，一次成功就恢复', async () => {
  const { store, waker, finish, at } = setup();
  const paused = () => waker.outage.cruisePaused(Date.now());
  await waker.process([hand()], at(0));
  finish('error', SYS);
  assert.equal(paused(), false, '一次不停');
  assert.equal(store.getChief('cruise_pause_until'), null);
  await waker.process([], at(10_000));
  finish('error', SYS);
  assert.equal(paused(), true);
  const until = Date.parse(store.getChief('cruise_pause_until')!);
  assert.ok(Math.abs(until - (Date.now() + 60 * MIN)) < 5_000, '停 60 分钟');
  assert.ok(store.listEpisodes({ kinds: ['system'] }).some((e) => /巡航和你停手.*暂停/.test(e.text)), '留一条经历');
  await waker.process([batch([toldReason('在吗')], ['builtin:user.told'], true)], at(20_000));
  finish('sleep', 'sleep：好了');
  assert.equal(paused(), false);
  assert.equal(store.getChief('cruise_pause_until'), null, '成功一次就清掉');
  store.close();
});

test('暂停到几点重启不丢；过了点的不算', () => {
  const { store, make } = setup();
  store.setChief('cruise_pause_until', new Date(Date.now() + 30 * MIN).toISOString());
  assert.equal(make().outage.cruisePaused(Date.now()), true);
  store.setChief('cruise_pause_until', new Date(Date.now() - MIN).toISOString());
  assert.equal(make().outage.cruisePaused(Date.now()), false);
  store.close();
});

test('Outage：只有连着两次线程 systemError 才停；用户按停、断网、成功各按各的', () => {
  const o = new Outage();
  const T = 1_000_000;
  assert.equal(o.note('error', SYS, T), 0);
  assert.equal(o.cruisePaused(T), false);
  assert.equal(o.note('error', '用户紧急停止', T), 0);
  assert.equal(o.cruisePaused(T), false, '用户按停不算');
  assert.equal(o.note('error', SYS, T + 1000), 0);
  assert.equal(o.cruisePaused(T + 1000), true);
  assert.equal(o.cruisePaused(T + 1000 + 60 * MIN), false, '60 分钟后自己恢复');
  o.note('sleep', 'sleep：好', T + 2000);
  assert.equal(o.cruisePaused(T + 2000), false);
  assert.equal(o.sysErrors, 0, '成功复位计数');
  const net = new Outage();
  assert.ok(net.note('error', 'turn failed：Reconnecting... waiting for network', T) > 0, '断网照旧退避');
  assert.equal(net.sysErrors, 0);
  assert.equal(net.cruisePaused(T), false);
});
