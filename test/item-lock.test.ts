import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { Inbox } from '../src/daemon/inbox.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { ensureStoreDefaults, DEFAULT_GOAL_ID } from '../src/daemon/init.ts';
import { applyReactions, landConfirmed, type ReactionDeps } from '../src/daemon/reactions.ts';
import type { Adversary } from '../src/daemon/adversary.ts';
import type { InboxItem } from '../src/shared/types.ts';

// 条目锁：用户的点头正在落地时，心智撤不掉、压不走、也取代不了这条

const APPROVE = { verdict: 'approve' as const, reasons: ['ok'], checked: ['ok'], unverifiable: [], model: 'fake', durationMs: 1 };
const shellLanding = (cwd: string, cmd: string) => JSON.stringify({ kind: 'shell', cwd, cmd, undoCmd: 'true', network: false, expect: null });
const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 5)); assert.ok(ok(), '等的事没有发生'); };

// 落地的命令和对手的复核都停在半路，等测试放行
function setup() {
  const dir = tmp('item-lock');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const discarded: string[] = [];
  const landing: Array<(exitCode: number) => void> = [];
  const reviewing: Array<() => void> = [];
  const deps: ReactionDeps = {
    store, guard, bus: new SignalBus(),
    executors: { shell: () => new Promise((res) => landing.push((exitCode) => res({ exitCode, stdout: '', stderr: '', durationMs: 1, timedOut: false }))) },
  };
  const adversary = { review: () => new Promise((res) => reviewing.push(() => res({ ok: true, verdict: APPROVE }))) } as unknown as Adversary;
  const inbox = new Inbox({ store, guard, attention: () => 'gap', workspace: new Workspace([dir]), stateDir: join(dir, 'state'), allowedHosts: [], log: () => {}, discardHand: (id) => { discarded.push(id); }, adversary });
  const now = new Date().toISOString();
  const add = (id: string, over: Partial<InboxItem> = {}) => store.insertItem({
    id, type: 'decide', goalId: DEFAULT_GOAL_ID, reportId: null, handId: 'hand-1', status: 'published', title: `条目 ${id}`, detail: '细节', source: 'chief', badges: ['R2'], rLevel: 'R2', capability: 'terminal',
    options: null, whyNow: 'now', nudge: 1, landing: shellLanding(dir, 'echo old'), undo: null, createdAt: now, publishedAt: now, reaction: null, reactedAt: null, undoneAt: null, adversary: null, ...over,
  });
  const react = (itemId: string, reaction: string) => applyReactions(deps, { kind: 'react', id: `r-${reaction}`, note: '', picks: [{ itemId, reaction }] }).then((o) => o[0]!);
  const finding = (extra: Record<string, unknown> = {}) => ({ type: 'finding' as const, title: '新的说法', detail: null, whyNow: 'w', nudge: 1, goalId: null, handId: null, source: 'chief', memoryIds: [], ...extra });
  const command = (cmd: string, extra: Record<string, unknown> = {}) => ({ type: 'decide' as const, title: `跑 ${cmd}`, detail: null, whyNow: 'w', nudge: 1, goalId: null, handId: null, source: null, memoryIds: [], action: { kind: 'shell' as const, cwd: dir, cmd }, ...extra });
  return { dir, store, guard, deps, inbox, discarded, landing, reviewing, add, react, finding, command };
}

test('点头正在落地：drop_item、hold_item、nudge_item、publish(replaces) 都被挡下，手的 worktree 不动，点头照常落地', async () => {
  const w = setup();
  w.add('item-1');
  const y = w.react('item-1', 'Y');
  await until(() => w.landing.length === 1);

  const refused = [w.inbox.drop('item-1', '换个做法'), w.inbox.hold('item-1', new Date(Date.now() + 3_600_000).toISOString(), '晚点'), w.inbox.nudge('item-1', 3, undefined, '再提一次'), await w.inbox.publish(w.finding({ replaces: 'item-1' }))];
  for (const r of refused) assert.match(r.ok ? '没有被挡下' : r.rejected, /item-1 正在处理中/);
  assert.deepEqual(w.discarded, [], '手的 worktree 没被删');
  assert.equal(w.store.getItem('item-1')!.status, 'published');
  assert.equal(w.store.listItems().length, 1, '要取代它的那条没有进收件箱');

  w.landing[0]!(0);
  assert.equal((await y).ok, true);
  assert.equal(w.store.getItem('item-1')!.reaction, 'Y');
  assert.match((w.inbox.drop('item-1', '晚了') as { rejected: string }).rejected, /已经 Y/);
  w.store.close();
});

test('落地失败之后锁就放开：心智照常撤掉它，worktree 跟着清', async () => {
  const w = setup();
  w.add('item-1');
  const y = w.react('item-1', 'Y');
  await until(() => w.landing.length === 1);
  w.landing[0]!(3);
  assert.equal((await y).ok, false);
  assert.ok(w.inbox.drop('item-1', '换个做法').ok);
  assert.deepEqual(w.discarded, ['hand-1']);
  w.store.close();
});

test('对手复核的几分钟里旧的那条被用户点了头：新的不端，旧的照常落地', async () => {
  const w = setup();
  w.add('item-1');
  const p = w.inbox.publish(w.command('echo new', { replaces: 'item-1' }));
  await until(() => w.reviewing.length === 1);
  const y = w.react('item-1', 'Y');
  await until(() => w.landing.length === 1);
  w.reviewing[0]!();
  const during = await p;
  assert.match(during.ok ? '没有被挡下' : during.rejected, /item-1 正在处理中/);
  w.landing[0]!(0);
  assert.equal((await y).ok, true);
  assert.equal(w.store.getItem('item-1')!.reaction, 'Y');
  assert.equal(w.store.listItems().length, 1);
  w.store.close();
});

test('对手复核的几分钟里旧的那条已经处理完：带 replaces 的和自动认出来的同类重端都不端', async () => {
  const w = setup();
  w.add('item-1');
  const p = w.inbox.publish(w.command('echo new', { replaces: 'item-1' }));
  await until(() => w.reviewing.length === 1);
  assert.equal((await w.react('item-1', 'N')).ok, true);
  w.reviewing[0]!();
  const r = await p;
  assert.match(r.ok ? '没有被挡下' : r.rejected, /item-1 已经 N/);

  w.add('item-2', { badges: ['R2', '落地失败'] });
  const p2 = w.inbox.publish(w.command('echo again'));
  await until(() => w.reviewing.length === 2);
  const y = w.react('item-2', 'Y');
  await until(() => w.landing.length === 1);
  w.reviewing[1]!();
  const r2 = await p2;
  assert.match(r2.ok ? '没有被挡下' : r2.rejected, /item-2 正在处理中/);
  w.landing[0]!(0);
  assert.equal((await y).ok, true);
  assert.deepEqual(w.store.listItems().map((i) => i.id).sort(), ['item-1', 'item-2'], '两次都没有新条目');
  w.store.close();
});

test('重入只认还没放开的那次持有：锁放开之后，从里面起的迟到的事不能再当自己拿着锁', async () => {
  const w = setup();
  w.add('item-1');
  // 第一次落地里起了一件迟到的事（daemon 的 scheduleTick 就是这样起的计时器），锁放开之后才轮到它
  let fire!: () => void;
  const gate = new Promise<void>((r) => { fire = r; });
  let late: Promise<{ ok: boolean; detail: string }> | null = null;
  const run = w.deps.executors.shell!;
  w.deps.executors.shell = (...a) => { late ??= gate.then(() => landConfirmed(w.deps, w.store.getItem('item-1')!, new Date().toISOString(), 'confirm')); return run(...a); };
  const y1 = w.react('item-1', 'Y');
  await until(() => w.landing.length === 1);
  w.landing[0]!(3);
  assert.equal((await y1).ok, false);

  const y2 = w.react('item-1', 'Y');
  await until(() => w.landing.length === 2);
  fire();
  const r = await Promise.race([late!, new Promise<{ detail: string }>((res) => setTimeout(() => res({ detail: '同一条命令又跑了一遍' }), 200))]);
  assert.match(r.detail, /正在处理中/);
  assert.equal(w.landing.length, 2);
  w.landing[1]!(0);
  assert.equal((await y2).ok, true);
  w.store.close();
});
