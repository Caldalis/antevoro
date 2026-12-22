import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Memory } from '../src/daemon/memory.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { Chief } from '../src/daemon/chief.ts';
import { Waker } from '../src/daemon/waker.ts';
import { PendingWakes, type WakeBatch } from '../src/daemon/pending.ts';
import { halt, type HaltState } from '../src/daemon/halt.ts';
import { ensureStoreDefaults, CONSOLIDATION_TRIGGER_ID } from '../src/daemon/init.ts';
import { toldReason } from '../src/daemon/wakes.ts';
import type { Reachability } from '../src/daemon/reachability.ts';
import type { TurnStartResponse } from '../src/codex/types.ts';

const batch = (reasons: string[], triggers: string[], urgent = false): WakeBatch => ({ deliver: 'chief', triggers, reasons, urgent });
const told = (text: string) => batch([toldReason(text)], ['builtin:user.told'], true);

interface Deferred<T> { promise: Promise<T>; resolve: (v: T) => void; reject: (e: Error) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function setupRig(guardOverrides: Record<string, unknown> = {}) {
  const dir = tmp('halt-guard-toctou');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store, guardOverrides);
  ensureStoreDefaults(store, guard, new Date());
  const memoryDir = join(dir, 'memory'); mkdirSync(memoryDir);
  writeFileSync(join(memoryDir, 'charter.md'), '# charter');
  const ws = join(dir, 'ws'); mkdirSync(ws);

  const env = {
    halt: null as HaltState | null,
    gatewayCheck: async () => true,
    framing: async () => [] as string[],
    threadStartHook: null as (() => Promise<{ thread: { id: string } }>) | null,
    turnStartHook: null as ((p: { threadId: string; seq: number }) => Promise<TurnStartResponse>) | null,
    sleptAt: 0,
  };
  let thrSeq = 0;
  let turnSeq = 0;
  let framingCalls = 0;
  let turnStartCalls = 0;
  const interrupts: Array<{ threadId: string; turnId: string }> = [];

  const appServer = {
    threadStart: async () => env.threadStartHook ? env.threadStartHook() : ({ thread: { id: `thr-${++thrSeq}` } }),
    threadResume: async (p: { threadId: string }) => ({ thread: { id: p.threadId } }),
    turnStart: async (p: { threadId: string }): Promise<TurnStartResponse> => {
      turnStartCalls++;
      const seq = ++turnSeq;
      if (env.turnStartHook) return env.turnStartHook({ threadId: p.threadId, seq });
      return { turn: { id: `turn-${seq}`, status: 'inProgress' } };
    },
    turnInterrupt: async (threadId: string, turnId: string) => {
      interrupts.push({ threadId, turnId });
      return {};
    },
  };

  const chief = new Chief({
    store, memory: new Memory(store, memoryDir), guard, appServer: appServer as never,
    config: { home: dir, models: { chief: { model: 'm', provider: 'p' } }, chief: { rotate: 'daily' } } as never,
    charterPath: join(memoryDir, 'charter.md'), memoryDir, workspace: new Workspace([ws]), wakesDir: join(dir, 'wakes'),
    hands: {} as never, inbox: {} as never, wakes: {} as never,
    halted: () => env.halt !== null,
    log: () => {},
  });

  const gateway = { host: 'gw.test', port: 443, check: () => env.gatewayCheck() } as unknown as Reachability;
  const waker = new Waker({
    store, guard, log: () => {}, chief: () => chief, gateway, halted: () => env.halt, attention: () => 'gap',
    sleptAt: () => env.sleptAt,
    context: () => ({ attention: { state: 'gap' as const, idleMinutes: 1 } }),
    framing: async () => { framingCalls++; return env.framing(); },
    inboxChanged: () => {}, soon: () => {},
  });

  chief.on('finished', (e: { wakeId: string; endedWith: 'sleep' | 'no_sleep' | 'error' }) => {
    const w = store.getWake(e.wakeId);
    waker.ended(e.wakeId, e.endedWith, w?.outcome ?? '', (w?.toolCallCount ?? 0) > 0 || (w?.tokens ?? 0) > 0);
  });

  const addTrigger = (id: string) => {
    store.insertTrigger({
      id, by: 'user', goalId: null, when: { every: '1h', anchor: null }, deliver: 'chief', why: '测试触发器',
      state: 'active', expiresAt: null, maxFires: null, fires: 0, cooldownMs: 0, coalesceMs: 0, lastFiredAt: null,
      failures: 0, tokensPerFire: null, createdAt: new Date().toISOString(),
    });
  };

  return {
    dir, store, guard, chief, waker, env, interrupts, addTrigger,
    counts: () => ({ framingCalls, turnStartCalls }),
  };
}

test('HALT TOCTOU 1：gatewayHold 等待期间触发 HALT，彻底拦截、不调 framing/wake、不标 fired、队列条目无损归还', async () => {
  const { store, chief, waker, env, addTrigger, counts } = setupRig();
  await chief.ensureThread();
  addTrigger('trg-gw');
  const t0 = Date.now();
  // 刚睡醒 10 秒：触发非紧急批次进入 gatewayHold
  env.sleptAt = t0 - 10_000;

  // 先在队里放一条待补跑原因，验证 pending.take() 取出的条目遇到 HALT 后无损归还 queue
  waker.pending.defer(batch(['之前排队的提醒'], ['trg-queued']), '之前推迟', t0 - 1000, new Date(t0 - 60_000));

  const gw = deferred<boolean>();
  env.gatewayCheck = () => gw.promise;

  const pTell = waker.tells.wait('触发器到期');
  const proc = waker.process([batch(['触发器到期'], ['trg-gw'])], new Date(t0));
  await new Promise((r) => setTimeout(r, 10));

  // 就在 gatewayHold 挂起期间按下 HALT
  env.halt = { at: new Date(t0).toISOString(), why: '紧急停止测试', by: 'user' };
  gw.resolve(true);
  await proc;

  assert.equal(counts().framingCalls, 0, 'HALT 后不得继续执行 framing');
  assert.equal(counts().turnStartCalls, 0, 'HALT 后不得调用 turnStart');
  assert.equal(chief.awake, false);
  assert.equal(store.listTriggers().find((t) => t.id === 'trg-gw')!.fires, 0, 'HALT 挡下时触发器不得标为已触发');
  assert.equal(waker.pending.inFlight().length, 0, '不得残留 flying 条目');
  assert.deepEqual(waker.pending.list().map((e) => [e.trigger, e.tries]), [['trg-queued', 0]], '原排队条目必须无损归还且不增加 tries');
  assert.deepEqual(await pTell, { state: 'halted', why: '紧急停止测试' });
  store.close();
});

test('HALT TOCTOU 2：framing 等待期间触发 HALT，调用 chief.wake 前复查拦截、不标 fired、队列无损归还', async () => {
  const { store, chief, waker, env, addTrigger, counts } = setupRig();
  await chief.ensureThread();
  addTrigger('trg-fr');
  const t0 = Date.now();

  waker.pending.defer(batch(['排队原因'], ['trg-old']), '限流', t0 - 1000, new Date(t0 - 60_000));
  const fr = deferred<string[]>();
  env.framing = () => fr.promise;

  const pTell = waker.tells.wait(toldReason('看看进度'));
  const proc = waker.process([batch(['看看进度', toldReason('看看进度')], ['trg-fr', 'builtin:user.told'], true)], new Date(t0));
  await new Promise((r) => setTimeout(r, 10));

  env.halt = { at: new Date(t0).toISOString(), why: '我在演示', by: 'user' };
  fr.resolve(['现场信息']);
  await proc;

  assert.equal(counts().turnStartCalls, 0, 'framing 期间 HALT 后不得调用 chief.wake/turnStart');
  assert.equal(chief.awake, false);
  assert.equal(store.listTriggers().find((t) => t.id === 'trg-fr')!.fires, 0, '触发器不得标为已触发');
  assert.equal(waker.pending.inFlight().length, 0);
  assert.deepEqual(waker.pending.list().map((e) => [e.trigger, e.tries]), [['trg-old', 0]], '排队条目原样归还');
  assert.deepEqual(await pTell, { state: 'halted', why: '我在演示' });
  store.close();
});

test('HALT TOCTOU 3：Chief.wake 内部 await ensureThread 期间触发 HALT，不建唤醒、不计 outage、withRetries 合并的旧重试无损归还', async () => {
  const { store, chief, waker, env, addTrigger, counts } = setupRig();
  addTrigger('trg-thr');
  const t0 = Date.now();

  // 队里先有一条之前出错等待补跑的原因
  waker.pending.fly(batch(['旧错误待补'], ['trg-retry']), new Date(t0 - 120_000));
  waker.pending.settle({ ok: false, why: '上次出错', worked: false, retryAt: t0 + 600_000 }, new Date(t0 - 60_000));
  assert.equal(waker.pending.list().length, 1);

  const thrStart = deferred<{ thread: { id: string } }>();
  env.threadStartHook = () => thrStart.promise;

  const pTell = waker.tells.wait(toldReason('马上查下'));
  const proc = waker.process([batch([toldReason('马上查下')], ['trg-thr'], true)], new Date(t0));
  await new Promise((r) => setTimeout(r, 10));

  // ensureThread 尚未返回，用户触发 HALT
  env.halt = { at: new Date(t0).toISOString(), why: '先停一下', by: 'user' };
  thrStart.resolve({ thread: { id: 'thr-late' } });
  await proc;

  assert.equal(counts().turnStartCalls, 0, 'ensureThread 期间 HALT 后绝不发起 turnStart');
  assert.equal(chief.awake, false);
  assert.equal(store.listWakes(10).length, 0, '不得插入 wake 记录');
  assert.equal(waker.outage.errors, 0, 'HALT 拦截不得记为断线错误');
  assert.equal(store.listTriggers().find((t) => t.id === 'trg-thr')!.fires, 0);
  assert.equal(waker.pending.inFlight().length, 0);
  assert.deepEqual(waker.pending.list().map((e) => [e.reason, e.tries]), [['旧错误待补', 1]], 'withRetries 带入的旧重试条目必须无损归还，且新消息不重复塞进 queue');
  assert.deepEqual(await pTell, { state: 'halted', why: '先停一下' });
  store.close();
});

test('HALT TOCTOU 4：醒着注入 turnStart 期间触发 HALT（旧 turn 尚未返回 completed），主动 turnInterrupt 遗弃注入 turn 且回报 halted', async () => {
  const { store, chief, waker, env, interrupts } = setupRig();
  await chief.ensureThread();
  const t0 = Date.now();

  // 先起一个正常唤醒 wake-1 (turn-1)
  await waker.process([batch(['后台任务'], ['builtin:hand'])], new Date(t0));
  assert.equal(chief.awake, true);

  // 醒着注入新消息，挂起 turnStart
  const injectTurn = deferred<TurnStartResponse>();
  env.turnStartHook = () => injectTurn.promise;
  const pNew = waker.tells.wait(toldReason('顺便改一下'));
  const proc = waker.process([told('顺便改一下')], new Date(t0 + 1000));
  await new Promise((r) => setTimeout(r, 15));

  // 触发 HALT 并打断 wake-1（模拟对端尚未发 turn/completed，因此 this.active 仍非空，但 interrupting 已置位）
  env.halt = { at: new Date(t0 + 1500).toISOString(), why: '全部停下', by: 'user' };
  await chief.interrupt('用户紧急停止');
  assert.equal(chief.awake, true, '旧 turn 尚未发回 turn/completed，active 暂未清空');

  // 此时注入的 turnStart 返回了一个新 turn
  injectTurn.resolve({ turn: { id: 'turn-injected-after-halt', status: 'inProgress' } });
  await proc;

  assert.ok(interrupts.some((x) => x.turnId === 'turn-injected-after-halt'), 'HALT 后返回的注入 turn 必须立刻 turnInterrupt');
  assert.deepEqual(await pNew, { state: 'halted', why: '全部停下' });

  // 旧 turn-1 收到 interrupted 正常收尾
  chief.onNotification('turn/completed', { threadId: chief.threadId!, turn: { id: 'turn-1', status: 'interrupted' } });
  assert.equal(chief.awake, false);
  store.close();
});

test('HALT TOCTOU 5：新唤醒 turnStart 期间 halted() 已置位但尚未调 interrupt，turnStart 返回后立刻遗弃并收尾', async () => {
  const { store, chief, waker, env, interrupts } = setupRig();
  await chief.ensureThread();
  const t0 = Date.now();

  const startTurn = deferred<TurnStartResponse>();
  env.turnStartHook = () => startTurn.promise;
  const proc = waker.process([told('启动一下')], new Date(t0));
  await new Promise((r) => setTimeout(r, 15));

  // 模拟 applyHalt 刚同步设置 halt 标志、尚未调用 chief.interrupt 时，turnStart 恰好先返回
  env.halt = { at: new Date(t0 + 100).toISOString(), why: '急停', by: 'user' };
  startTurn.resolve({ turn: { id: 'turn-new-after-halt', status: 'inProgress' } });
  await proc;

  assert.ok(interrupts.some((x) => x.turnId === 'turn-new-after-halt'), '必须立刻 turnInterrupt 遗弃该 turn');
  assert.equal(chief.awake, false, '必须立刻收尾，不得保持 awake');
  assert.equal(waker.outage.errors, 0, '用户紧急停止不计入断线退避');
  store.close();
});

test('Guard TOCTOU 1：chief.awake=true 跳过守卫后在 framing 期间结束，不得绕过安静时段、预算、每小时上限与退避守卫', async () => {
  const { store, chief, waker, env, counts } = setupRig({ maxChiefWakesPerHour: 1, maxUrgentWakesPerDay: 1 });
  await chief.ensureThread();
  const now = new Date();
  const hhmm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

  // 1) 安静时段绕过验证：先启动 wake-1，然后开启安静时段；新消息在 chief.awake=true 时进入 framing，期间 wake-1 结束
  await waker.process([batch(['后台任务'], ['builtin:hand'])], now);
  assert.equal(chief.awake, true);
  store.setGuard('quietHours', JSON.stringify([{ from: hhmm(new Date(now.getTime() - 3_600_000)), to: hhmm(new Date(now.getTime() + 3_600_000)) }]));

  const fr1 = deferred<string[]>();
  env.framing = () => fr1.promise;
  const pQuiet = waker.tells.wait(toldReason('安静时段里的话'));
  const proc1 = waker.process([told('安静时段里的话')], now);
  await new Promise((r) => setTimeout(r, 15));
  // framing 期间旧唤醒结束
  chief.onNotification('turn/completed', { threadId: chief.threadId!, turn: { id: 'turn-1', status: 'completed' } });
  assert.equal(chief.awake, false);
  fr1.resolve([]);
  await proc1;

  assert.equal(counts().turnStartCalls, 1, '旧唤醒结束后绝不得绕过安静时段发起新唤醒');
  assert.equal(chief.awake, false);
  assert.deepEqual(await pQuiet, { state: 'dropped', why: '安静时段' });

  // 2) Token 预算绕过验证：关掉安静时段，唤醒 wake-2，期间消耗完今日 token 预算并结束 wake-2
  store.setGuard('quietHours', '[]');
  store.setGuard('maxChiefWakesPerHour', '99');
  env.framing = async () => [];
  await waker.process([batch(['任务二'], ['builtin:hand'])], new Date(now.getTime() + 1000));
  assert.equal(chief.awake, true);

  const fr2 = deferred<string[]>();
  env.framing = () => fr2.promise;
  const pBudget = waker.tells.wait(toldReason('超预算的话'));
  const proc2 = waker.process([told('超预算的话')], new Date(now.getTime() + 2000));
  await new Promise((r) => setTimeout(r, 15));
  // 模拟 wake-2 用光今日预算后结束
  store.setGuard('dailyTokens', '100');
  store.insertLedgerEntry(new Date(now.getTime() + 1500).toISOString(), 'tokens', null, 150, 'chief:turn-2');
  chief.onNotification('turn/completed', { threadId: chief.threadId!, turn: { id: 'turn-2', status: 'completed' } });
  assert.equal(chief.awake, false);
  fr2.resolve([]);
  await proc2;

  assert.equal(counts().turnStartCalls, 2, '不得绕过今日 token 预算守卫发起新唤醒');
  const rBudget = await pBudget;
  assert.equal(rBudget.state, 'dropped');
  assert.match(rBudget.state === 'dropped' ? rBudget.why : '', /今日 token 预算用完/);

  // 3) 每小时上限绕过验证：恢复预算，设置每小时上限 1（此时本小时已有 2 次 wake），唤醒 wake-3（用 urgent 插队），
  //    再发非紧急批次在 framing 期间等 wake-3 结束 -> 必须被 defer 而不能直接起新唤醒
  store.setGuard('dailyTokens', '10000000');
  store.setGuard('maxChiefWakesPerHour', '1');
  env.framing = async () => [];
  await waker.process([told('紧急消息用掉插队')], new Date(now.getTime() + 3000));
  assert.equal(chief.awake, true);

  const fr3 = deferred<string[]>();
  env.framing = () => fr3.promise;
  const proc3 = waker.process([batch(['普通事件'], ['trg-normal'])], new Date(now.getTime() + 4000));
  await new Promise((r) => setTimeout(r, 15));
  chief.onNotification('turn/completed', { threadId: chief.threadId!, turn: { id: 'turn-3', status: 'completed' } });
  assert.equal(chief.awake, false);
  fr3.resolve([]);
  await proc3;

  assert.equal(counts().turnStartCalls, 3, '不得绕过每小时上限守卫发起新唤醒');
  assert.equal(waker.waiting, 1, '被限流守卫挡下后应进入等待队列');
  store.close();
});

test('Guard TOCTOU 2：chief.awake=true 期间旧唤醒在 framing 期间出错触发 outage 退避，复查必须挡下非紧急批次；整理在 framing 期间遇醒着必须 defer', async () => {
  const { store, chief, waker, env, counts } = setupRig();
  await chief.ensureThread();
  const t0 = Date.now();

  // 1) wake-1 醒着时，普通批次进入 framing；期间 wake-1 失败触发 10 分钟退避
  await waker.process([batch(['先醒着'], ['builtin:hand'])], new Date(t0));
  const fr1 = deferred<string[]>();
  env.framing = () => fr1.promise;
  const proc1 = waker.process([batch(['新的普通事件'], ['trg-later'])], new Date(t0 + 1000));
  await new Promise((r) => setTimeout(r, 15));
  chief.onNotification('turn/completed', { threadId: chief.threadId!, turn: { id: 'turn-1', status: 'failed', error: { message: 'upstream 500' } } });
  assert.equal(chief.awake, false);
  assert.equal(waker.outage.errors, 1);
  fr1.resolve([]);
  await proc1;

  assert.equal(counts().turnStartCalls, 1, '不得绕过 outage 退避发起新唤醒');
  assert.ok(waker.pending.list().some((e) => e.reason === '新的普通事件'), '应按退避入队');

  // 清掉退避和队列，验证场景 2：整理在 framing 期间另一个唤醒变醒 -> 整理不得并入醒着的 turn
  waker.release('woke');
  waker.pending.take(new Date(t0 + 3600_000));
  waker.pending.settle({ ok: true }, new Date(t0 + 3600_000));

  const frCons = deferred<string[]>();
  let firstCall = true;
  env.framing = () => {
    if (firstCall) { firstCall = false; return frCons.promise; }
    return Promise.resolve([]);
  };
  const procCons = waker.process([batch(['每日整理'], [CONSOLIDATION_TRIGGER_ID])], new Date(t0 + 5000));
  await new Promise((r) => setTimeout(r, 15));
  // 期间另一个唤醒把 chief 叫醒
  await waker.process([told('用户先说话')], new Date(t0 + 5500));
  assert.equal(chief.awake, true);
  assert.equal(counts().turnStartCalls, 2);

  frCons.resolve([]);
  await procCons;
  assert.equal(counts().turnStartCalls, 2, '整理绝不能并入已经醒着的 turn');
  assert.ok(waker.pending.list().some((e) => e.trigger === CONSOLIDATION_TRIGGER_ID), '整理必须推迟排队');
  store.close();
});

test('Guard TOCTOU 3：Chief.wake(injectOnly: true) 遇到目标唤醒已结束时，绝不静默开启新唤醒绕过守卫', async () => {
  const { store, guard, chief, counts } = setupRig();
  await chief.ensureThread();
  assert.equal(chief.awake, false);
  await assert.rejects(
    () => chief.wake({
      reasons: ['理应只递入'], flags: {}, attention: { state: 'gap', idleMinutes: 1 },
      guardCtx: guard.context(new Date(), 'gap'), terminalAttached: false, injectOnly: true,
    }),
    /目标唤醒已结束/,
  );
  assert.equal(chief.awake, false);
  assert.equal(counts().turnStartCalls, 0);
  store.close();
});

test('PendingWakes.restore 原样归还 flying 条目到 queue 且不增 tries，halt() 支持同步预置 state', async () => {
  const dir = tmp('restore-and-halt');
  const store = new Store(join(dir, 's.sqlite'));
  const q = new PendingWakes(store);
  const t0 = new Date('2026-12-22T02:00:00Z');

  q.fly(batch(['待重试原因'], ['trg-1']), t0);
  q.settle({ ok: false, why: '上次失败', worked: false, retryAt: t0.getTime() + 60_000 }, t0);
  const taken = q.take(new Date(t0.getTime() + 120_000));
  assert.ok(taken && taken.entries?.length === 1);
  assert.equal(q.size, 0);
  assert.equal(q.inFlight().length, 1);

  q.restore(taken.entries!);
  assert.equal(q.inFlight().length, 0);
  assert.equal(q.size, 1);
  assert.equal(q.list()[0]!.tries, 1, 'restore 不得增加 tries');
  assert.equal(q.list()[0]!.why, '上次失败', 'restore 保留原有 why');

  // halt() 复用调用方同步预置的 state
  const preset: HaltState = { at: t0.toISOString(), why: '立刻停', by: 'user' };
  const r = await halt({ store, bus: new SignalBus(), log: () => {}, chief: null, hands: null, current: null, state: preset }, '立刻停');
  assert.deepEqual(r.state, preset);
  store.close();
});
