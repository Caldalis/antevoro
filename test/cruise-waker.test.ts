import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { ensureStoreDefaults } from '../src/daemon/init.ts';
import { Waker } from '../src/daemon/waker.ts';
import type { WakeBatch } from '../src/daemon/pending.ts';
import type { HaltState } from '../src/daemon/halt.ts';
import type { Reachability } from '../src/daemon/reachability.ts';
import { cruiseMatch } from '../src/daemon/wakes.ts';

// 心智是假的：wake() 只记下被叫醒时带的原因与标志
function setup() {
  const store = new Store(join(tmp('cruisewaker'), 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const woken: Array<{ reasons: string[]; flags: Record<string, boolean | undefined> }> = [];
  const framed: boolean[] = [];
  const env = { halt: null as HaltState | null };
  let n = 0;
  const chief = {
    awake: false, current: '',
    async wake(input: { reasons: string[]; flags: Record<string, boolean | undefined> }): Promise<string> {
      woken.push({ reasons: input.reasons, flags: input.flags });
      if (!this.awake) {
        this.current = `wake-${++n}`;
        store.insertWake({ id: this.current, ts: new Date().toISOString(), reason: input.reasons, urgent: !!input.flags.urgent, digestHash: '', flags: input.flags });
        this.awake = true;
      }
      return this.current;
    },
  };
  const gateway = { host: 'gw.test', port: 443, check: async () => true } as unknown as Reachability;
  const waker = new Waker({
    store, guard, log: () => {}, chief: () => chief as never, gateway, halted: () => env.halt, attention: () => 'gap', sleptAt: () => 0,
    context: () => ({ attention: { state: 'gap' as const, idleMinutes: 1 } }), framing: async (_t, _n, heartbeat) => { framed.push(heartbeat); return []; }, inboxChanged: () => {}, soon: () => {},
  });
  return { waker, woken, framed, env };
}

const cruiseBatch = (): WakeBatch => { const m = cruiseMatch('away', 25); return { deliver: 'chief', triggers: [m.triggerId], reasons: [m.reason], urgent: false }; };

test('巡航的唤醒：带 cruise 标志而不是 heartbeat，醒来前像心跳一样先取好窗口与活动', async () => {
  const { waker, woken, framed } = setup();
  await waker.process([cruiseBatch()], new Date());
  assert.equal(woken.length, 1);
  assert.equal(woken[0]!.flags.cruise, true);
  assert.equal(woken[0]!.flags.heartbeat, false);
  assert.match(woken[0]!.reasons[0]!, /巡航：距上次醒 25 分钟.*不在电脑前/);
  assert.deepEqual(framed, [true], '现场先取好');
});

test('紧急停止中：巡航到点也挡下，不叫醒心智', async () => {
  const { waker, woken, framed, env } = setup();
  env.halt = { at: new Date().toISOString(), why: '测试' } as HaltState;
  await waker.process([cruiseBatch()], new Date());
  assert.equal(woken.length, 0);
  assert.equal(framed.length, 0);
});
