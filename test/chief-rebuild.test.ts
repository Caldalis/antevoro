import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Memory } from '../src/daemon/memory.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { Chief } from '../src/daemon/chief.ts';
import { Outage } from '../src/daemon/outage.ts';
import { ensureStoreDefaults } from '../src/daemon/init.ts';

// 2026-10-30 阶段 II 第一天：网关把自己返回过的 content:null 的 reasoning 条目当非法输入，心智线程从此每次 400（thread systemError）。
// 线程只是缓存：坏了立刻换新线程，没调过工具的那次唤醒原样补跑，摘要标 rebuilt；这不是断网，不进退避。

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'antevoro-chief-'));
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

test('线程 systemError：立刻换新线程，没调过工具的唤醒原样补跑，下一份摘要标 rebuilt，不计入断线退避', async () => {
  const { store, chief, calls, wakeInput } = setup();
  await chief.ensureThread();
  assert.equal(store.getChief('thread_id'), 'thr-1');
  const rebuilt: Array<{ reasons: string[] }> = [];
  chief.on('rebuild', (e: { reasons: string[] }) => rebuilt.push(e));
  const wakeId = await chief.wake(wakeInput(['daemon 重启了']));
  // 真实顺序（2026-10-30 12:33）：先 systemError，再 error，再 turn/completed failed
  chief.onNotification('thread/status/changed', { threadId: 'thr-1', status: { type: 'systemError' } });
  chief.onNotification('error', { threadId: 'thr-1', error: { message: '上游服务错误[400]: data did not match any variant of untagged enum ResponseInput' } });
  chief.onNotification('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-x', status: 'failed', error: { message: '上游服务错误[400]: data did not match any variant of untagged enum ResponseInput' } } });
  assert.equal(chief.awake, false);
  const w = store.getWake(wakeId)!;
  assert.equal(w.endedWith, 'error');
  assert.match(w.outcome ?? '', /线程 systemError/);
  assert.deepEqual(rebuilt.map((r) => r.reasons), [['daemon 重启了']], '一个工具都没调过的唤醒要补跑');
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

test('线程 systemError 发生在已经调过工具的唤醒里：不补跑，只换线程', async () => {
  const { store, chief, wakeInput } = setup();
  await chief.ensureThread();
  const rebuilt: unknown[] = [];
  chief.on('rebuild', (e) => rebuilt.push(e));
  const wakeId = await chief.wake(wakeInput(['用户说了一句话']));
  await chief.onToolCall({ threadId: 'thr-1', turnId: 't', callId: 'c', namespace: null, tool: 'recall', arguments: { query: 'x' } });
  chief.onNotification('thread/status/changed', { threadId: 'thr-1', status: { type: 'systemError' } });
  assert.equal(rebuilt.length, 0);
  assert.equal(store.getWake(wakeId)?.endedWith, 'error');
  assert.equal(store.getChief('thread_id'), null);
  store.close();
});
