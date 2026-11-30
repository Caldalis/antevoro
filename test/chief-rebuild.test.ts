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
import { Outage } from '../src/daemon/outage.ts';
import { ensureStoreDefaults } from '../src/daemon/init.ts';
import { originOfWake } from '../src/daemon/origin.ts';

// 2026-10-30 阶段 II 第一天：网关把自己返回过的 content:null 的 reasoning 条目当非法输入，心智线程从此每次 400（thread systemError）。
// 线程只是缓存：坏了立刻换新线程，那次唤醒按出错收尾（它带着的原因由身体放回队里补，见 pending.test.ts），摘要标 rebuilt；这不是断网，不进退避。

function setup() {
  const dir = tmp('chief');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const memoryDir = join(dir, 'memory'); mkdirSync(memoryDir);
  writeFileSync(join(memoryDir, 'charter.md'), '# charter');
  const ws = join(dir, 'ws'); mkdirSync(ws);
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let n = 0;
  const appServer = {
    threadStart: async (p: Record<string, unknown>) => { calls.push({ method: 'thread/start', params: p }); return { thread: { id: `thr-${++n}` } }; },
    threadResume: async (p: Record<string, unknown>) => { calls.push({ method: 'thread/resume', params: p }); return { thread: { id: p.threadId } }; },
    turnStart: async (p: Record<string, unknown>) => { calls.push({ method: 'turn/start', params: p }); return { turn: { id: `turn-${calls.length}`, status: 'inProgress' } }; },
    turnInterrupt: async () => ({}),
  };
  const chief = new Chief({
    store, memory: new Memory(store, memoryDir), guard, appServer: appServer as never, config: { models: { chief: { model: 'm', provider: 'p' } }, chief: { rotate: 'daily' } } as never,
    charterPath: join(memoryDir, 'charter.md'), memoryDir, workspace: new Workspace([ws]), wakesDir: join(dir, 'wakes'),
    hands: {} as never, inbox: {} as never, wakes: {} as never, log: () => {},
  });
  const wakeInput = (reasons: string[]) => ({ reasons, flags: {}, attention: { state: 'gap' as const, idleMinutes: 1 }, guardCtx: guard.context(new Date(), 'gap'), terminalAttached: false });
  return { store, chief, calls, wakeInput };
}

test('线程 systemError：立刻换新线程，那次唤醒按出错收尾，下一份摘要标 rebuilt，不计入断线退避', async () => {
  const { store, chief, calls, wakeInput } = setup();
  await chief.ensureThread();
  assert.equal(store.getChief('thread_id'), 'thr-1');
  const ended: string[] = [];
  chief.on('finished', (e: { endedWith: string }) => ended.push(e.endedWith));
  const wakeId = await chief.wake(wakeInput(['daemon 重启了']));
  // 真实顺序（2026-10-30 12:33）：先 systemError，再 error，再 turn/completed failed
  chief.onNotification('thread/status/changed', { threadId: 'thr-1', status: { type: 'systemError' } });
  chief.onNotification('error', { threadId: 'thr-1', error: { message: '上游服务错误[400]: data did not match any variant of untagged enum ResponseInput' } });
  chief.onNotification('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-x', status: 'failed', error: { message: '上游服务错误[400]: data did not match any variant of untagged enum ResponseInput' } } });
  assert.equal(chief.awake, false);
  const w = store.getWake(wakeId)!;
  assert.equal(w.endedWith, 'error');
  assert.match(w.outcome ?? '', /线程 systemError/);
  assert.deepEqual(ended, ['error'], '只收一次尾：身体据此把原因放回队里');
  assert.equal(store.getChief('thread_id'), null);
  assert.match(store.getChief('thread_lost') ?? '', /untagged enum/);
  assert.equal(new Outage().note('error', w.outcome ?? '', Date.now()), 0, '线程坏了不是断网');
  assert.equal(store.listWakes(5).length, 1, '坏线程后到的 turn/completed 不会再结一次账');
  assert.ok(new Outage().note('error', 'turn failed：Reconnecting... waiting for network', Date.now()) > 0, '真断网仍退避');
  // 补跑：新线程、rotations 加一、摘要标 rebuilt
  const wake2 = await chief.wake(wakeInput(['daemon 重启了']));
  assert.equal(store.getChief('thread_id'), 'thr-2');
  assert.equal(store.getChief('thread_lost'), null);
  assert.equal(store.getChief('rotations'), '1');
  assert.ok(store.getWake(wake2)?.flags.rebuilt, '摘要标 rebuilt，心智先 recall');
  const start = calls.filter((c) => c.method === 'thread/start').at(-1)!;
  assert.equal(start.params.permissions, 'chief', '新线程也带只读加禁读的权限档');
  assert.ok(store.listEpisodes({ kinds: ['system'] }).some((e) => /线程换新.*systemError/.test(e.text)));
  store.close();
});

test('线程 systemError 发生在已经调过工具的唤醒里：一样换线程、按出错收尾', async () => {
  const { store, chief, wakeInput } = setup();
  await chief.ensureThread();
  const wakeId = await chief.wake(wakeInput(['用户说了一句话']));
  await chief.onToolCall({ threadId: 'thr-1', turnId: 't', callId: 'c', namespace: null, tool: 'recall', arguments: { query: 'x' } });
  chief.onNotification('thread/status/changed', { threadId: 'thr-1', status: { type: 'systemError' } });
  assert.equal(store.getWake(wakeId)?.endedWith, 'error');
  assert.equal(store.getWake(wakeId)?.toolCallCount, 1, '调过的工具记在这次唤醒上：补跑时摘要里看得到');
  assert.equal(store.getChief('thread_id'), null);
  store.close();
});

// 12:50 巡航醒着时用户的话递进当前 turn，唤醒的标志没跟着变，手的来源按项目主动记，不设限的手被拒（用户主动验证时撞到的 bug）
test('心智醒着时递进来用户的话：整次唤醒的标志不变（来源按 turn 判，见 hand-access 测试）；提示只在口子开着时给', async () => {
  const { store, chief, calls, wakeInput } = setup();
  await chief.ensureThread();
  const lastText = () => JSON.stringify(calls.filter((c) => c.method === 'turn/start').at(-1)!.params.input);
  const wakeId = await chief.wake({ ...wakeInput(['巡航：距上次醒 20 分钟']), flags: { cruise: true } });
  assert.equal(originOfWake(store, wakeId), 'self');

  const same = await chief.wake({ ...wakeInput(['手 hand-x finished']), flags: {} });
  assert.equal(same, wakeId, '递进的是同一次唤醒');
  assert.equal(originOfWake(store, wakeId), 'self', '别的原因递进来不改来源');

  const told = await chief.wake({ ...wakeInput(['用户说了一句话：派一只不设限的手']), flags: { userInitiated: true } });
  assert.equal(told, wakeId);
  assert.equal(originOfWake(store, wakeId), 'self', '整次唤醒的来源不变：只有这一轮算用户主动，由工具调用所在的 turn 判');
  const flags = store.getWake(wakeId)!.flags;
  assert.equal(flags.userInitiated, undefined);
  assert.equal(flags.cruise, true, '原来的标志保留');
  assert.doesNotMatch(lastText(), /用户任务不设限已开/, '口子没开就不提');

  await chief.wake({ ...wakeInput(['巡航又到了']), flags: {} });
  assert.equal(originOfWake(store, wakeId), 'self');

  new Guard(store).set('userTaskAccess', 'open', 'user');
  await chief.wake({ ...wakeInput(['用户又说了一句']), flags: { userInitiated: true } });
  assert.match(lastText(), /用户任务不设限已开/);
  assert.match(lastText(), /access=open/);
  store.close();
});
