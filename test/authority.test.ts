import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Inbox } from '../src/daemon/inbox.ts';
import type { InboxDeps } from '../src/daemon/inbox.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { ensureStoreDefaults, DEFAULT_GOAL_ID } from '../src/daemon/init.ts';
import { requireLevel, observeOnly, downgrade, levelFor } from '../src/daemon/record.ts';
import { applyGoalPatch } from '../src/daemon/reactions.ts';
import { dispatchToolCall } from '../src/daemon/tools/index.ts';
import { Memory } from '../src/daemon/memory.ts';
import { DEFAULT_GUARD, type InboxItem } from '../src/shared/types.ts';
import type { ToolContext } from '../src/daemon/tools/types.ts';

// 测试用执行器：shell 直接本机跑
const EXEC = { shell: async (cwd: string, cmd: string) => { const { execFileSync } = await import('node:child_process'); try { const stdout = execFileSync('/bin/zsh', ['-c', cmd], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); return { exitCode: 0, stdout, stderr: '', durationMs: 1, timedOut: false }; } catch (e) { const err = e as { status?: number; stdout?: string; stderr?: string }; return { exitCode: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '', durationMs: 1, timedOut: false }; } } };

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'antevoro-auth-'));
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  return { dir, store, guard };
}

const hand = (id: string, extra: object = {}) => ({ id, goalId: DEFAULT_GOAL_ID, threadId: 't', state: 'finished' as const, what: 'w', why: 'y', isolation: 'worktree' as const, network: true, worktree: '/tmp/wt-x', branch: 'work/x', baseBranch: 'main', budgetTokens: null, tokensUsed: 0, startedAt: null, finishedAt: null, report: 'r', risk: null, changes: { modified: ['a.ts'], created: [], deleted: [], commits: [{ hash: 'abc', message: 'm' }] }, turnId: null, wakeId: null, disposed: false, repo: '/tmp/repo', verification: null, ...extra });

test('权威：L1 不能端 decide、不能派 worktree 手；全 L0 连 finding 都不发；降级在收件箱留说明', async () => {
  const { dir, store, guard } = fresh();
  const now = new Date().toISOString();
  assert.equal(requireLevel(store, null, 'files_code', 'L2', 'x'), null, '默认 L2 够');
  const notes = downgrade(store, DEFAULT_GOAL_ID, 'files_code', '测试', now);
  assert.deepEqual(notes, [`${DEFAULT_GOAL_ID} 的 files_code：L2 → L1`]);
  const note = store.listItems().find((i) => i.type === 'status' && /权威降级/.test(i.title));
  assert.ok(note && /goal authority goal-help files_code L2/.test(note.detail ?? ''), '留了恢复命令');
  assert.match(requireLevel(store, null, 'files_code', 'L2', '派手') ?? '', /至少 L2/);
  const inbox = new Inbox({ store, guard, attention: () => 'gap', workspace: new Workspace([dir]), stateDir: join(dir, 'state'), allowedHosts: [], log: () => {} });
  store.insertHand(hand('h1'));
  const r = await inbox.publish({ type: 'decide', title: 'x', detail: null, whyNow: 'w', nudge: 1, goalId: null, handId: 'h1', source: null, memoryIds: [] });
  assert.ok(!r.ok && /至少 L2/.test(r.rejected));
  // 工具层：worktree 手被拒，read_only 可以
  const ctx: ToolContext = { store, memory: new Memory(store, dir), guard: DEFAULT_GUARD, wakeId: 'w', now: () => new Date(), workspace: new Workspace([dir]), terminalAttached: false, toolCallCount: 0, asleep: false, hands: { dispatch: async () => ({ ok: true, handId: 'h' }), steer: async () => ({ ok: true }), stop: async () => ({ ok: true }), status: () => ({}), workingCount: () => 0, discard: () => {} } };
  const call = (tool: string, args: unknown) => dispatchToolCall({ threadId: 't', turnId: 'u', callId: 'c', namespace: null, tool, arguments: args as never }, ctx);
  const d1 = JSON.parse((await call('dispatch_hand', { what: 'w', why: 'y', isolation: 'worktree' })).contentItems[0]!.text);
  assert.equal(d1.ok, false); assert.match(d1.rejected, /read_only/);
  const d2 = JSON.parse((await call('dispatch_hand', { what: 'w', why: 'y', isolation: 'read_only' })).contentItems[0]!.text);
  assert.equal(d2.ok, true);
  // 全 L0
  const g = store.getGoal(DEFAULT_GOAL_ID)!;
  store.updateGoal(g.id, { authority: Object.fromEntries(Object.keys(g.authority).map((k) => [k, 'L0'])) as typeof g.authority });
  assert.equal(observeOnly(store, null), true);
  const f = await inbox.publish({ type: 'finding', title: 'f', detail: null, whyNow: 'w', nudge: 0, goalId: null, handId: null, source: 'chief', memoryIds: [] });
  assert.ok(!f.ok && /只能观察/.test(f.rejected));
  store.close();
});

test('用户手动调权威与归档：goal_patch 请求改账本、写 history、发 user.reacted；支付发布拒 L4', () => {
  const { store } = fresh();
  const bus = new SignalBus();
  const deps = { store, bus, guard: new Guard(store), executors: EXEC };
  const r = applyGoalPatch(deps, { kind: 'goal_patch', id: 'p1', goalId: DEFAULT_GOAL_ID, authority: { files_code: 'L4' }, state: null, note: '我信它' });
  assert.ok(r.ok, r.detail);
  assert.equal(levelFor(store, null, 'files_code').level, 'L4');
  assert.equal(store.getGoal(DEFAULT_GOAL_ID)!.history.at(-1)!.by, 'user');
  assert.equal(bus.drain()[0]?.type, 'user.reacted');
  assert.equal(applyGoalPatch(deps, { kind: 'goal_patch', id: 'p2', goalId: DEFAULT_GOAL_ID, authority: { payments_publishing: 'L4' }, state: null, note: '' }).ok, false);
  assert.equal(applyGoalPatch(deps, { kind: 'goal_patch', id: 'p3', goalId: DEFAULT_GOAL_ID, authority: { nope: 'L1' }, state: null, note: '' }).ok, false);
  assert.ok(applyGoalPatch(deps, { kind: 'goal_patch', id: 'p4', goalId: DEFAULT_GOAL_ID, authority: null, state: 'paused', note: '' }).ok);
  assert.equal(store.getGoal(DEFAULT_GOAL_ID)!.state, 'paused');
  store.close();
});

test('L4 自治：R1 的 decide 不问就落地，留一条带 undo 提示的 status；落地失败也留', async () => {
  const { dir, store, guard } = fresh();
  applyGoalPatch({ store, bus: new SignalBus(), guard, executors: EXEC }, { kind: 'goal_patch', id: 'p', goalId: DEFAULT_GOAL_ID, authority: { files_code: 'L4' }, state: null, note: '' });
  applyGoalPatch({ store, bus: new SignalBus(), guard, executors: EXEC }, { kind: 'goal_patch', id: 'ps', goalId: DEFAULT_GOAL_ID, authority: null, scope: { capability: 'files_code', scope: { paths: ['**'] } }, state: null, note: '' });
  const landed: string[] = [];
  const inbox = new Inbox({ store, guard, attention: () => 'gap', workspace: new Workspace([dir]), stateDir: join(dir, 'state'), allowedHosts: [], log: () => {}, autoLand: async (item: InboxItem) => { landed.push(item.id); return { ok: true, detail: '已落地（测试）' }; } });
  store.insertHand(hand('h2'));
  const r = await inbox.publish({ type: 'decide', title: '自动的', detail: null, whyNow: 'w', nudge: 1, goalId: null, handId: 'h2', source: null, memoryIds: [] });
  assert.ok(r.ok && (r as { auto_landed?: boolean }).auto_landed === true);
  assert.deepEqual(landed, [r.ok ? r.itemId : '']);
  const status = store.listItems().find((i) => i.type === 'status' && /L4 已自动落地/.test(i.title));
  assert.ok(status && /antevoro undo/.test(status.detail ?? '') && status.badges.includes('L4'));
  store.close();
});

test('升回 L2 不要战绩：降级后 update_goal(authority L2) 直接变成 decide；升 L3 要 5 次 Y', async () => {
  const { dir, store, guard } = fresh();
  const now = new Date().toISOString();
  downgrade(store, DEFAULT_GOAL_ID, 'files_code', '测试', now);
  const inbox = new Inbox({ store, guard, attention: () => 'gap', workspace: new Workspace([dir]), stateDir: join(dir, 'state'), allowedHosts: [], log: () => {} });
  const ctx: ToolContext = { store, memory: new Memory(store, dir), guard: DEFAULT_GUARD, wakeId: 'w', now: () => new Date(), workspace: new Workspace([dir]), terminalAttached: false, toolCallCount: 0, asleep: false, inbox };
  const call = (tool: string, args: unknown) => dispatchToolCall({ threadId: 't', turnId: 'u', callId: 'c', namespace: null, tool, arguments: args as never }, ctx);
  const r = JSON.parse((await call('update_goal', { id: DEFAULT_GOAL_ID, patch: { authority: { files_code: 'L2' } }, why: '用户点名要做' })).contentItems[0]!.text);
  assert.equal(r.ok, true, r.rejected);
  const item = store.getItem(r.item_id)!;
  assert.equal(item.type, 'decide');
  assert.deepEqual(JSON.parse(item.landing!).patch.authority.files_code, 'L2');
  // 用户 Y 之后生效
  const { applyReactions } = await import('../src/daemon/reactions.ts');
  await applyReactions({ store, bus: new SignalBus(), guard, executors: EXEC }, { kind: 'react', id: 'r', note: '', picks: [{ itemId: item.id, reaction: 'Y' }] });
  assert.equal(levelFor(store, null, 'files_code').level, 'L2');
  const r3 = JSON.parse((await call('update_goal', { id: DEFAULT_GOAL_ID, patch: { authority: { files_code: 'L3' } }, why: 'x' })).contentItems[0]!.text);
  assert.equal(r3.ok, true, 'L3 仍是逐个点头，提议不要战绩');
  await applyReactions({ store, bus: new SignalBus(), guard, executors: EXEC }, { kind: 'react', id: 'r3', note: '', picks: [{ itemId: r3.item_id, reaction: 'Y' }] });
  const r4 = JSON.parse((await call('update_goal', { id: DEFAULT_GOAL_ID, patch: { authority: { files_code: 'L4' } }, scope: { paths: ['docs/**'] }, why: 'x' })).contentItems[0]!.text);
  assert.equal(r4.ok, false); assert.match(r4.rejected, /要战绩/);
  store.close();
});

test('daemon 自己的配方能发 decide：改总目标状态、申请改守卫；chief 的 publish 不能自造内部配方', async () => {
  const { dir, store, guard } = fresh();
  const inbox = new Inbox({ store, guard, attention: () => 'gap', workspace: new Workspace([dir]), stateDir: join(dir, 'state'), allowedHosts: [], log: () => {} });
  const ctx: ToolContext = { store, memory: new Memory(store, dir), guard: DEFAULT_GUARD, wakeId: 'w', now: () => new Date(), workspace: new Workspace([dir]), terminalAttached: false, toolCallCount: 0, asleep: false, inbox };
  const call = (tool: string, args: unknown) => dispatchToolCall({ threadId: 't', turnId: 'u', callId: 'c', namespace: null, tool, arguments: args as never }, ctx);
  const g = JSON.parse((await call('update_goal', { id: DEFAULT_GOAL_ID, patch: { state: 'archived' }, why: 'x' })).contentItems[0]!.text);
  assert.equal(g.ok, true, g.rejected);
  assert.equal(JSON.parse(store.getItem(g.item_id)!.landing!).kind, 'goal.patch');
  const k = JSON.parse((await call('request_guard_change', { key: 'maxChiefWakesPerHour', value: '6', why: 'x' })).contentItems[0]!.text);
  assert.equal(k.ok, true, k.rejected);
  assert.equal(JSON.parse(store.getItem(k.item_id)!.landing!).kind, 'guard.set');
  const bad = JSON.parse((await call('publish', { type: 'decide', title: 't', why_now: 'w', nudge: 0, landing: '{"kind":"guard.set"}' })).contentItems[0]!.text);
  assert.equal(bad.ok, false, 'publish 的 schema 不接受 landing');
  store.close();
});

test('总目标升权限，服务于它的小目标跟着升到总目标的最低值；已归档的不动', () => {
  const { store, guard } = fresh();
  const now = new Date().toISOString();
  downgrade(store, DEFAULT_GOAL_ID, 'files_code', 't', now);
  const small = (id: string, state: 'trial' | 'archived') => store.insertGoal({ id, kind: 'small', by: 'chief', statement: id, hypothesis: 'h', serves: [DEFAULT_GOAL_ID], tags: [], dependsOn: [], roots: [], state, priority: 50, budgetTokens: 1, authority: { ...store.getGoal(DEFAULT_GOAL_ID)!.authority }, record: { Y: 0, N: 0, E: 0, undo: 0, adversaryReject: 0, ignored: 0 }, history: [], createdAt: now, trialUntil: null, lastReportAt: null, lastAcceptedAt: null, note: null });
  small('s1', 'trial'); small('s2', 'archived');
  assert.equal(store.getGoal('s1')!.authority.files_code, 'L1');
  const r = applyGoalPatch({ store, bus: new SignalBus(), guard, executors: EXEC }, { kind: 'goal_patch', id: 'p', goalId: DEFAULT_GOAL_ID, authority: { files_code: 'L2' }, state: null, note: '' });
  assert.ok(r.ok && /小目标 s1/.test(r.detail), r.detail);
  assert.equal(store.getGoal('s1')!.authority.files_code, 'L2');
  assert.equal(store.getGoal('s2')!.authority.files_code, 'L1', '归档的不动');
  assert.equal(store.getGoal('s1')!.history.at(-1)!.by, 'system');
  store.close();
});
