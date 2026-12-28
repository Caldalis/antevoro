import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Inbox } from '../src/daemon/inbox.ts';
import type { InboxDeps } from '../src/daemon/inbox.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { ensureStoreDefaults, DEFAULT_GOAL_ID } from '../src/daemon/init.ts';
import { observeOnly, downgrade, levelFor, grantOnNod, ceilingBlocks, levelNeeded } from '../src/daemon/record.ts';
import { applyGoalPatch, applyReactions } from '../src/daemon/reactions.ts';
import { dispatchToolCall } from '../src/daemon/tools/index.ts';
import { Memory } from '../src/daemon/memory.ts';
import { DEFAULT_GUARD, type InboxItem } from '../src/shared/types.ts';
import { getTextContent } from './support/tool-response.ts';
import type { ToolContext } from '../src/daemon/tools/types.ts';

// 测试用执行器：shell 直接本机跑
const EXEC = { shell: async (cwd: string, cmd: string) => { const { execFileSync } = await import('node:child_process'); try { const stdout = execFileSync('/bin/zsh', ['-c', cmd], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); return { exitCode: 0, stdout, stderr: '', durationMs: 1, timedOut: false }; } catch (e) { const err = e as { status?: number; stdout?: string; stderr?: string }; return { exitCode: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '', durationMs: 1, timedOut: false }; } } };

function fresh() {
  const dir = tmp('auth');
  const store = new Store(join(dir, 'store.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  return { dir, store, guard };
}

const hand = (id: string, extra: object = {}) => ({ id, goalId: DEFAULT_GOAL_ID, threadId: 't', state: 'finished' as const, what: 'w', why: 'y', isolation: 'worktree' as const, network: true, worktree: '/tmp/wt-x', branch: 'work/x', baseBranch: 'main', budgetTokens: null, tokensUsed: 0, startedAt: null, finishedAt: null, report: 'r', risk: null, changes: { modified: ['a.ts'], created: [], deleted: [], commits: [{ hash: 'abc', message: 'm' }] }, turnId: null, wakeId: null, disposed: false, repo: '/tmp/repo', verification: null, ...extra });

test('点头就是授权：等级不够的 Y 照样落地、等级跟着升；E 不降级；准备与发现从不看等级；只有从 L4 降下来才在收件箱留说明', async () => {
  const { dir, store, guard } = fresh();
  const now = new Date().toISOString();
  const deps = { store, bus: new SignalBus(), guard, executors: EXEC };
  assert.equal(levelNeeded('R1'), 'L2'); assert.equal(levelNeeded('R2'), 'L3'); assert.equal(levelNeeded('R3'), 'L3');
  assert.deepEqual(downgrade(store, DEFAULT_GOAL_ID, 'terminal', '测试', now), [`${DEFAULT_GOAL_ID} 的 terminal：L2 → L1`]);
  assert.equal(store.listItems().filter((i) => i.type === 'status').length, 0, '不是从 L4 降下来的不占收件箱：用户什么都不用做');
  const reviewed: string[] = [];
  const adversary = { review: async (e: { title: string }) => { reviewed.push(e.title); return { ok: true as const, verdict: { verdict: 'approve' as const, reasons: ['没找到反例'], checked: [], unverifiable: [], model: 'fake', durationMs: 1 } }; } };
  const inbox = new Inbox({ store, guard, attention: () => 'gap', workspace: new Workspace([dir]), stateDir: join(dir, 'state'), allowedHosts: [], log: () => {}, adversary: adversary as never });
  guard.set('adversaryR2Rate', 0);
  const shell = (title: string) => ({ type: 'decide' as const, title, detail: null, whyNow: 'w', nudge: 1, goalId: null, handId: null, source: null, memoryIds: [], action: { kind: 'shell' as const, cwd: dir, cmd: 'true', undo_cmd: 'true' } });
  // terminal 是 L1，R2 要 L3：照样端得出来，但先过对手（这个目标第一次做这类动作，或上次出过事）
  const p = await inbox.publish(shell('第一条命令'));
  assert.ok(p.ok, (p as { rejected?: string }).rejected ?? '');
  assert.deepEqual(reviewed, ['第一条命令'], '等级不够的动作端出来之前必过对手，不看抽检比例');
  assert.match(store.getItem(p.ok ? p.itemId : '')!.detail ?? '', /第一次要做这类动作/);
  const y = await applyReactions(deps, { kind: 'react', id: 'r1', note: '', picks: [{ itemId: p.ok ? p.itemId : '', reaction: 'Y' }] });
  assert.ok(y[0]!.ok, y[0]!.detail);
  assert.match(y[0]!.detail, /你点了头，等级跟着升：goal-help 的 terminal：L1 → L3/);
  const g = store.getGoal(DEFAULT_GOAL_ID)!;
  assert.equal(g.authority.terminal, 'L3');
  assert.equal(g.history.at(-1)!.by, 'user', '点头升的等级记在变更史里，算用户的');
  // 等级够了：同类动作回到抽检（这里比例是 0），不再每次过对手
  const p2 = await inbox.publish(shell('第二条命令'));
  assert.ok(p2.ok); assert.deepEqual(reviewed, ['第一条命令']);
  // E 是接手：记战绩，不动等级；之后的 Y 照常
  const e = await applyReactions(deps, { kind: 'react', id: 'r2', note: '', picks: [{ itemId: p2.ok ? p2.itemId : '', reaction: 'E' }] });
  assert.ok(e[0]!.ok && !/降级/.test(e[0]!.detail), e[0]!.detail);
  assert.equal(store.getGoal(DEFAULT_GOAL_ID)!.authority.terminal, 'L3', 'E 不降级');
  assert.equal(store.getGoal(DEFAULT_GOAL_ID)!.record.E, 1);
  // 准备与发现从不看等级：全 L0 也能派手、能发发现
  const ctx: ToolContext = { store, memory: new Memory(store, dir), guard: guard.values(), wakeId: 'w', now: () => new Date(), workspace: new Workspace([dir]), terminalAttached: false, toolCallCount: 0, asleep: false, hands: { dispatch: async () => ({ ok: true, handId: 'h' }), steer: async () => ({ ok: true }), stop: async () => ({ ok: true }), status: () => ({}), workingCount: () => 0, discard: () => {} } };
  const call = (tool: string, args: unknown) => dispatchToolCall({ threadId: 't', turnId: 'u', callId: 'c', namespace: null, tool, arguments: args as never }, ctx);
  store.updateGoal(g.id, { authority: Object.fromEntries(Object.keys(g.authority).map((k) => [k, 'L0'])) as typeof g.authority });
  assert.equal(observeOnly(store, null), true);
  assert.equal(JSON.parse(getTextContent((await call('dispatch_hand', { what: 'w', why: 'y', isolation: 'worktree' })).contentItems)).ok, true);
  const f = await inbox.publish({ type: 'finding', title: 'f', detail: null, whyNow: 'w', nudge: 0, goalId: null, handId: null, source: 'chief', memoryIds: [] });
  assert.ok(f.ok);
  // 从 L4 降下来是收回"不问就做"：这一条要让用户知道，并给出恢复命令
  store.updateGoal(g.id, { authority: { ...store.getGoal(g.id)!.authority, files_code: 'L4' } });
  assert.deepEqual(downgrade(store, DEFAULT_GOAL_ID, 'files_code', '用户撤销了一次', now), [`${DEFAULT_GOAL_ID} 的 files_code：L4 → L3（不问就做收回了）`]);
  const note = store.listItems().find((i) => i.type === 'status' && /不问就做收回了/.test(i.title));
  assert.ok(note && /goal authority goal-help files_code L4/.test(note.detail ?? ''), '留了恢复命令');
  // grantOnNod：已经够的不动；小目标点头，它服务的总目标一起升
  assert.deepEqual(grantOnNod(store, DEFAULT_GOAL_ID, 'files_code', 'L2', 'x', now), []);
  store.insertGoal({ id: 's1', kind: 'small', by: 'chief', statement: 's', hypothesis: 'h', serves: [DEFAULT_GOAL_ID], tags: [], dependsOn: [], roots: [], state: 'trial', priority: 50, budgetTokens: 1, authority: { ...store.getGoal(DEFAULT_GOAL_ID)!.authority }, record: { Y: 0, N: 0, E: 0, undo: 0, adversaryReject: 0, ignored: 0 }, history: [], createdAt: now, trialUntil: null, lastReportAt: null, lastAcceptedAt: null, note: null });
  assert.deepEqual(grantOnNod(store, 's1', 'git', 'L3', 'x', now), ['s1 的 git：L0 → L3', `${DEFAULT_GOAL_ID} 的 git：L0 → L3`]);
  store.close();
});

test('阶段门是唯一能拦住点头的等级：上限压着时 Y 不落地并写明怎么解除，解除后同一条再点就落地', async () => {
  const { dir, store, guard } = fresh();
  const { applyReactions, applyGuardSet } = await import('../src/daemon/reactions.ts');
  const deps = { store, bus: new SignalBus(), guard, executors: EXEC };
  const inbox = new Inbox({ store, guard, attention: () => 'gap', workspace: new Workspace([dir]), stateDir: join(dir, 'state'), allowedHosts: [], log: () => {} });
  guard.set('adversaryR2Rate', 0);
  const p = await inbox.publish({ type: 'decide', title: '跑命令', detail: null, whyNow: 'w', nudge: 1, goalId: null, handId: null, source: null, memoryIds: [], action: { kind: 'shell', cwd: dir, cmd: 'true', undo_cmd: 'true' } });
  assert.ok(p.ok);
  const id = p.ok ? p.itemId : '';
  applyGuardSet(deps, { kind: 'guard_set', id: 'g', values: { authorityCeiling: 'L2' }, note: '' });
  assert.equal(ceilingBlocks(guard.values(), 'L3')?.level, 'L2'); assert.equal(ceilingBlocks(guard.values(), 'L2'), null);
  const blocked = await applyReactions(deps, { kind: 'react', id: 'r1', note: '', picks: [{ itemId: id, reaction: 'Y' }] });
  assert.ok(!blocked[0]!.ok && /阶段门/.test(blocked[0]!.detail) && /guard ceiling off/.test(blocked[0]!.detail), blocked[0]!.detail);
  assert.equal(store.getItem(id)!.status, 'published', '条目还开着');
  assert.equal(store.getGoal(DEFAULT_GOAL_ID)!.authority.terminal, 'L2', '没落地就不升');
  inbox.renderBadge();
  const { Queries } = await import('../src/desktop/bridge/queries.ts');
  const { createRequire } = await import('node:module');
  const { buildTraySpec } = createRequire(import.meta.url)('../src/desktop/shell/tray.cjs') as { buildTraySpec(s: unknown, o?: { lang?: 'en' | 'zh' }): { items: Array<{ label?: string; submenu?: Array<{ label?: string; action?: { type: string; reaction?: string } }> }> } };
  const trayState = new Queries(dir, () => 'en').trayState(true);
  assert.equal(trayState.items[0]?.gatedBy, 'L2');
  const sub = buildTraySpec(trayState, { lang: 'en' }).items.find((x) => x.submenu)?.submenu ?? [];
  assert.ok(sub.some((x) => /Capped by authority ceiling L2/.test(x.label ?? '')));
  assert.ok(!sub.some((x) => x.action?.type === 'react' && x.action.reaction === 'Y'), '阶段门压着的动作，菜单里不给一个必然失败的按钮');
  applyGuardSet(deps, { kind: 'guard_set', id: 'g2', values: { authorityCeiling: '' }, note: '' });
  const ok = await applyReactions(deps, { kind: 'react', id: 'r2', note: '', picks: [{ itemId: id, reaction: 'Y' }] });
  assert.ok(ok[0]!.ok, ok[0]!.detail);
  assert.equal(store.getGoal(DEFAULT_GOAL_ID)!.authority.terminal, 'L3');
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

test('L2、L3 不用申请：update_goal(authority) 只收 L4，要战绩、要这类能力已被点过头、要范围', async () => {
  const { dir, store, guard } = fresh();
  const now = new Date().toISOString();
  const inbox = new Inbox({ store, guard, attention: () => 'gap', workspace: new Workspace([dir]), stateDir: join(dir, 'state'), allowedHosts: [], log: () => {} });
  const ctx: ToolContext = { store, memory: new Memory(store, dir), guard: DEFAULT_GUARD, wakeId: 'w', now: () => new Date(), workspace: new Workspace([dir]), terminalAttached: false, toolCallCount: 0, asleep: false, inbox };
  const getText = async (p: Promise<any>) => (await p).contentItems.find((item: any): item is { type: 'inputText'; text: string } => item.type === 'inputText')!.text;
  const call = async (tool: string, args: unknown) => JSON.parse(await getText(dispatchToolCall({ threadId: 't', turnId: 'u', callId: 'c', namespace: null, tool, arguments: args as never }, ctx)));
  for (const lvl of ['L2', 'L3']) {
    const r = await call('update_goal', { id: DEFAULT_GOAL_ID, patch: { authority: { git: lvl } }, why: '用户点名要推送' });
    assert.equal(r.ok, false); assert.match(r.rejected, /不用申请.*直接 publish 成 decide/);
  }
  assert.equal(store.listItems().length, 0, '不产生一条只为了升权限的点头');
  const early = await call('update_goal', { id: DEFAULT_GOAL_ID, patch: { authority: { files_code: 'L4' } }, scope: { paths: ['docs/**'] }, why: 'x' });
  assert.equal(early.ok, false); assert.match(early.rejected, /要战绩/);
  for (let k = 0; k < 5; k++) store.insertItem({ id: `d${k}`, type: 'decide', goalId: DEFAULT_GOAL_ID, reportId: null, handId: null, status: 'reacted', title: `d${k}`, detail: null, source: null, badges: [], rLevel: 'R1', capability: 'files_code', options: null, whyNow: 'w', nudge: 1, landing: null, undo: null, createdAt: now, publishedAt: now, reaction: 'Y', reactedAt: new Date(Date.now() + k).toISOString(), undoneAt: null });
  downgrade(store, DEFAULT_GOAL_ID, 'git', '测试', now);
  const cold = await call('update_goal', { id: DEFAULT_GOAL_ID, patch: { authority: { git: 'L4' } }, scope: { branches: ['work/*'] }, why: 'x' });
  assert.equal(cold.ok, false); assert.match(cold.rejected, /还没被用户点过头，或上次出过事/);
  const noScope = await call('update_goal', { id: DEFAULT_GOAL_ID, patch: { authority: { files_code: 'L4' } }, why: 'x' });
  assert.equal(noScope.ok, false);
  const ok = await call('update_goal', { id: DEFAULT_GOAL_ID, patch: { authority: { files_code: 'L4' } }, scope: { paths: ['docs/**'] }, why: '文档类改动连着五次都被接受' });
  assert.equal(ok.ok, true, ok.rejected);
  const item = store.getItem(ok.item_id)!;
  assert.equal(item.type, 'decide'); assert.match(item.title, /不问就做/);
  assert.equal(JSON.parse(item.landing!).patch.authority.files_code, 'L4', '从 L2 直接提议 L4，不必先到 L3');
  const { applyReactions } = await import('../src/daemon/reactions.ts');
  await applyReactions({ store, bus: new SignalBus(), guard, executors: EXEC }, { kind: 'react', id: 'r', note: '', picks: [{ itemId: item.id, reaction: 'Y' }] });
  assert.equal(levelFor(store, null, 'files_code').level, 'L4');
  store.close();
});

test('daemon 自己的配方能发 decide：改总目标状态、申请改守卫；chief 的 publish 不能自造内部配方', async () => {
  const { dir, store, guard } = fresh();
  const inbox = new Inbox({ store, guard, attention: () => 'gap', workspace: new Workspace([dir]), stateDir: join(dir, 'state'), allowedHosts: [], log: () => {} });
  const ctx: ToolContext = { store, memory: new Memory(store, dir), guard: DEFAULT_GUARD, wakeId: 'w', now: () => new Date(), workspace: new Workspace([dir]), terminalAttached: false, toolCallCount: 0, asleep: false, inbox };
  const call = (tool: string, args: unknown) => dispatchToolCall({ threadId: 't', turnId: 'u', callId: 'c', namespace: null, tool, arguments: args as never }, ctx);
  const g = JSON.parse(getTextContent((await call('update_goal', { id: DEFAULT_GOAL_ID, patch: { state: 'archived' }, why: 'x' })).contentItems));
  assert.equal(g.ok, true, g.rejected);
  assert.equal(JSON.parse(store.getItem(g.item_id)!.landing!).kind, 'goal.patch');
  const k = JSON.parse(getTextContent((await call('request_guard_change', { key: 'maxChiefWakesPerHour', value: '6', why: 'x' })).contentItems));
  assert.equal(k.ok, true, k.rejected);
  assert.equal(JSON.parse(store.getItem(k.item_id)!.landing!).kind, 'guard.set');
  const bad = JSON.parse(getTextContent((await call('publish', { type: 'decide', title: 't', why_now: 'w', nudge: 0, landing: '{"kind":"guard.set"}' })).contentItems));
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

test('总目标降了，服务于它的小目标一起压下来：你调低、出事自动降都算；升的时候只带动升的那一类', () => {
  const { store, guard } = fresh();
  const now = new Date().toISOString();
  const top = store.getGoal(DEFAULT_GOAL_ID)!;
  for (const [id, state] of [['s1', 'trial'], ['s2', 'archived']] as const) store.insertGoal({ ...top, id, kind: 'small', by: 'chief', statement: id, hypothesis: 'h', serves: [DEFAULT_GOAL_ID], state, history: [], trialUntil: now });
  const set = (goalId: string, authority: Record<string, string>) => applyGoalPatch({ store, bus: new SignalBus(), guard, executors: EXEC }, { kind: 'goal_patch', id: 'p', goalId, authority, state: null, note: '' });
  const level = (id: string, cap: 'files_code' | 'terminal' | 'git') => levelFor(store, id, cap).level;

  set(DEFAULT_GOAL_ID, { files_code: 'L4' });
  assert.equal(level('s1', 'files_code'), 'L4');
  set('s1', { terminal: 'L1' });
  assert.match(set(DEFAULT_GOAL_ID, { git: 'L3' }).detail, /小目标 s1：git L2 → L3$/);
  assert.equal(level('s1', 'terminal'), 'L1', '单独压低过的，不被别的能力的升级抬回去');

  const notes = downgrade(store, DEFAULT_GOAL_ID, 'files_code', '一次撤销', now);
  assert.equal(notes.length, 2, notes.join('；'));
  assert.equal(level('s1', 'files_code'), 'L3', '总目标的不问就做收回了，小目标不能还在不问就做');
  store.updateGoal('s2', { authority: { ...top.authority, files_code: 'L4' } });
  assert.match(set(DEFAULT_GOAL_ID, { files_code: 'L1' }).detail, /小目标 s1：files_code L3 → L1/);
  assert.deepEqual([level('s1', 'files_code'), level('s2', 'files_code')], ['L1', 'L1'], '归档的也压：重新打开时不带着旧等级回来');
  assert.deepEqual(store.getGoal('s1')!.history.at(-1)!.patch, { authority: { files_code: 'L1' } });
  store.close();
});

function tools() {
  const w = fresh();
  const inbox = new Inbox({ store: w.store, guard: w.guard, attention: () => 'gap', workspace: new Workspace([w.dir]), stateDir: join(w.dir, 'state'), allowedHosts: [], log: () => {} });
  const ctx: ToolContext = { store: w.store, memory: new Memory(w.store, w.dir), guard: DEFAULT_GUARD, wakeId: 'w', now: () => new Date(), workspace: new Workspace([w.dir]), terminalAttached: false, toolCallCount: 0, asleep: false, inbox };
  const call = async (tool: string, args: unknown) => JSON.parse(getTextContent((await dispatchToolCall({ threadId: 't', turnId: 'u', callId: 'c', namespace: null, tool, arguments: args as never }, ctx)).contentItems));
  const react = (itemId: string, reaction: string) => applyReactions({ store: w.store, bus: new SignalBus(), guard: w.guard, executors: EXEC }, { kind: 'react', id: 'r', note: '', picks: [{ itemId, reaction }] }).then((o) => o[0]!);
  return { ...w, inbox, call, react };
}
const NULLS = { state: null, statement: null, hypothesis: null, serves: null, priority: null, roots: null, authority: null };

test('update_goal 改挂到别的总目标：等级压到不高于新的那个；不能一个都不挂', async () => {
  const { store, call } = tools();
  const top = store.getGoal(DEFAULT_GOAL_ID)!;
  store.updateGoal(DEFAULT_GOAL_ID, { authority: { ...top.authority, files_code: 'L4' } });
  store.insertGoal({ ...top, id: 'other', by: 'user', statement: '另一件事' });
  const made = await call('propose_goal', { kind: 'small', statement: '补测试', hypothesis: 'h', serves: [DEFAULT_GOAL_ID], why: 'x' });
  assert.equal(levelFor(store, made.goal_id, 'files_code').level, 'L4');
  assert.match((await call('update_goal', { id: made.goal_id, patch: { ...NULLS, serves: [] }, why: 'x' })).rejected, /至少一个 top/);
  assert.equal((await call('update_goal', { id: made.goal_id, patch: { ...NULLS, serves: ['other'] }, why: '其实是那件事' })).ok, true);
  assert.equal(levelFor(store, made.goal_id, 'files_code').level, 'L2', '你在那个总目标上没点过这个头');
  assert.equal(levelFor(store, made.goal_id, 'git').level, 'L2');
  store.close();
});

test('update_goal：可选字段给 null 等于没给——小目标照改不崩，总目标不会端出"改成 null"的决定', async () => {
  const { store, call, react } = tools();
  const made = await call('propose_goal', { kind: 'small', statement: '补测试', hypothesis: '测试多了他更敢点头', serves: [DEFAULT_GOAL_ID], tags: null, roots: null, why: 'x' });
  assert.ok(made.ok, made.rejected);
  const r = await call('update_goal', { id: made.goal_id, patch: { ...NULLS, state: 'paused' }, scope: null, why: '先放一放' });
  assert.equal(r.ok, true, r.rejected);
  assert.deepEqual(r.applied, { state: 'paused' });
  assert.equal(store.getGoal(made.goal_id)!.statement, '补测试');

  const before = store.listItems().length;
  const top = await call('update_goal', { id: DEFAULT_GOAL_ID, patch: { ...NULLS, priority: 3 }, why: '往前排' });
  assert.equal(top.ok, true, top.rejected);
  assert.equal(store.getGoal(DEFAULT_GOAL_ID)!.priority, 3);
  assert.equal(store.listItems().length, before, '只改优先级，不用问用户');
  assert.match((await call('update_goal', { id: DEFAULT_GOAL_ID, patch: NULLS, why: 'x' })).rejected, /patch 为空/);

  // 修之前端出去、还躺在收件箱里的那种：点头不能把 null 写进必填列
  const ask = await call('update_goal', { id: DEFAULT_GOAL_ID, patch: { ...NULLS, state: 'done' }, why: '做完了' });
  store.updateItem(ask.item_id, { landing: JSON.stringify({ kind: 'goal.patch', goalId: DEFAULT_GOAL_ID, patch: { statement: null, state: 'done' } }) });
  assert.equal((await react(ask.item_id, 'Y')).ok, true);
  assert.equal(store.getGoal(DEFAULT_GOAL_ID)!.state, 'done');
  store.close();
});

test('升级提议只动它点名的那一类：等点头的几天里别的能力升过降过，都不被提议时的旧表盖回去', async () => {
  const { store, call, react } = tools();
  const now = new Date().toISOString();
  for (let k = 0; k < 5; k++) store.insertItem({ id: `d${k}`, type: 'decide', goalId: DEFAULT_GOAL_ID, reportId: null, handId: null, status: 'reacted', title: `d${k}`, detail: null, source: null, badges: [], rLevel: 'R1', capability: 'files_code', options: null, whyNow: 'w', nudge: 1, landing: null, undo: null, createdAt: now, publishedAt: now, reaction: 'Y', reactedAt: new Date(Date.now() + k).toISOString(), undoneAt: null });
  const before = { ...store.getGoal(DEFAULT_GOAL_ID)!.authority };
  const p = await call('update_goal', { id: DEFAULT_GOAL_ID, patch: { ...NULLS, authority: { files_code: 'L4' } }, scope: { paths: ['docs/**'] }, why: '连着五次' });
  assert.ok(p.ok, p.rejected);
  assert.deepEqual(JSON.parse(store.getItem(p.item_id)!.landing!).patch.authority, { files_code: 'L4' }, '提议里只写它要升的');

  downgrade(store, DEFAULT_GOAL_ID, 'git', '一次撤销', now);                               // L2 → L1
  grantOnNod(store, DEFAULT_GOAL_ID, 'terminal', 'L3', '用户对一条命令点了头', now);        // L2 → L3
  assert.equal((await react(p.item_id, 'Y')).ok, true);
  const pick = () => { const a = store.getGoal(DEFAULT_GOAL_ID)!.authority; return [a.files_code, a.git, a.terminal]; };
  assert.deepEqual(pick(), ['L4', 'L1', 'L3']);
  assert.deepEqual(store.getGoal(DEFAULT_GOAL_ID)!.scopes?.files_code?.paths, ['docs/**']);

  // 修之前端出去的条目存的是当时整张等级表：只认它给了范围的那一类
  store.updateGoal(DEFAULT_GOAL_ID, { authority: { ...store.getGoal(DEFAULT_GOAL_ID)!.authority, files_code: 'L2' } });
  store.updateItem(p.item_id, { status: 'published', reaction: null, reactedAt: null, landing: JSON.stringify({ kind: 'goal.patch', goalId: DEFAULT_GOAL_ID, patch: { authority: { ...before, files_code: 'L4' }, scopes: { files_code: { paths: ['docs/**'] } } } }) });
  assert.equal((await react(p.item_id, 'Y')).ok, true);
  assert.deepEqual(pick(), ['L4', 'L1', 'L3']);
  store.close();
});
