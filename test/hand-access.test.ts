import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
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
import { Chief } from '../src/daemon/chief.ts';
import { Memory } from '../src/daemon/memory.ts';
import { ensureStoreDefaults } from '../src/daemon/init.ts';
import { threadAccess, permissionFlags } from '../src/codex/permissions.ts';
import { applyGuardSet } from '../src/daemon/reactions.ts';
import { requestGuardChange } from '../src/daemon/tools/guard.ts';
import { dispatchHand } from '../src/daemon/tools/hands.ts';
import type { Hand } from '../src/shared/types.ts';

// 不设限的手（access=open）：只在用户放的口子里派得出去，接回时口子关了自动降回默认档；守卫键 userTaskAccess 只认用户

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

function setup() {
  const dir = tmp('hand-access');
  const store = new Store(join(dir, 's.sqlite'));
  const bus = new SignalBus();
  const charter = join(dir, 'hand-charter.md');
  writeFileSync(charter, '# hand');
  const ws = join(dir, 'ws');
  mkdirSync(ws, { recursive: true });
  const fake = fakeApp();
  const guard = new Guard(store);
  const hm = new HandManager({
    store, appServer: fake.api as never, config: { models: { hand: { model: 'm', provider: 'p' } } } as never,
    worktrees: new WorktreeManager(join(dir, 'wts'), () => []), copies: new CopyManager(join(dir, 'cps'), () => []), scratches: new ScratchManager(join(dir, 'sx'), () => []),
    workspace: new Workspace([ws]), codexHome: dir, charterPath: charter, bus, guard, attention: () => 'gap', log: () => {},
  });
  const ts = new Date().toISOString();
  store.insertWake({ id: 'wake-user', ts, reason: ['用户说了一句话'], urgent: true, digestHash: '', flags: { userInitiated: true } });
  store.insertWake({ id: 'wake-self', ts, reason: ['巡航'], urgent: false, digestHash: '', flags: { cruise: true } });
  return { dir, store, guard, fake, hm };
}

function fakeChiefApp() {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  let turns = 0;
  const api = {
    threadStart: async (p: Record<string, unknown>) => { calls.push({ method: 'thread/start', params: p }); return { thread: { id: 'thr-chief' } }; },
    threadResume: async (p: Record<string, unknown>) => { calls.push({ method: 'thread/resume', params: p }); return { thread: { id: p.threadId } }; },
    turnStart: async (p: Record<string, unknown>) => { calls.push({ method: 'turn/start', params: p }); return { turn: { id: `turn-${++turns}`, status: 'inProgress' } }; },
    turnInterrupt: async () => ({}),
  };
  return { api, calls };
}

function setupChief() {
  const dir = tmp('hand-access-chief');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  guard.set('userTaskAccess', 'open', 'user');
  const memoryDir = join(dir, 'memory');
  mkdirSync(memoryDir);
  writeFileSync(join(memoryDir, 'charter.md'), '# charter');
  const ws = join(dir, 'ws');
  mkdirSync(ws, { recursive: true });
  const handFake = fakeApp();
  const hm = new HandManager({
    store, appServer: handFake.api as never, config: { models: { hand: { model: 'm', provider: 'p' } } } as never,
    worktrees: new WorktreeManager(join(dir, 'wts'), () => []), copies: new CopyManager(join(dir, 'cps'), () => []), scratches: new ScratchManager(join(dir, 'sx'), () => []),
    workspace: new Workspace([ws]), codexHome: dir, charterPath: join(memoryDir, 'charter.md'), bus: new SignalBus(), guard, attention: () => 'gap', log: () => {},
  });
  const app = fakeChiefApp();
  const chief = new Chief({
    store, memory: new Memory(store, memoryDir), guard, appServer: app.api as never,
    config: { models: { chief: { model: 'm', provider: 'p' } }, chief: { rotate: 'daily' } } as never,
    charterPath: join(memoryDir, 'charter.md'), memoryDir, workspace: new Workspace([ws]), wakesDir: join(dir, 'wakes'),
    hands: hm, inbox: {} as never, wakes: {} as never, log: () => {},
  });
  const wakeInput = (flags: Record<string, boolean>, reasons: string[]) => ({ reasons, flags, attention: { state: 'gap' as const, idleMinutes: 1 }, guardCtx: guard.context(new Date(), 'gap'), terminalAttached: true });
  return { store, guard, hm, chief, wakeInput };
}

const callTool = async (chief: Chief, turnId: string, tool: string, args: Record<string, unknown>): Promise<Record<string, any>> => {
  const r = await chief.onToolCall({ threadId: chief.threadId!, turnId, callId: 'c', namespace: null, tool, arguments: args as never });
  assert.ok(r);
  const text = r.contentItems.find((i) => i.type === 'inputText');
  assert.ok(text && text.type === 'inputText');
  return JSON.parse(text.text);
};

const dispatchOpen = { what: '实机验证不设限的手', why: '用户说了要', isolation: 'scratch', access: 'open' };

const until = async (f: () => boolean, ms = 3000): Promise<void> => { const t0 = Date.now(); while (!f()) { if (Date.now() - t0 > ms) throw new Error('等超时了'); await new Promise((r) => setTimeout(r, 20)); } };
const intent = (over: Record<string, unknown> = {}) => ({ goalId: null, repo: null, dir: null, what: '读别的目录', why: 'y', isolation: 'scratch' as const, network: true, budgetTokens: null, deadline: null, freshThread: false, wakeId: 'wake-user', access: 'open' as const, ...over });
const rejected = (r: unknown): string => (r as { rejected?: string }).rejected ?? '';
const hand = (id: string, over: Partial<Hand>): Hand => ({
  id, goalId: null, threadId: 'thr-1', state: 'working', what: 'w', why: 'y', isolation: 'scratch', network: true, worktree: null, branch: null, baseBranch: null,
  budgetTokens: null, tokensUsed: 0, startedAt: new Date().toISOString(), finishedAt: null, report: null, risk: null, changes: null, turnId: 'turn-old', wakeId: null, disposed: false,
  repo: null, dir: null, verification: null, ...over,
});

test('默认口子关着：access=open 被拒并说明怎么开，不留手', async () => {
  const { store, hm } = setup();
  const r = await hm.dispatch(intent());
  assert.ok(!r.ok);
  assert.match(rejected(r), /用户没有开/);
  assert.equal(store.listHands().length, 0);
  store.close();
});

test('用户开了口子且这次是用户主动：不设限的手派得出去，线程用 danger-full-access，不套命名权限档，来源和 access 落库', async () => {
  const { store, guard, fake, hm } = setup();
  guard.set('userTaskAccess', 'open', 'user');
  const r = await hm.dispatch(intent());
  assert.ok(r.ok, rejected(r));
  const id = (r as { handId: string }).handId;
  await until(() => store.getHand(id)!.state === 'working');
  const h = store.getHand(id)!;
  assert.equal(h.access, 'open');
  assert.equal(h.origin, 'user');
  const start = fake.calls.find((c) => c.method === 'thread/start')!;
  assert.equal(start.params.sandbox, 'danger-full-access');
  assert.equal(start.params.permissions, undefined);
  const cfg = start.params.config as Record<string, unknown>;
  assert.equal(cfg['permissions.hand.extends'], undefined);
  assert.ok(Array.isArray(cfg['shell_environment_policy.exclude']), '敏感环境变量仍然剔除');
  const text = JSON.stringify(fake.calls.find((c) => c.method === 'turn/start')!.params.input);
  assert.match(text, /不设限/); assert.match(text, /网络直连/);
  store.close();
});

test('项目自己醒来派不出不设限的手；落地不问档不看来源；只开口子但不是用户主动的任务也不行', async () => {
  const { store, guard, hm } = setup();
  guard.set('userTaskAccess', 'open', 'user');
  const self = await hm.dispatch(intent({ wakeId: 'wake-self' }));
  assert.ok(!self.ok);
  assert.match(rejected(self), /不是用户主动/);
  guard.set('userTaskAccess', 'default', 'user');
  const noGate = await hm.dispatch(intent({ wakeId: 'wake-user' }));
  assert.ok(!noGate.ok);
  guard.set('trustMode', 'bypass', 'user');
  const bypass = await hm.dispatch(intent({ wakeId: 'wake-self' }));
  assert.ok(bypass.ok, rejected(bypass));
  const bid = (bypass as { handId: string }).handId;
  await until(() => store.getHand(bid)!.state === 'working');
  assert.equal(store.getHand(bid)!.access, 'open');
  store.close();
});

test('不设限的手不能关网；普通的手不受影响，仍走命名权限档', async () => {
  const { store, guard, fake, hm } = setup();
  guard.set('userTaskAccess', 'open', 'user');
  const off = await hm.dispatch(intent({ network: false }));
  assert.ok(!off.ok);
  assert.match(rejected(off), /不能关网/);
  const plain = await hm.dispatch(intent({ access: 'default', wakeId: 'wake-self' }));
  assert.ok(plain.ok, rejected(plain));
  const id = (plain as { handId: string }).handId;
  await until(() => store.getHand(id)!.state === 'working');
  assert.equal(store.getHand(id)!.access, 'default');
  const start = fake.calls.find((c) => c.method === 'thread/start')!;
  assert.equal(start.params.permissions, 'hand');
  assert.equal(start.params.sandbox, undefined);
  store.close();
});

test('重启接回：口子还开着就继续不设限；口子关了自动降回默认档，不能靠旧记录绕过', async () => {
  const on = setup();
  on.guard.set('userTaskAccess', 'open', 'user');
  on.store.insertHand(hand('hand-open', { worktree: join(on.dir, 'sx', 'sx-open'), access: 'open', origin: 'user' }));
  await on.hm.reconcile(true);
  const keep = on.fake.calls.find((c) => c.method === 'thread/resume')!;
  assert.equal(keep.params.sandbox, 'danger-full-access');
  assert.equal(keep.params.permissions, undefined);
  on.store.close();

  const off = setup();
  off.store.insertHand(hand('hand-open', { worktree: join(off.dir, 'sx', 'sx-open'), access: 'open', origin: 'user' }));
  await off.hm.reconcile(true);
  const down = off.fake.calls.find((c) => c.method === 'thread/resume')!;
  assert.equal(down.params.permissions, 'hand');
  assert.equal(down.params.sandbox, undefined);
  off.store.close();

  const old = setup();
  old.guard.set('userTaskAccess', 'open', 'user');
  old.store.insertHand(hand('hand-self', { worktree: join(old.dir, 'sx', 'sx-self'), access: 'open', origin: 'self' }));
  await old.hm.reconcile(true);
  assert.equal(old.fake.calls.find((c) => c.method === 'thread/resume')!.params.permissions, 'hand', '项目主动派的手，口子开着也不放');
  old.store.close();
});

test('userTaskAccess 只认用户设的：config.toml 里写了不算，库里的坏值退回默认', () => {
  const store = new Store(join(tmp('hand-access-guard'), 's.sqlite'));
  assert.equal(new Guard(store, { userTaskAccess: 'open' }).values().userTaskAccess, 'default');
  const guard = new Guard(store);
  store.setGuard('userTaskAccess', JSON.stringify('weird'));
  assert.equal(guard.values().userTaskAccess, 'default');
  guard.set('userTaskAccess', 'open', 'user');
  assert.equal(guard.values().userTaskAccess, 'open');
  store.close();
});

test('用户改守卫时核对取值；心智申请改 userTaskAccess 直接被拒', async () => {
  const store = new Store(join(tmp('hand-access-set'), 's.sqlite'));
  const guard = new Guard(store);
  const deps = { guard, bus: new SignalBus() } as never;
  const bad = applyGuardSet(deps, { id: 'r1', values: { userTaskAccess: 'bogus' }, note: '' } as never);
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /default 或 open/);
  assert.equal(guard.values().userTaskAccess, 'default');
  const good = applyGuardSet(deps, { id: 'r2', values: { userTaskAccess: 'open' }, note: '' } as never);
  assert.equal(good.ok, true);
  assert.equal(guard.values().userTaskAccess, 'open');
  const r = await requestGuardChange.handle({ key: 'userTaskAccess', value: '"open"', why: 'x' }, {} as never);
  assert.equal((r as { ok: boolean }).ok, false);
  assert.match(rejected(r), /你申请不了/);
  store.close();
});

test('threadAccess：默认档给命名权限档，不设限给 danger-full-access 且不带 permissions', () => {
  const base = { base: ':workspace' as const, writeRoots: [], denyPaths: ['/x'], network: true, envExclude: ['*_TOKEN'] };
  const def = threadAccess(base);
  assert.equal(def.permissions, 'hand');
  assert.equal(def.sandbox, undefined);
  assert.equal(def.config['permissions.hand.extends'], ':workspace');
  const full = threadAccess({ ...base, full: true });
  assert.equal(full.sandbox, 'danger-full-access');
  assert.equal(full.permissions, undefined);
  assert.deepEqual(full.config, { 'shell_environment_policy.exclude': ['*_TOKEN'] });
  const ra = threadAccess({ ...base, readAllow: ['/x/secret/ok.txt'] });
  assert.equal((ra.config['permissions.hand.filesystem'] as Record<string, string>)['/x/secret/ok.txt'], 'read', '线程配置里禁读目录内的文件单独可读');
  const flags = permissionFlags({ ...base, readAllow: ['/x/secret/ok.txt'] });
  assert.ok(flags.some((f) => f.includes('ok.txt') && f.includes('read')), '命令行参数里也有 read');
});

test('dispatch_hand 工具：access 原样传给 dispatch，不写或写别的都是 default', async () => {
  let got: Record<string, unknown> = {};
  const ctx = { hands: { dispatch: async (i: Record<string, unknown>) => { got = i; return { ok: true, handId: 'h' }; } }, store: { getGoal: () => null }, wakeId: 'wake-1' } as never;
  await dispatchHand.handle({ what: 'x', why: 'y', isolation: 'scratch', access: 'open' }, ctx);
  assert.equal(got.access, 'open');
  await dispatchHand.handle({ what: 'x', why: 'y', isolation: 'scratch' }, ctx);
  assert.equal(got.access, 'default');
  await dispatchHand.handle({ what: 'x', why: 'y', isolation: 'scratch', access: null }, ctx);
  assert.equal(got.access, 'default');
});

test('醒着时 tell 递进当前唤醒：这句话驱动的 turn 里 dispatch(access=open) 派得出去', async () => {
  const { store, hm, chief, wakeInput } = setupChief();
  const wakeId = await chief.wake(wakeInput({ cruise: true }, ['巡航']));
  const selfTurn = store.getWake(wakeId)!.turnId!;
  const rejectedBefore = await callTool(chief, selfTurn, 'dispatch_hand', dispatchOpen);
  assert.equal(rejectedBefore.ok, false, '巡航那个 turn 里还是按项目主动算');
  assert.match(String(rejectedBefore.rejected), /不是用户主动/);

  await chief.wake(wakeInput({ userInitiated: true, urgent: true }, ['用户说了一句话：派只手实机验证', '用户在终端里等这次唤醒的结果']));
  const toldTurn = 'turn-2';
  const told = await callTool(chief, toldTurn, 'dispatch_hand', dispatchOpen);
  assert.equal(told.ok, true, String(told.rejected));
  const handId = String(told.handId);
  const h = store.getHand(handId)!;
  assert.equal(h.wakeId, wakeId, '还是同一次唤醒');
  assert.equal(h.origin, 'user');
  assert.equal(h.access, 'open');
  await until(() => store.getHand(handId)!.state === 'working');
  store.close();
});

test('只是巡航、没有 tell：同一个唤醒里 access=open 仍被拒', async () => {
  const { store, chief, wakeInput } = setupChief();
  const wakeId = await chief.wake(wakeInput({ cruise: true }, ['巡航']));
  const r = await callTool(chief, store.getWake(wakeId)!.turnId!, 'dispatch_hand', dispatchOpen);
  assert.equal(r.ok, false);
  assert.match(String(r.rejected), /不是用户主动/);
  assert.equal(store.listHands().length, 0);
  store.close();
});

test('一次 tell 只放开它自己那个 turn：同一唤醒里后到的巡航 turn 再派仍被拒', async () => {
  const { store, hm, chief, wakeInput } = setupChief();
  const wakeId = await chief.wake(wakeInput({ cruise: true }, ['巡航']));
  await chief.wake(wakeInput({ userInitiated: true, urgent: true }, ['用户说了一句话：看一下 CI']));
  const told = await callTool(chief, 'turn-2', 'dispatch_hand', { ...dispatchOpen, isolation: 'read_only', repo: null, dir: null });
  assert.equal(told.ok, true, String(told.rejected));
  await chief.wake(wakeInput({ cruise: true }, ['手 hand-1 finished']));
  const later = await callTool(chief, 'turn-3', 'dispatch_hand', dispatchOpen);
  assert.equal(later.ok, false, '后到的项目自发 turn 不能接着用 tell 的口子');
  assert.match(String(later.rejected), /不是用户主动/);
  assert.equal(store.listHands().length, 1);
  store.close();
});
