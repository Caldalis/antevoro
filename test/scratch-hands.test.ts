import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { WorktreeManager } from '../src/daemon/worktree.ts';
import { CopyManager } from '../src/daemon/copydir.ts';
import { ScratchManager } from '../src/daemon/scratch.ts';
import { HandManager } from '../src/daemon/hands.ts';
import type { Hand } from '../src/shared/types.ts';

// scratch 手在 HandManager 里的三段：派出（起线程、权限档、任务提示）、完成收尾（要交付的留着、不交付的清掉）、重启接回（目录没了补一个）

function fakeApp() {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const api = {
    threadStart: async (p: Record<string, unknown>) => { calls.push({ method: 'thread/start', params: p }); return { thread: { id: 'thr-new' } }; },
    threadResume: async (p: Record<string, unknown>) => { calls.push({ method: 'thread/resume', params: p }); return { thread: { id: p.threadId } }; },
    turnStart: async (p: Record<string, unknown>) => { calls.push({ method: 'turn/start', params: p }); return { turn: { id: `turn-${calls.length}`, status: 'inProgress' } }; },
    turnInterrupt: async (threadId: string) => { calls.push({ method: 'turn/interrupt', params: { threadId } }); return {}; },
  };
  return { api, calls };
}

function setup(withScratch = true) {
  const dir = tmp('scratch-hands');
  const store = new Store(join(dir, 's.sqlite'));
  const bus = new SignalBus();
  const charter = join(dir, 'hand-charter.md');
  writeFileSync(charter, '# hand');
  const ws = join(dir, 'ws');
  const out = join(ws, 'out');
  mkdirSync(out, { recursive: true });
  const fake = fakeApp();
  const sm = new ScratchManager(join(dir, 'sx'), () => []);
  const hm = new HandManager({
    store, appServer: fake.api as never, config: { models: { hand: { model: 'm', provider: 'p' } } } as never,
    worktrees: new WorktreeManager(join(dir, 'wts'), () => []), copies: new CopyManager(join(dir, 'cps'), () => []), ...(withScratch ? { scratches: sm } : {}),
    workspace: new Workspace([ws]), codexHome: dir, charterPath: charter, bus, guard: new Guard(store), attention: () => 'gap', log: () => {},
  });
  return { dir, store, ws, out, fake, sm, hm };
}

const until = async (f: () => boolean, ms = 3000): Promise<void> => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('等超时了'); await new Promise((r) => setTimeout(r, 20)); } };
const intent = (over: Record<string, unknown> = {}) => ({ goalId: null, repo: null, dir: null, what: '把图缩小', why: 'y', isolation: 'scratch' as const, network: false, budgetTokens: null, deadline: null, freshThread: false, wakeId: 'wake-1', ...over });
const hand = (id: string, over: Partial<Hand>): Hand => ({
  id, goalId: null, threadId: 'thr-1', state: 'working', what: 'w', why: 'y', isolation: 'scratch', network: false, worktree: null, branch: null, baseBranch: null,
  budgetTokens: null, tokensUsed: 0, startedAt: new Date().toISOString(), finishedAt: null, report: null, risk: null, changes: null, turnId: 'turn-old', wakeId: null, disposed: false,
  repo: null, dir: null, verification: null, ...over,
});

test('派 scratch 手：起一个空的临时目录当 cwd，:workspace 底座；dir 记下交付目录；任务提示写明只新增、同名不落地', async () => {
  const { store, out, fake, hm } = setup();
  const r = await hm.dispatch(intent({ dir: out }));
  assert.ok(r.ok, (r as { rejected?: string }).rejected ?? '');
  const h = store.getHand((r as { handId: string }).handId)!;
  await until(() => store.getHand(h.id)!.state === 'working');
  const now = store.getHand(h.id)!;
  assert.equal(now.isolation, 'scratch');
  assert.equal(now.dir, out);
  assert.ok(now.worktree && existsSync(now.worktree), '临时目录建好了');
  const start = fake.calls.find((c) => c.method === 'thread/start')!;
  assert.equal(start.params.cwd, now.worktree);
  assert.equal((start.params.config as Record<string, unknown>)['permissions.hand.extends'], ':workspace');
  const text = JSON.stringify(fake.calls.find((c) => c.method === 'turn/start')!.params.input);
  assert.match(text, /临时目录/); assert.match(text, /只搬新增文件/);
  store.close();
});

test('派 scratch 手：dir 可不给（只出报告）；给了要在工作区内且存在；没接上就拒', async () => {
  const { store, ws, hm } = setup();
  const none = await hm.dispatch(intent());
  assert.ok(none.ok);
  await until(() => store.getHand((none as { handId: string }).handId)!.state === 'working');
  assert.equal(store.getHand((none as { handId: string }).handId)!.dir, null);
  const outside = await hm.dispatch(intent({ dir: '/etc' }));
  assert.ok(!outside.ok && /不在工作区/.test((outside as { rejected: string }).rejected));
  const missing = await hm.dispatch(intent({ dir: join(ws, 'nope') }));
  assert.ok(!missing.ok && /不存在/.test((missing as { rejected: string }).rejected));
  store.close();
  const off = setup(false);
  const r = await off.hm.dispatch(intent());
  assert.ok(!r.ok && /还没接上/.test((r as { rejected: string }).rejected));
  off.store.close();
});

test('scratch 手完成：有新文件又有交付目录就留着目录和清单；没交付目录或没产出就清掉', async () => {
  const { store, out, sm, hm } = setup();
  const finish = async (id: string, thread: string) => {
    hm.onNotification('turn/completed', { threadId: thread, turn: { status: 'completed' } });
    await until(() => store.getHand(id)!.state === 'finished');
    return store.getHand(id)!;
  };
  const keep = sm.create('hand-k1'); writeFileSync(join(keep.path, 'a.txt'), 'A');
  store.insertHand(hand('hand-k1', { threadId: 'thr-k1', worktree: keep.path, dir: out }));
  const k = await finish('hand-k1', 'thr-k1');
  assert.deepEqual(k.changes?.created, ['a.txt']);
  assert.ok(existsSync(keep.path) && k.worktree === keep.path, '等用户点头，目录留着');

  const nodir = sm.create('hand-k2'); writeFileSync(join(nodir.path, 'a.txt'), 'A');
  store.insertHand(hand('hand-k2', { threadId: 'thr-k2', worktree: nodir.path, dir: null }));
  const n = await finish('hand-k2', 'thr-k2');
  assert.ok(!existsSync(nodir.path) && n.worktree === null, '没指定交付目录，用完即删');
  assert.match(n.report ?? '', /没有指定交付目录/);

  const empty = sm.create('hand-k3');
  store.insertHand(hand('hand-k3', { threadId: 'thr-k3', worktree: empty.path, dir: out }));
  const e = await finish('hand-k3', 'thr-k3');
  assert.ok(!existsSync(empty.path) && e.worktree === null, '没产出，目录清掉');
  store.close();
});

test('重启接回 scratch 手：系统清过 tmp、目录没了就补一个空的，权限档与工作目录再给一遍', async () => {
  const { store, dir, fake, hm } = setup();
  const gone = join(dir, 'sx', 'sx-lost');
  store.insertHand(hand('hand-lost', { worktree: gone }));
  await hm.reconcile(true);
  assert.ok(existsSync(gone), '补了一个空目录');
  const resume = fake.calls.find((c) => c.method === 'thread/resume')!;
  assert.equal(resume.params.cwd, gone);
  assert.equal((resume.params.config as Record<string, unknown>)['permissions.hand.extends'], ':workspace');
  assert.equal(store.getHand('hand-lost')!.state, 'working');
  store.close();
});
