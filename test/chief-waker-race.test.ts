import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Memory } from '../src/daemon/memory.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { Chief } from '../src/daemon/chief.ts';
import { Waker } from '../src/daemon/waker.ts';
import { ensureStoreDefaults } from '../src/daemon/init.ts';
import { toldReason } from '../src/daemon/wakes.ts';
import { AppServer } from '../src/codex/appserver.ts';
import type { WakeBatch } from '../src/daemon/pending.ts';
import type { TurnStartResponse } from '../src/codex/types.ts';

const batch = (reasons: string[], triggers: string[], urgent = false): WakeBatch => ({ deliver: 'chief', triggers, reasons, urgent });
const told = (text: string) => batch([toldReason(text)], ['builtin:user.told'], true);

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (v: T) => void;
  reject: (e: Error) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function setupChiefAndWaker() {
  const dir = tmp('chief-waker-race');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const memoryDir = join(dir, 'memory'); mkdirSync(memoryDir);
  writeFileSync(join(memoryDir, 'charter.md'), '# charter');
  const ws = join(dir, 'ws'); mkdirSync(ws);

  let thrSeq = 0;
  let turnSeq = 0;
  const interrupts: Array<{ threadId: string; turnId: string }> = [];
  let turnStartHook: ((p: { threadId: string; seq: number }) => Promise<TurnStartResponse>) | null = null;
  let interruptThrows = false;

  const appServer = {
    threadStart: async () => ({ thread: { id: `thr-${++thrSeq}` } }),
    threadResume: async (p: { threadId: string }) => ({ thread: { id: p.threadId } }),
    turnStart: async (p: { threadId: string }): Promise<TurnStartResponse> => {
      const seq = ++turnSeq;
      if (turnStartHook) return turnStartHook({ threadId: p.threadId, seq });
      return { turn: { id: `turn-${seq}`, status: 'inProgress' } };
    },
    turnInterrupt: async (threadId: string, turnId: string) => {
      interrupts.push({ threadId, turnId });
      if (interruptThrows) throw new Error('interrupt failed');
      return {};
    },
  };

  const chief = new Chief({
    store, memory: new Memory(store, memoryDir), guard, appServer: appServer as never,
    config: { home: dir, models: { chief: { model: 'm', provider: 'p' } }, chief: { rotate: 'daily' } } as never,
    charterPath: join(memoryDir, 'charter.md'), memoryDir, workspace: new Workspace([ws]), wakesDir: join(dir, 'wakes'),
    hands: {} as never, inbox: {} as never, wakes: {} as never, log: () => {},
  });

  const waker = new Waker({
    store, guard, log: () => {}, chief: () => chief, gateway: null, halted: () => null, attention: () => 'gap', sleptAt: () => 0,
    context: () => ({ attention: { state: 'gap' as const, idleMinutes: 1 } }), framing: async () => [], inboxChanged: () => {}, soon: () => {},
  });

  chief.on('finished', (e: { wakeId: string; endedWith: 'sleep' | 'no_sleep' | 'error' }) => {
    const w = store.getWake(e.wakeId);
    waker.ended(e.wakeId, e.endedWith, w?.outcome ?? '', (w?.toolCallCount ?? 0) > 0 || (w?.tokens ?? 0) > 0);
  });

  return {
    dir, store, guard, chief, waker, appServer, interrupts,
    setTurnStartHook: (fn: typeof turnStartHook) => { turnStartHook = fn; },
    setInterruptThrows: (v: boolean) => { interruptThrows = v; },
    wakeInput: (reasons: string[]) => ({
      reasons, flags: {}, attention: { state: 'gap' as const, idleMinutes: 1 },
      guardCtx: guard.context(new Date(), 'gap'), terminalAttached: false,
    }),
  };
}

test('问题1：醒着注入 turnStart 失败且期间旧 turn 完成，不吞用户消息、不误报 done、不破坏旧唤醒 sleep 状态', async () => {
  const { store, chief, waker, setTurnStartHook } = setupChiefAndWaker();
  await chief.ensureThread();
  const t0 = Date.now();

  // 1) 启动旧唤醒 wake-1（含一个用户 tell，且旧 turn 已调用 sleep）
  const pOld = waker.tells.wait(toldReason('先巡检一下'));
  await waker.process([told('先巡检一下')], new Date(t0));
  const wake1 = chief.activeWakeId!;
  await chief.onToolCall({ threadId: chief.threadId!, turnId: 'turn-1', callId: 'c-sleep', namespace: null, tool: 'sleep', arguments: { why: '巡检完成' } });

  // 2) 新用户消息进来：挂起 turnStart
  const pendingInject = deferred<TurnStartResponse>();
  setTurnStartHook(() => pendingInject.promise);
  const pNew = waker.tells.wait(toldReason('查一下线上报错'));
  const proc = waker.process([told('查一下线上报错')], new Date(t0 + 1000));
  await new Promise((r) => setTimeout(r, 15));

  // 3) 就在注入 turnStart 挂起期间，旧 turn-1 正常完成；随后注入 turnStart 失败抛错
  chief.onNotification('turn/completed', { threadId: chief.threadId!, turn: { id: 'turn-1', status: 'completed' } });
  assert.equal(chief.awake, true, '注入尚未返回前旧唤醒暂不收尾');
  pendingInject.reject(new Error('rpc timeout'));
  await proc;

  // 4) 验证：旧唤醒以 sleep 正常收尾且旧 tell 拿到 done；新 tell 收到 deferred 而非旧结果的 done，且留在队列中
  assert.equal(chief.awake, false);
  assert.equal(store.getWake(wake1)?.endedWith, 'sleep', '失败注入不得破坏旧 turn 的 sleep 状态');
  const oldReply = await pOld;
  assert.equal(oldReply.state, 'done');
  assert.equal(oldReply.state === 'done' && oldReply.wakeId, wake1);

  const newReply = await pNew;
  assert.equal(newReply.state, 'deferred', '新消息注入失败绝不能拿旧唤醒结果误报 done');
  assert.equal(waker.pending.inFlight().length, 0);
  assert.deepEqual(waker.pending.list().map((e) => e.reason), [toldReason('查一下线上报错')], '新消息必须留在队列里不能丢失');

  // 5) 60s 后补跑成功，follow 能拿到真正处理新消息的 wake-2 结果
  setTurnStartHook(null);
  const followNew = waker.tells.follow(toldReason('查一下线上报错'), 60_000);
  await waker.process([], new Date(t0 + 62_000));
  const wake2 = chief.activeWakeId!;
  assert.notEqual(wake2, wake1);
  await chief.onToolCall({ threadId: chief.threadId!, turnId: 'turn-3', callId: 'c-sleep-2', namespace: null, tool: 'sleep', arguments: { why: '已查到报错原因' } });
  chief.onNotification('turn/completed', { threadId: chief.threadId!, turn: { id: 'turn-3', status: 'completed' } });
  const finalReply = await followNew;
  assert.equal(finalReply?.state, 'done');
  assert.equal(finalReply?.state === 'done' && finalReply.wakeId, wake2);
  assert.equal(finalReply?.state === 'done' && finalReply.said, '已查到报错原因');

  // 6) 旧 turn 未调 sleep（以 no_sleep 收尾）+ 新注入 turnStart 失败：同样绝不误报 done 或丢失新消息
  await waker.process([batch(['巡航'], ['builtin:cruise'])], new Date(t0 + 70_000));
  const wake3 = chief.activeWakeId!;
  const pendingInject2 = deferred<TurnStartResponse>();
  setTurnStartHook(() => pendingInject2.promise);
  const pNoSleep = waker.tells.wait(toldReason('看看编译状态'));
  const proc2 = waker.process([told('看看编译状态')], new Date(t0 + 71_000));
  await new Promise((r) => setTimeout(r, 15));
  chief.onNotification('turn/completed', { threadId: chief.threadId!, turn: { id: 'turn-4', status: 'completed' } });
  pendingInject2.reject(new Error('stdin closed'));
  await proc2;
  assert.equal(chief.awake, false);
  assert.equal(store.getWake(wake3)?.endedWith, 'no_sleep');
  assert.equal((await pNoSleep).state, 'deferred');
  assert.deepEqual(waker.pending.list().map((e) => e.reason), [toldReason('看看编译状态')]);
  store.close();
});

test('问题1变体：醒着注入期间旧唤醒被中断结束，随后 turnStart 才返回时主动 turnInterrupt 遗弃 turn 且消息不丢', async () => {
  const { store, chief, waker, interrupts, setTurnStartHook } = setupChiefAndWaker();
  await chief.ensureThread();
  const t0 = Date.now();

  await waker.process([batch(['巡航'], ['builtin:cruise'])], new Date(t0));
  const pendingInject = deferred<TurnStartResponse>();
  setTurnStartHook(() => pendingInject.promise);

  const pUser = waker.tells.wait(toldReason('帮我看下日志'));
  const proc = waker.process([told('帮我看下日志')], new Date(t0 + 1000));
  await new Promise((r) => setTimeout(r, 15));

  // 旧唤醒在注入期间被打断并结束
  await chief.interrupt('看门狗超时');
  chief.onNotification('turn/completed', { threadId: chief.threadId!, turn: { id: 'turn-1', status: 'interrupted' } });
  assert.equal(chief.awake, false);

  // 注入的 turnStart 事后成功返回了一个孤儿 turn
  pendingInject.resolve({ turn: { id: 'turn-orphan-inject', status: 'inProgress' } });
  await proc;

  assert.ok(interrupts.some((x) => x.turnId === 'turn-orphan-inject'), '被遗弃的注入 turn 必须立刻调用 turnInterrupt');
  const reply = await pUser;
  assert.equal(reply.state, 'deferred', '目标唤醒已结束时，新消息必须重排队而不是误报成功或丢失');
  assert.ok(waker.pending.list().some((e) => e.reason === toldReason('帮我看下日志')));
  store.close();
});

test('问题2A：AppServer.onLine 同批次同步分发 turn/start 响应与 turn/completed（早于微任务恢复）不再假死', async () => {
  const dir = tmp('chief-microtask');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const memoryDir = join(dir, 'memory'); mkdirSync(memoryDir);
  writeFileSync(join(memoryDir, 'charter.md'), '# charter');
  const ws = join(dir, 'ws'); mkdirSync(ws);

  // 用真实 AppServer 模拟 readline 同一个 data chunk 同步连续触发 onLine
  const app = new AppServer({ codexHome: dir });
  let scriptedBatch: ((reqId: number) => string[]) | null = null;
  const fakeStdin = {
    destroyed: false,
    writable: true,
    write(chunk: string) {
      const req = JSON.parse(chunk.trim()) as { id: number; method: string; params?: any };
      if (req.method === 'thread/start') {
        queueMicrotask(() => {
          (app as any).onLine(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { thread: { id: 'thr-sync-1' } } }));
        });
      } else if (req.method === 'turn/start' && scriptedBatch) {
        const lines = scriptedBatch(req.id);
        queueMicrotask(() => {
          // 模拟 readline 在同一同步回调里连续分发 response 和 notification（中间无微任务排空）
          for (const line of lines) (app as any).onLine(line);
        });
      }
      return true;
    },
  };
  (app as any).alive = true;
  (app as any).proc = { stdin: fakeStdin };

  const chief = new Chief({
    store, memory: new Memory(store, memoryDir), guard, appServer: app,
    config: { home: dir, models: { chief: { model: 'm', provider: 'p' } }, chief: { rotate: 'daily' } } as never,
    charterPath: join(memoryDir, 'charter.md'), memoryDir, workspace: new Workspace([ws]), wakesDir: join(dir, 'wakes'),
    hands: {} as never, inbox: {} as never, wakes: {} as never, log: () => {},
  });
  const waker = new Waker({
    store, guard, log: () => {}, chief: () => chief, gateway: null, halted: () => null, attention: () => 'gap', sleptAt: () => 0,
    context: () => ({ attention: { state: 'gap' as const, idleMinutes: 1 } }), framing: async () => [], inboxChanged: () => {}, soon: () => {},
  });
  app.onNotification((m, p) => chief.onNotification(m, p));
  chief.on('finished', (e: { wakeId: string; endedWith: 'sleep' | 'no_sleep' | 'error' }) => {
    const w = store.getWake(e.wakeId);
    waker.ended(e.wakeId, e.endedWith, w?.outcome ?? '', (w?.toolCallCount ?? 0) > 0 || (w?.tokens ?? 0) > 0);
  });

  await chief.ensureThread();

  // 1) 新唤醒：turn/start 响应和 turn/completed(completed) 同批次到达 -> 立即收尾，不假死
  scriptedBatch = (id) => [
    JSON.stringify({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-fast-1', status: 'inProgress' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-sync-1', turn: { id: 'turn-fast-1', status: 'completed' } } }),
  ];
  const p1 = waker.tells.wait(toldReason('快速完成'));
  await waker.process([told('快速完成')], new Date());
  assert.equal(chief.awake, false, '同批次完成的首次唤醒不得假死');
  assert.equal((await p1).state, 'done');

  // 2) 新唤醒：turn/start 响应和 turn/completed(failed) 同批次到达 -> 立即以 error 收尾，不假死不吞错
  scriptedBatch = (id) => [
    JSON.stringify({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-fast-fail', status: 'inProgress' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-sync-1', turn: { id: 'turn-fast-fail', status: 'failed', error: { message: '上游 503' } } } }),
  ];
  const p2 = waker.tells.wait(toldReason('快速失败'));
  await waker.process([told('快速失败')], new Date(Date.now() + 1000));
  assert.equal(chief.awake, false, '同批次失败的唤醒不得假死');
  const r2 = await p2;
  assert.equal(r2.state, 'failed');
  assert.match(r2.state === 'failed' ? r2.error : '', /上游 503/);
  // 清掉刚才出错留下的退避和排队条目以免干扰下一项测试
  waker.release('woke');
  waker.pending.drop(batch([toldReason('快速失败')], ['builtin:user.told']), new Date());
  waker.pending.take(new Date(Date.now() + 3600_000));
  waker.pending.settle({ ok: true }, new Date());

  // 3) 醒着注入：旧 turn-a 仍在跑，新 turn-b 同批次完成 -> turn-a 结束后立即收尾且新 tell 拿到 done
  scriptedBatch = (id) => [
    JSON.stringify({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-a', status: 'inProgress' } } }),
  ];
  await waker.process([batch(['后台事件'], ['builtin:hand'])], new Date(Date.now() + 2000));
  assert.equal(chief.awake, true);

  scriptedBatch = (id) => [
    JSON.stringify({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-b', status: 'inProgress' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-sync-1', turn: { id: 'turn-b', status: 'completed' } } }),
  ];
  const p3 = waker.tells.wait(toldReason('醒着快问'));
  await waker.process([told('醒着快问')], new Date(Date.now() + 3000));
  assert.equal(chief.awake, true, '旧 turn-a 尚未结束，唤醒保持活跃');
  (app as any).onLine(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-sync-1', turn: { id: 'turn-a', status: 'completed' } } }));
  assert.equal(chief.awake, false, 'turn-a 结束后不得因 turn-b 残留 activeTurns 而假死');
  assert.equal((await p3).state, 'done');

  // 4) 醒着注入：旧 turn-c 在注入前刚完成，新 turn-d 同批次完成 -> onAccepted 先提交挂账再收尾，tell 正常拿到 done
  scriptedBatch = (id) => [
    JSON.stringify({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-c', status: 'inProgress' } } }),
  ];
  await waker.process([batch(['巡航'], ['builtin:cruise'])], new Date(Date.now() + 4000));
  scriptedBatch = (id) => [
    JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-sync-1', turn: { id: 'turn-c', status: 'completed' } } }),
    JSON.stringify({ jsonrpc: '2.0', id, result: { turn: { id: 'turn-d', status: 'inProgress' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr-sync-1', turn: { id: 'turn-d', status: 'completed' } } }),
  ];
  const p4 = waker.tells.wait(toldReason('同批接力完成'));
  await waker.process([told('同批接力完成')], new Date(Date.now() + 5000));
  assert.equal(chief.awake, false);
  assert.equal((await p4).state, 'done');
  assert.equal(waker.pending.inFlight().length, 0);
  store.close();
});

test('问题2B与2C：过期 interrupted/failed 通知不误杀新唤醒（含 pending 窗口），且新唤醒被遗弃 turn 调 turnInterrupt', async () => {
  const { store, chief, interrupts, setTurnStartHook, setInterruptThrows, wakeInput } = setupChiefAndWaker();
  await chief.ensureThread();
  const threadId = chief.threadId!;

  // 1) wake-1(turn-1) 被 interrupt 且 turnInterrupt 抛错立刻强制收尾，随后开启 wake-2(turn-2)
  await chief.wake(wakeInput(['第一轮']));
  setInterruptThrows(true);
  await chief.interrupt('超时');
  setInterruptThrows(false);
  assert.equal(chief.awake, false);

  const wake2 = await chief.wake(wakeInput(['第二轮']));
  assert.equal(chief.awake, true);

  // 上一轮遗留 turn-1 及未知历史 turn 的延迟 interrupted / failed / error / agentMessage / toolCall 都不得误杀或污染 wake-2
  chief.onNotification('turn/completed', { threadId, turn: { id: 'turn-1', status: 'interrupted' } });
  chief.onNotification('turn/completed', { threadId, turn: { id: 'turn-1', status: 'failed', error: { message: 'old fail' } } });
  chief.onNotification('turn/completed', { threadId, turn: { id: 'turn-stale-99', status: 'failed', error: { message: 'very old' } } });
  chief.onNotification('error', { threadId, turnId: 'turn-1', error: { message: 'old error' }, willRetry: false });
  chief.onNotification('item/completed', { threadId, turnId: 'turn-1', item: { type: 'agentMessage', id: 'm1', text: '旧消息' } });
  const staleTool = await chief.onToolCall({ threadId, turnId: 'turn-1', callId: 'c-old', namespace: null, tool: 'recall', arguments: { query: 'x' } });
  assert.match(staleTool!.contentItems[0]!.type === 'inputText' ? staleTool!.contentItems[0]!.text : '', /"ok":false/, '已退役 turn 的工具调用必须被拒绝');
  assert.equal(chief.awake, true, '过期 turn 的 interrupted/failed 绝不能误杀正在进行的新唤醒');
  assert.equal(chief.activeWakeId, wake2);

  chief.onNotification('turn/completed', { threadId, turn: { id: 'turn-2', status: 'completed' } });
  assert.equal(chief.awake, false);
  assert.equal(store.getWake(wake2)?.selfNote, null, '退役 turn 的 agentMessage 不得污染新唤醒');

  // 2) wake-3 正在 await turnStart 的 pending 窗口内收到旧 turn 的迟到 failed，也不得误杀 wake-3
  const pendingWake3 = deferred<TurnStartResponse>();
  setTurnStartHook(() => pendingWake3.promise);
  const w3Promise = chief.wake(wakeInput(['第三轮']));
  await new Promise((r) => setTimeout(r, 10));
  chief.onNotification('turn/completed', { threadId, turn: { id: 'turn-stale-pending', status: 'failed', error: { message: 'late err' } } });
  chief.onNotification('turn/completed', { threadId, turn: { id: 'turn-1', status: 'interrupted' } });
  pendingWake3.resolve({ turn: { id: 'turn-3', status: 'inProgress' } });
  const wake3 = await w3Promise;
  assert.equal(chief.awake, true, 'pending 窗口内的过期 failed/interrupted 不得误杀新唤醒');
  assert.equal(chief.activeWakeId, wake3);
  chief.onNotification('turn/completed', { threadId, turn: { id: 'turn-3', status: 'completed' } });
  assert.equal(chief.awake, false);

  // 3) 新唤醒 await turnStart 期间被 interrupt 结束，事后 turnStart 返回孤儿 turn 时主动调 turnInterrupt
  const pendingWake4 = deferred<TurnStartResponse>();
  setTurnStartHook(() => pendingWake4.promise);
  const w4Promise = chief.wake(wakeInput(['第四轮']));
  await new Promise((r) => setTimeout(r, 10));
  await chief.interrupt('用户紧急停止');
  assert.equal(chief.awake, false);
  pendingWake4.resolve({ turn: { id: 'turn-abandoned-4', status: 'inProgress' } });
  await w4Promise;
  assert.ok(interrupts.some((x) => x.threadId === threadId && x.turnId === 'turn-abandoned-4'), '新唤醒被遗弃的 turn 必须调用 turnInterrupt');

  // 4) 若在 await turnStart 期间发生了 swap（更换了 appServer），旧 turnStart 返回不得向新 appServer 误发 turnInterrupt
  const pendingWake5 = deferred<TurnStartResponse>();
  setTurnStartHook(() => pendingWake5.promise);
  const w5Promise = chief.wake(wakeInput(['第五轮']));
  await new Promise((r) => setTimeout(r, 10));
  const newInterrupts: Array<{ threadId: string; turnId: string }> = [];
  chief.swap({
    threadStart: async () => ({ thread: { id: 'thr-new-proc' } }),
    threadResume: async (p: { threadId: string }) => ({ thread: { id: p.threadId } }),
    turnStart: async () => ({ turn: { id: 'turn-new-proc', status: 'inProgress' } }),
    turnInterrupt: async (tid: string, turnId: string) => { newInterrupts.push({ threadId: tid, turnId }); return {}; },
  } as never, {} as never);
  pendingWake5.resolve({ turn: { id: 'turn-old-proc', status: 'inProgress' } });
  await w5Promise;
  assert.equal(newInterrupts.length, 0, 'swap 后旧进程的遗弃 turn 不得向新 appServer 发 turnInterrupt');
  store.close();
});
