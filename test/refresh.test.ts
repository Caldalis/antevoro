import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { Guard } from '../src/daemon/guard.ts';
import { land, undoGit, rebaseOnto } from '../src/daemon/landing/index.ts';
import { Refresher, BADGE_CONFLICT } from '../src/daemon/refresh.ts';
import { applyReactions } from '../src/daemon/reactions.ts';
import { Inbox } from '../src/daemon/inbox.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { discardWorktree } from '../src/daemon/landing/index.ts';
import { matchBuiltinWakes } from '../src/daemon/wakes.ts';
import { ensureStoreDefaults, DEFAULT_GOAL_ID } from '../src/daemon/init.ts';
import type { Hand, InboxItem, Signal } from '../src/shared/types.ts';

// 落地跟上基线（D72）。真实运行里点头的延迟是 28 小时到 17 天，用户干活的仓库每天都在提交、工作树几乎总是脏的：
// 只做"目标分支没动过、工作树干净"的快进，等于在他最常用的仓库里 Y 必然失败。

Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (dir: string, file: string, text: string) => writeFileSync(join(dir, file), text);
const read = (dir: string, file: string) => readFileSync(join(dir, file), 'utf8');

// main 上有 a.txt、b.txt、c.txt；手在 work/t-1 上改了 a.txt
function setup() {
  const root = tmp('refresh');
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  for (const f of ['a.txt', 'b.txt', 'c.txt']) write(repo, f, `${f} 原样\n`);
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'init');
  const wt = join(root, 'wt'); const branch = 'work/t-1';
  git(repo, 'worktree', 'add', '-q', '-b', branch, wt, 'main');
  write(wt, 'a.txt', 'a.txt 原样\n手加的一行\n'); git(wt, 'commit', '-qam', '手的改动');
  const recipe = { kind: 'git.merge' as const, repo, worktree: wt, branch, into: 'main' };
  return { root, repo, wt, branch, recipe };
}
const userCommits = (repo: string, file: string, text: string, msg = '用户的提交') => { write(repo, file, text); git(repo, 'commit', '-qam', msg); };

test('落地：目标分支 checkout 着且有没提交的改动，只要不碰同一个文件就照常快进，用户的改动（含已暂存的）原样留着', () => {
  const { repo, recipe } = setup();
  write(repo, 'b.txt', '用户正在写\n');
  write(repo, 'c.txt', '用户暂存了\n'); git(repo, 'add', 'c.txt');
  const r = land(recipe);
  assert.ok(r.ok, r.ok ? '' : r.why);
  assert.match(r.detail, /你没提交的 2 个文件原样留着/);
  assert.equal(read(repo, 'a.txt'), 'a.txt 原样\n手加的一行\n');
  assert.equal(read(repo, 'b.txt'), '用户正在写\n');
  assert.equal(git(repo, 'diff', '--cached', '--name-only'), 'c.txt', '暂存区也没被动');

  const back = undoGit(r.undo as never);
  assert.ok(back.ok, back.ok ? '' : back.why);
  assert.equal(read(repo, 'a.txt'), 'a.txt 原样\n', '撤回了手的改动');
  assert.equal(read(repo, 'b.txt'), '用户正在写\n', '用户的改动还在');
  assert.equal(read(repo, 'c.txt'), '用户暂存了\n');
  assert.match(back.detail, /暂存区里的改动变回了未暂存/);
});

test('落地：没提交的改动和这次改动碰了同一个文件就不落地，什么都不动，并点名是哪个文件；撤销同理', () => {
  const { repo, recipe } = setup();
  const before = git(repo, 'rev-parse', 'main');
  write(repo, 'a.txt', '用户也在改这个文件\n');
  const r = land(recipe);
  assert.ok(!r.ok);
  assert.match(r.why, /碰了同一批文件（a\.txt）.*提交或 stash 之后再 Y/);
  assert.equal(git(repo, 'rev-parse', 'main'), before);
  assert.equal(read(repo, 'a.txt'), '用户也在改这个文件\n');
  assert.ok(existsSync(recipe.worktree), '没落地，手的 worktree 还在');

  git(repo, 'checkout', '-q', '--', 'a.txt');
  const ok = land(recipe);
  assert.ok(ok.ok);
  write(repo, 'a.txt', '落地之后用户又改了它\n');
  const back = undoGit(ok.undo as never);
  assert.ok(!back.ok);
  assert.match(back.why, /碰了同一批文件（a\.txt）.*没有撤销/);
  assert.equal(read(repo, 'a.txt'), '落地之后用户又改了它\n');
});

test('跟上基线：目标分支前进了就把手的提交变基过去，之后还是一次快进；没前进不动', () => {
  const { repo, wt, branch, recipe } = setup();
  assert.deepEqual(rebaseOnto(recipe), { ok: true, moved: false });
  const was = git(repo, 'rev-parse', branch);
  userCommits(repo, 'b.txt', '用户提交了 b\n');
  const base = git(repo, 'rev-parse', 'main');
  assert.equal(land(recipe).ok, false, '不跟基线：快进做不成');
  const r = rebaseOnto(recipe);
  assert.ok(r.ok && r.moved);
  assert.equal(r.base, base); assert.equal(r.was, was); assert.notEqual(r.head, was);
  assert.equal(git(wt, 'log', '--format=%s', '-1'), '手的改动');
  assert.equal(git(wt, 'log', '--format=%an', '-1'), 't', '作者不变');
  const l = land(recipe);
  assert.ok(l.ok, l.ok ? '' : l.why);
  assert.equal(read(repo, 'a.txt'), 'a.txt 原样\n手加的一行\n');
  assert.equal(read(repo, 'b.txt'), '用户提交了 b\n');
});

test('跟上基线：和新提交冲突就整个放弃，分支与 worktree 回到原样，点名冲突的文件', () => {
  const { repo, wt, branch, recipe } = setup();
  const was = git(repo, 'rev-parse', branch);
  userCommits(repo, 'a.txt', '用户把同一个文件改成了别的\n');
  const r = rebaseOnto(recipe);
  assert.ok(!r.ok && r.conflict);
  assert.deepEqual(r.files, ['a.txt']);
  assert.match(r.why, /main 在准备之后前进了.*冲突（a\.txt）/);
  assert.equal(git(repo, 'rev-parse', branch), was);
  assert.equal(git(wt, 'status', '--porcelain'), '');
  assert.equal(read(wt, 'a.txt'), 'a.txt 原样\n手加的一行\n');
});

function world() {
  const g = setup();
  const store = new Store(join(g.root, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const bus = new SignalBus();
  const now = new Date().toISOString();
  const hand: Hand = { id: 'hand-1', goalId: null, threadId: 't', state: 'finished', what: '改 a', why: 'y', isolation: 'worktree', network: true, worktree: g.wt, branch: g.branch, baseBranch: 'main', budgetTokens: null, tokensUsed: 0, startedAt: now, finishedAt: now, report: null, risk: null, changes: null, turnId: null, wakeId: null, disposed: true, repo: g.repo, verification: null };
  store.insertHand(hand);
  const item: InboxItem = { id: 'item-1', type: 'decide', goalId: DEFAULT_GOAL_ID, reportId: null, handId: 'hand-1', status: 'published', title: '合并 a 的改动', detail: '细节', source: 'hand:hand-1', badges: ['R1', '风险 low', '机器✓'], rLevel: 'R1', capability: 'files_code', options: null, whyNow: 'w', nudge: 1, landing: JSON.stringify(g.recipe), undo: null, createdAt: now, publishedAt: now, reaction: null, reactedAt: null, undoneAt: null };
  store.insertItem(item);
  const verified: string[] = [];
  const result: { ok: boolean; during?: () => unknown } = { ok: true };   // during：重跑验证的那几分钟里发生的事
  const reverify = async (h: Hand) => {
    verified.push(h.id);
    await result.during?.();
    return { verification: { command: 'pnpm test', ok: result.ok, exitCode: result.ok ? 0 : 1, durationMs: 2000, tail: result.ok ? 'ok' : '1 failing: b 断言不成立', ranAt: new Date().toISOString(), limited: null }, changes: { modified: ['a.txt'], created: [], deleted: [], commits: [{ hash: git(g.repo, 'rev-parse', g.branch), message: '手的改动' }] }, scale: null };
  };
  const refresher = new Refresher({ store, bus, log: () => {}, reverify });
  const stale = () => bus.drain().filter((s: Signal) => s.type === 'decide.stale');
  return { ...g, store, guard, bus, item, refresher, verified, result, stale };
}

test('Refresher：没前进不动；前进了就变基、重跑验证、把说明和基线记到条目与手上', async () => {
  const w = world();
  assert.deepEqual(await w.refresher.refresh(w.item), { ok: true, note: null });
  assert.equal(w.verified.length, 0, '基线没动不重跑验证');

  userCommits(w.repo, 'b.txt', '用户提交了 b\n');
  const base = git(w.repo, 'rev-parse', 'main');
  const r = await w.refresher.refresh(w.item);
  assert.ok(r.ok && r.note);
  assert.match(r.note!, new RegExp(`已先跟上 main（${base.slice(0, 7)}）并重跑验证：机器✓ pnpm test`));
  assert.deepEqual(w.verified, ['hand-1']);
  const item = w.store.getItem('item-1')!;
  assert.match(item.detail!, /^细节\n\n跟上基线（.*）：main 前进到 [0-9a-f]{7}，改动已变基到其上（[0-9a-f]{7} → [0-9a-f]{7}）；重新验证：机器✓/);
  assert.deepEqual(item.badges, ['R1', '风险 low', '机器✓']);
  assert.equal(w.store.getHand('hand-1')!.baseSha, base);
  assert.equal(w.stale().length, 0);
  assert.ok(land(w.recipe).ok, '跟上之后能快进');
  w.store.close();
});

test('Refresher：跟上之后验证红了不落地，徽章换成机器✗并叫醒心智；冲突带「基线冲突」，同一个原因只叫一次', async () => {
  const red = world();
  userCommits(red.repo, 'b.txt', '用户提交了 b\n');
  red.result.ok = false;
  const r = await red.refresher.refresh(red.item);
  assert.ok(!r.ok);
  assert.match(r.why, /跟上 main（[0-9a-f]{7}）之后验证没过：机器✗ pnpm test/);
  assert.deepEqual(red.store.getItem('item-1')!.badges, ['R1', '风险 low', '机器✗']);
  assert.match(red.store.getItem('item-1')!.detail!, /1 failing: b 断言不成立/);
  const s = red.stale();
  assert.equal(s.length, 1);
  assert.match(s[0]!.summary, /「合并 a 的改动」（item-1）跟不上基线：.*续派手在这个分支上修好再端/);
  assert.deepEqual(matchBuiltinWakes(s).map((m) => m.triggerId), ['builtin:decide.stale'], '这是一条内建唤醒');
  red.store.close();

  const c = world();
  userCommits(c.repo, 'a.txt', '用户把同一个文件改成了别的\n');
  const r1 = await c.refresher.refresh(c.item);
  assert.ok(!r1.ok && /冲突（a\.txt）/.test(r1.why));
  assert.ok(c.store.getItem('item-1')!.badges.includes(BADGE_CONFLICT));
  assert.equal(c.verified.length, 0, '冲突了就不用验证');
  assert.equal(c.stale().length, 1);
  assert.equal(await c.refresher.sweep(), 0, '基线没再动：不重试');
  userCommits(c.repo, 'b.txt', '用户又提交了别的\n');
  assert.equal(await c.refresher.sweep(), 1, '基线又动了：再试一次');
  assert.equal(c.stale().length, 0, '还是同一个冲突，不再叫第二次');
  assert.equal((c.store.getItem('item-1')!.detail!.match(/跟上 main 没成/g) ?? []).length, 1);
  c.store.close();
});

test('点头：目标分支前进过也能落地（先跟上、重跑验证）；跟不上按落地失败处理并叫醒心智', async () => {
  const EXEC = { shell: async () => ({ ok: true, stdout: '', stderr: '', code: 0 }) } as never;
  const w = world();
  userCommits(w.repo, 'b.txt', '用户提交了 b\n');
  write(w.repo, 'c.txt', '用户还有没提交的\n');
  const deps = { store: w.store, bus: w.bus, guard: w.guard, executors: EXEC, refresh: (i: InboxItem) => w.refresher.refresh(i) };
  const [o] = await applyReactions(deps, { kind: 'react', id: 'r1', picks: [{ itemId: 'item-1', reaction: 'Y' }], note: '' });
  assert.ok(o!.ok, o!.detail);
  assert.match(o!.detail, /已落地，已先跟上 main（[0-9a-f]{7}）并重跑验证：机器✓ pnpm test.*你没提交的 1 个文件原样留着/);
  assert.equal(read(w.repo, 'a.txt'), 'a.txt 原样\n手加的一行\n');
  assert.equal(read(w.repo, 'c.txt'), '用户还有没提交的\n');
  assert.equal(w.store.getItem('item-1')!.reaction, 'Y');
  w.store.close();

  const c = world();
  userCommits(c.repo, 'a.txt', '用户把同一个文件改成了别的\n');
  const [f] = await applyReactions({ store: c.store, bus: c.bus, guard: c.guard, executors: EXEC, refresh: (i: InboxItem) => c.refresher.refresh(i) }, { kind: 'react', id: 'r2', picks: [{ itemId: 'item-1', reaction: 'Y' }], note: '' });
  assert.ok(!f!.ok);
  assert.match(f!.detail, /落地失败：main 在准备之后前进了.*冲突（a\.txt）/);
  const item = c.store.getItem('item-1')!;
  assert.equal(item.status, 'published', '条目还开着');
  assert.ok(item.badges.includes('落地失败') && item.badges.includes(BADGE_CONFLICT));
  assert.ok(c.bus.drain().some((s: Signal) => s.type === 'user.reacted' && /落地失败/.test(s.summary)));
  c.store.close();
});

test('点头正在跟基线、重跑验证时，心智撤不掉也取代不了这条：worktree 留着，点头照常落地', async () => {
  const w = world();
  userCommits(w.repo, 'b.txt', '用户提交了 b\n');
  const inbox = new Inbox({ store: w.store, guard: w.guard, attention: () => 'gap', workspace: new Workspace([w.root]), stateDir: join(w.root, 'state'), allowedHosts: [], log: () => {}, discardHand: () => { discardWorktree(w.repo, w.wt, w.branch); } });
  // 心智的工具调用从 app-server 的连接上来，不在用户点头的调用链里：先排好，等验证跑起来再做
  let verifying!: () => void;
  const chief = new Promise<void>((r) => { verifying = r; }).then(async () => [
    inbox.drop('item-1', '换个做法'),
    await inbox.publish({ type: 'finding', title: '换个说法', detail: null, whyNow: 'w', nudge: 1, goalId: null, handId: null, source: 'chief', memoryIds: [], replaces: 'item-1' }),
  ]);
  w.result.during = () => { verifying(); return chief; };
  const EXEC = { shell: async () => ({ ok: true, stdout: '', stderr: '', code: 0 }) } as never;
  const [o] = await applyReactions({ store: w.store, bus: w.bus, guard: w.guard, executors: EXEC, refresh: (i: InboxItem) => w.refresher.refresh(i) }, { kind: 'react', id: 'r1', picks: [{ itemId: 'item-1', reaction: 'Y' }], note: '' });
  for (const r of await chief) assert.match(r.ok ? '没有被挡下' : r.rejected, /正在处理中/);
  assert.ok(o!.ok, o!.detail);
  assert.equal(read(w.repo, 'a.txt'), 'a.txt 原样\n手加的一行\n');
  assert.equal(w.store.getItem('item-1')!.reaction, 'Y');
  assert.equal(w.store.listItems().length, 1);
  w.store.close();
});

test('离开时批量跟基线：跟到一半被撤的不再写它、不叫醒心智；轮到之前用户已经 E 接手的，他的分支不碰', async () => {
  const w = world();
  const wt2 = join(w.root, 'wt2');
  git(w.repo, 'worktree', 'add', '-q', '-b', 'work/t-2', wt2, 'main');
  write(wt2, 'c.txt', '另一只手改的\n'); git(wt2, 'commit', '-qam', '另一只手的改动');
  w.store.insertItem({ ...w.item, id: 'item-2', handId: null, createdAt: '2026-01-01T00:00:00.000Z', landing: JSON.stringify({ ...w.recipe, worktree: wt2, branch: 'work/t-2' }) });
  const taken = git(w.repo, 'rev-parse', 'work/t-2');
  userCommits(w.repo, 'b.txt', '用户提交了 b\n');
  assert.deepEqual(w.store.listItems({ status: ['published', 'held'] }).map((i) => i.id), ['item-1', 'item-2'], '先跟 item-1');
  w.result.ok = false;
  w.result.during = () => { w.store.updateItem('item-1', { status: 'dropped' }); w.store.updateItem('item-2', { status: 'reacted', reaction: 'E' }); };
  await w.refresher.sweep();
  assert.equal(w.stale().length, 0, '已经撤掉的条目不再说它跟不上基线');
  assert.equal(w.store.getItem('item-1')!.detail, '细节');
  assert.equal(git(w.repo, 'rev-parse', 'work/t-2'), taken, '用户接手的分支没有被变基');
  assert.equal(w.store.getItem('item-2')!.detail, '细节');
  w.store.close();
});
