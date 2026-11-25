import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Inbox } from '../src/daemon/inbox.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { ensureStoreDefaults, DEFAULT_GOAL_ID } from '../src/daemon/init.ts';
import { ceilingAt, ceilingBlocks, levelFor } from '../src/daemon/record.ts';
import { applyGuardSet, landItem } from '../src/daemon/reactions.ts';
import { requestGuardChange } from '../src/daemon/tools/guard.ts';
import { renderDigest } from '../src/daemon/digest.ts';
import { ceilingAsOf } from '../src/daemon/replay/dryrun.ts';
import { DEFAULT_GUARD, type InboxItem } from '../src/shared/types.ts';
import type { ToolContext } from '../src/daemon/tools/types.ts';

// 权限模式（2026-11-25）：自动 / 全部放开（落地仍问） / 落地不问（危险）。
// 落地不问只拿掉"人点头"这一道：执行范围、对手复核、紧急停止、凭据与沙箱都还在，改心智自己的权限、守卫、工作区目录仍然问。

const EXEC = { shell: async () => ({ exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false }) };

function fresh() {
  const dir = tmp('trust');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  return { dir, store, guard, bus: new SignalBus() };
}

const hand = (id: string, extra: object = {}) => ({ id, goalId: DEFAULT_GOAL_ID, threadId: 't', state: 'finished' as const, what: 'w', why: 'y', isolation: 'worktree' as const, network: true, worktree: '/tmp/wt-x', branch: 'work/x', baseBranch: 'main', budgetTokens: null, tokensUsed: 0, startedAt: null, finishedAt: null, report: 'r', risk: null, changes: { modified: ['a.ts'], created: [], deleted: [], commits: [{ hash: 'abc', message: 'm' }] }, turnId: null, wakeId: null, disposed: false, repo: '/tmp/repo', verification: null, ...extra });

const decide = (id: string, over: Partial<InboxItem> = {}): InboxItem => ({
  id, type: 'decide', goalId: DEFAULT_GOAL_ID, reportId: null, handId: null, status: 'published',
  title: '跑命令', detail: null, source: 'chief', badges: ['R3'], rLevel: 'R3', capability: 'terminal', options: null, whyNow: 'w', nudge: 1,
  landing: JSON.stringify({ kind: 'shell', cwd: '/tmp', cmd: 'true', undoCmd: null, network: false, expect: null }), undo: null,
  createdAt: new Date().toISOString(), publishedAt: new Date().toISOString(), reaction: null, reactedAt: null, undoneAt: null, adversary: null, ...over,
});

test('权限模式：默认自动，只认三档；心智申请不了这个键', async () => {
  assert.equal(DEFAULT_GUARD.trustMode, 'auto');
  const { store, guard, bus } = fresh();
  const deps = { store, bus, guard, executors: EXEC };
  assert.equal(applyGuardSet(deps, { kind: 'guard_set', id: 'g1', values: { trustMode: 'yolo' }, note: '' }).ok, false);
  const r = applyGuardSet(deps, { kind: 'guard_set', id: 'g2', values: { trustMode: 'open' }, note: '试试' });
  assert.ok(r.ok, r.detail);
  assert.equal(guard.values().trustMode, 'open');
  assert.ok(store.listEpisodes({ kinds: ['system'] }).some((e) => e.meta.guardKey === 'trustMode' && e.meta.value === 'open' && e.meta.by === 'user'));
  const ctx = { store, guard: guard.values() } as unknown as ToolContext;
  const t = await requestGuardChange.handle({ key: 'trustMode', value: '"bypass"', why: '想试试' }, ctx);
  assert.equal(t.ok, false);
  assert.match(String(t.rejected), /用户自己/);
  store.close();
});

test('全部放开：权威上限暂停、等级回到目标自己的；就算目标已是 L4，也不自动落地', async () => {
  const { dir, store, guard, bus } = fresh();
  const now = new Date();
  guard.set('authorityCeiling', 'L1');
  assert.equal(ceilingAt(guard.values(), now)?.level, 'L1');
  assert.equal(levelFor(store, null, 'files_code', guard.values(), now).level, 'L1');
  guard.set('trustMode', 'open');
  assert.equal(ceilingAt(guard.values(), now), null, '上限暂停');
  assert.equal(ceilingBlocks(guard.values(), 'L3', now), null, '点头不再被上限拦住');
  assert.equal(levelFor(store, null, 'files_code', guard.values(), now).level, 'L2', '按目标自己的等级，不按上限截');
  const g = store.getGoal(DEFAULT_GOAL_ID)!;
  store.updateGoal(g.id, { authority: { ...g.authority, files_code: 'L4' }, scopes: { files_code: { repos: [], paths: ['**'], branches: [], commands: [], note: '' } } });
  store.insertHand(hand('h-open', { worktree: '/tmp/wt-open', branch: 'work/open' }));
  store.insertHand(hand('h-auto', { worktree: '/tmp/wt-auto', branch: 'work/auto' }));
  const calls: string[] = [];
  const autoLand = async (_i: InboxItem, _n: string, nod?: string) => { calls.push(nod ?? 'auto'); return { ok: true, detail: '已落地（测试）' }; };
  const inbox = new Inbox({ store, guard, attention: () => 'gap', workspace: new Workspace([dir]), stateDir: join(dir, 'state'), allowedHosts: [], log: () => {}, autoLand });
  const a = await inbox.publish({ type: 'decide', title: '全部放开不自动落地', detail: null, whyNow: 'w', nudge: 1, goalId: null, handId: 'h-open', source: null, memoryIds: [] });
  assert.ok(a.ok);
  assert.equal((a as { auto_landed?: boolean }).auto_landed, undefined);
  assert.deepEqual(calls, [], '全部放开：每一次落地仍要用户点头');
  guard.set('trustMode', 'auto');
  assert.equal(ceilingAt(guard.values(), now)?.level, 'L1', '切回自动档，上限的值还在，恢复生效');
  guard.set('authorityCeiling', '');
  const b = await inbox.publish({ type: 'decide', title: '自动档照旧', detail: null, whyNow: 'w', nudge: 1, goalId: null, handId: 'h-auto', source: null, memoryIds: [] });
  assert.ok(b.ok);
  assert.equal((b as { auto_landed?: boolean }).auto_landed, true);
  assert.deepEqual(calls, ['auto'], '自动档的 L4 还是老样子');
  store.close();
});

test('落地不问：会碰世界的动作直接落地、留状态并投到梯子；改配置的提议仍然问；停着不落地', async () => {
  const { dir, store, guard, bus } = fresh();
  guard.set('trustMode', 'bypass');
  let halted = false;
  const nods: string[] = [];
  const inbox = new Inbox({
    store, guard, attention: () => 'gap', workspace: new Workspace([dir]), stateDir: join(dir, 'state'), allowedHosts: [], log: () => {}, halted: () => halted,
    autoLand: async (item, now, nod) => { nods.push(nod ?? 'auto'); return landItem({ store, bus, guard, executors: EXEC, halted: () => halted }, item, now, nod); },
  });
  const shell = (title: string) => ({ type: 'decide' as const, title, detail: null, whyNow: 'w', nudge: 1, goalId: null, handId: null, source: null, memoryIds: [], action: { kind: 'shell' as const, cwd: dir, cmd: 'true', undo_cmd: 'true' } });
  const p = await inbox.publish(shell('跑个命令'));
  assert.ok(p.ok, (p as { rejected?: string }).rejected ?? '');
  assert.equal((p as { auto_landed?: boolean }).auto_landed, true);
  assert.deepEqual(nods, ['bypass']);
  const item = store.getItem(p.ok ? p.itemId : '')!;
  assert.equal(item.reaction, 'auto', '没有人点头：记成自动落地');
  assert.ok(item.badges.includes('落地不问'));
  const status = store.listItems().find((i) => i.type === 'status' && i.title.includes('落地不问'));
  assert.ok(status, '留了一条状态');
  assert.match(status!.title, /已自动落地/);
  assert.ok((status!.delivered ?? 0) >= 2, `状态投到了梯子上（${status!.delivered}）`);
  assert.match(status!.detail ?? '', /antevoro undo/);
  const q = await inbox.publish({ type: 'decide', title: '改守卫', detail: null, whyNow: 'w', nudge: 1, goalId: null, handId: null, source: null, memoryIds: [], landing: JSON.stringify({ kind: 'guard.set', key: 'dailyTokens', value: 123 }) });
  assert.ok(q.ok);
  assert.equal((q as { auto_landed?: boolean }).auto_landed, undefined);
  assert.equal(nods.length, 1, '改配置的提议没有自动落地');
  const qItem = store.getItem(q.ok ? q.itemId : '')!;
  assert.equal(qItem.status, 'published', '仍然等用户点头');
  assert.match(qItem.detail ?? '', /仍然要你点头/);
  halted = true;
  const h = await inbox.publish(shell('停着'));
  assert.ok(h.ok);
  assert.equal((h as { auto_landed?: boolean }).auto_landed, undefined);
  assert.equal(nods.length, 1, '紧急停止中不自动落地');
  store.close();
});

test('落地不问不经过等级：R3 也能落地；同样的条目在自动档留给用户', async () => {
  const { store, guard, bus } = fresh();
  guard.set('trustMode', 'bypass');
  const now = new Date().toISOString();
  const deps = { store, bus, guard, executors: EXEC, halted: () => false };
  store.insertItem(decide('i-bypass'));
  const r = await landItem(deps as never, store.getItem('i-bypass')!, now, 'bypass');
  assert.ok(r.ok, r.detail);
  assert.equal(store.getItem('i-bypass')!.reaction, 'auto');
  store.insertItem(decide('i-auto'));
  const r2 = await landItem(deps as never, store.getItem('i-auto')!, now, 'auto');
  assert.equal(r2.ok, false);
  assert.match(r2.detail, /至少 L3/);
  store.close();
});

test('落地不问也不抢键鼠：agent 动作用户在场就排队，离开后才跑', async () => {
  const { store, guard, bus } = fresh();
  guard.set('trustMode', 'bypass');
  const now = new Date().toISOString();
  const agentItem = (id: string): InboxItem => decide(id, { badges: ['R3', '落地不问'], capability: 'desktop_gui', landing: JSON.stringify({ kind: 'agent', app: 'com.apple.calculator', appName: '计算器', task: '算 1+1', expect: '2', expectRole: null, maxSteps: 5, timeoutSec: 30 }) });
  let attention: 'focused' | 'gap' | 'away' = 'focused';
  const calls: string[] = [];
  const takeover = { enqueue: (_i: InboxItem, _n: Date, why: string) => { calls.push(`enqueue:${why}`); return '排队了'; }, holdReason: () => null, runNow: async (_i: InboxItem, _n: Date, mode: string) => { calls.push(`run:${mode}`); return { ok: true, detail: '跑了' }; } };
  const deps = { store, bus, guard, executors: EXEC, halted: () => false, takeover, attention: () => attention };
  store.insertItem(agentItem('i-agent-1'));
  const r = await landItem(deps as never, store.getItem('i-agent-1')!, now, 'bypass');
  assert.ok(r.ok);
  assert.deepEqual(calls, ['enqueue:你在电脑前']);
  attention = 'away';
  store.insertItem(agentItem('i-agent-2'));
  const r2 = await landItem(deps as never, store.getItem('i-agent-2')!, now, 'bypass');
  assert.ok(r2.ok);
  assert.deepEqual(calls, ['enqueue:你在电脑前', 'run:away']);
  store.close();
});

test('回放与摘要认得权限模式：当时的落地不问会让上限不算数', () => {
  const { dir, store, guard } = fresh();
  guard.set('authorityCeiling', 'L1', 'user');
  assert.equal(ceilingAsOf(store, new Date(Date.now() + 1_000))?.level, 'L1');
  guard.set('trustMode', 'bypass', 'user');
  assert.equal(ceilingAsOf(store, new Date(Date.now() + 1_000)), null);
  const now = new Date('2026-11-25T10:00:00');
  const render = () => renderDigest(store, { wakeId: 'w', now, reasons: ['r'], flags: {}, attention: { state: 'gap', idleMinutes: 1 }, guardCtx: guard.context(now, 'gap'), guard: guard.values(), terminalAttached: false, workspace: new Workspace([dir]) });
  assert.match(render(), /权限模式：落地不问/);
  guard.set('trustMode', 'open');
  assert.match(render(), /权限模式：全部放开/);
  guard.set('trustMode', 'auto');
  assert.doesNotMatch(render(), /权限模式/);
  store.close();
});
