import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store/repo.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { Guard } from '../src/daemon/guard.ts';
import { land, undoGit, parseUndo } from '../src/daemon/landing/index.ts';
import { applyReactions, applyUndo, addUserGoal } from '../src/daemon/reactions.ts';
import { bumpRecord, downgrade, consecutiveAccepts } from '../src/daemon/record.ts';
import { defaultAuthority } from '../src/daemon/tools/goals.ts';
import type { InboxItem } from '../src/shared/types.ts';

// 测试用执行器：shell 直接本机跑
const EXEC = { shell: async (cwd: string, cmd: string) => { const { execFileSync } = await import('node:child_process'); try { const stdout = execFileSync('/bin/zsh', ['-c', cmd], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); return { exitCode: 0, stdout, stderr: '', durationMs: 1, timedOut: false }; } catch (e) { const err = e as { status?: number; stdout?: string; stderr?: string }; return { exitCode: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '', durationMs: 1, timedOut: false }; } } };

Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function repoWithWork() {
  const root = mkdtempSync(join(tmpdir(), 'antevoro-undo-'));
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'f.txt'), 'a\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'init');
  const wt = join(root, 'wt'); const branch = 'work/t-1';
  git(repo, 'worktree', 'add', '-q', '-b', branch, wt, 'main');
  writeFileSync(join(wt, 'f.txt'), 'a\nb\n'); git(wt, 'commit', '-qam', 'change');
  const store = new Store(join(root, 's.sqlite'));
  return { root, repo, wt, branch, store };
}

const decideItem = (id: string, landing: object, goalId: string | null): InboxItem => ({
  id, type: 'decide', goalId, reportId: null, handId: null, status: 'published', title: `条目 ${id}`, detail: null, source: null, badges: [], rLevel: 'R1', capability: 'files_code',
  options: null, whyNow: null, nudge: 1, landing: JSON.stringify(landing), undo: null, createdAt: '2026-10-28T00:00:00Z', publishedAt: '2026-10-28T00:00:00Z', reaction: null, reactedAt: null, undoneAt: null,
});

test('落地带后置条件；撤销把分支拨回，手的提交留在 work/ 分支；二次撤销与分支动过都拒绝', () => {
  const { repo, wt, branch } = repoWithWork();
  const before = git(repo, 'rev-parse', 'main');
  const r = land({ kind: 'git.merge', repo, worktree: wt, branch, into: 'main' });
  assert.ok(r.ok, r.ok ? '' : r.why);
  assert.match(r.postcondition, /main 指向/);
  assert.equal(existsSync(wt), false);
  const u = parseUndo(JSON.stringify(r.undo))!;
  assert.equal(u.kind, 'git.reset');
  const back = undoGit(u as never);
  assert.ok(back.ok, back.ok ? '' : back.why);
  assert.equal(git(repo, 'rev-parse', 'main'), before);
  assert.equal(readFileSync(join(repo, 'f.txt'), 'utf8'), 'a\n', '用户 checkout 着 main，工作树也拨回了');
  assert.equal(git(repo, 'rev-parse', branch), r.undo?.kind === 'git.reset' ? r.undo.from : '', '手的提交留在 work/ 分支上');
  assert.equal(undoGit(u as never).ok, false, '已经拨回，再撤一次要拒绝');
  // 分支又前进了：不敢自动拨
  writeFileSync(join(repo, 'g.txt'), 'x'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'user moved');
  const r2 = land({ kind: 'git.merge', repo, worktree: wt, branch, into: 'main' });
  assert.equal(r2.ok, false, 'worktree 已不在、分支也不能快进');
});

test('战绩沿 serves 传到总目标；Y 记 lastAcceptedAt；E 与撤销降权威一级；连续 Y 计数遇 E 归零', () => {
  const { store } = repoWithWork();
  const now = '2026-10-28T01:00:00.000Z';
  const top = addUserGoal(store, '把 shortlink 做成可日常依赖的服务', now);
  store.insertGoal({ id: 'g-small', kind: 'small', by: 'chief', statement: 's', hypothesis: 'h', serves: [top.id], tags: [], dependsOn: [], roots: [], state: 'trial', priority: 50, budgetTokens: 1, authority: defaultAuthority(), record: { Y: 0, N: 0, E: 0, undo: 0, adversaryReject: 0, ignored: 0 }, history: [], createdAt: now, trialUntil: null, lastReportAt: null, lastAcceptedAt: null, note: null });
  bumpRecord(store, 'g-small', 'Y', now);
  assert.equal(store.getGoal('g-small')!.record.Y, 1);
  assert.equal(store.getGoal(top.id)!.record.Y, 1, '总目标也记上');
  assert.equal(store.getGoal(top.id)!.lastAcceptedAt, now);
  const notes = downgrade(store, 'g-small', 'files_code', 'test', now);
  assert.equal(notes.length, 2);
  assert.equal(store.getGoal('g-small')!.authority.files_code, 'L1');
  assert.equal(store.getGoal(top.id)!.authority.files_code, 'L1');
  assert.equal(store.getGoal(top.id)!.history.at(-1)!.by, 'system');
  for (let i = 0; i < 3; i++) store.insertItem({ ...decideItem(`y${i}`, {}, 'g-small'), status: 'reacted', reaction: 'Y', reactedAt: `2026-10-28T0${i + 2}:00:00Z` });
  assert.equal(consecutiveAccepts(store, 'g-small'), 3);
  store.insertItem({ ...decideItem('e1', {}, 'g-small'), status: 'reacted', reaction: 'E', reactedAt: '2026-10-28T06:00:00Z' });
  assert.equal(consecutiveAccepts(store, 'g-small'), 0, 'E 之后从头数');
  store.close();
});

test('applyUndo：撤销最近一次落地，战绩 +undo、权威降级、发 user.reacted、不能撤两次', async () => {
  const { repo, wt, branch, store } = repoWithWork();
  const bus = new SignalBus();
  const now = '2026-10-28T01:00:00.000Z';
  const top = addUserGoal(store, 'top', now);
  store.insertItem(decideItem('d1', { kind: 'git.merge', repo, worktree: wt, branch, into: 'main' }, top.id));
  const before = git(repo, 'rev-parse', 'main');
  const landed: string[] = [];
  const out = await applyReactions({ store, bus, guard: new Guard(store), executors: EXEC, onLanded: (r) => landed.push(r) }, { kind: 'react', id: 'r1', note: '', picks: [{ itemId: 'd1', reaction: 'Y' }] });
  assert.equal(out[0]!.ok, true, out[0]!.detail);
  assert.match(out[0]!.detail, /后置条件/);
  assert.deepEqual(landed, [repo]);
  assert.equal(store.getGoal(top.id)!.record.Y, 1);
  bus.drain();
  const u = await applyUndo({ store, bus, guard: new Guard(store), executors: EXEC }, { kind: 'undo', id: 'u1', itemId: null, note: '方向不对' });
  assert.equal(u.ok, true, u.detail);
  assert.equal(git(repo, 'rev-parse', 'main'), before);
  const item = store.getItem('d1')!;
  assert.ok(item.undoneAt);
  const g = store.getGoal(top.id)!;
  assert.equal(g.record.undo, 1);
  assert.equal(g.authority.files_code, 'L1', '撤销降一级');
  const sig = bus.drain().find((s) => s.type === 'user.reacted')!;
  assert.match(sig.summary, /撤销/); assert.match(sig.summary, /方向不对/);
  assert.equal(sig.salience, 3);
  assert.equal((await applyUndo({ store, bus, guard: new Guard(store), executors: EXEC }, { kind: 'undo', id: 'u2', itemId: 'd1', note: '' })).ok, false);
  const ep = store.listEpisodes({ kinds: ['reaction'], limit: 5 }).find((e) => /撤销/.test(e.text));
  assert.ok(ep, '撤销进经历');
  store.close();
});

test('用户 E 接手的 worktree 不被清扫，也不能被 discard_hand 清掉', async () => {
  const { repo, wt, branch, store } = repoWithWork();
  const bus = new SignalBus();
  store.insertHand({ id: 'h-e', goalId: null, threadId: 't', state: 'finished', what: 'w', why: 'y', isolation: 'worktree', network: true, worktree: wt, branch, baseBranch: 'main', budgetTokens: null, tokensUsed: 0, startedAt: '2026-10-01T00:00:00Z', finishedAt: '2026-10-01T00:00:00Z', report: 'r', risk: null, changes: { modified: ['f.txt'], created: [], deleted: [], commits: [{ hash: 'a', message: 'm' }] }, turnId: null, wakeId: null, disposed: true, repo, verification: null });
  store.insertItem({ ...decideItem('d-e', { kind: 'git.merge', repo, worktree: wt, branch, into: 'main' }, null), handId: 'h-e' });
  const out = await applyReactions({ store, bus, guard: new Guard(store), executors: EXEC }, { kind: 'react', id: 'r', note: '', picks: [{ itemId: 'd-e', reaction: 'E' }] });
  assert.equal(out[0]!.ok, true);
  assert.equal(existsSync(wt), true, 'E 之后 worktree 还在');
  const { HandManager } = await import('../src/daemon/hands.ts');
  const { WorktreeManager } = await import('../src/daemon/worktree.ts');
  const { CopyManager } = await import('../src/daemon/copydir.ts');
  const { Workspace } = await import('../src/daemon/workspace.ts');
  const hm = new HandManager({ store, appServer: {} as never, config: { models: { hand: { model: 'm', provider: 'p' } } } as never, copies: new CopyManager(join(repo, '..', 'cps'), () => []), worktrees: new WorktreeManager(join(repo, '..', 'wts'), () => [repo]), workspace: new Workspace([repo]), codexHome: '/tmp', charterPath: '/dev/null', bus, guard: new Guard(store), attention: () => 'away', log: () => {} });
  (hm as unknown as { sweepStaleWorktrees: () => void }).sweepStaleWorktrees();
  assert.equal(existsSync(wt), true, '清扫跳过用户接手的 worktree');
  const { discardHand } = await import('../src/daemon/tools/hands.ts');
  const r = await discardHand.handle({ hand_id: 'h-e', why: 'x' }, { store, hands: hm } as never);
  assert.equal(r.ok, false);
  assert.match((r as { rejected: string }).rejected, /接手/);
  store.close();
});

test('undo 不带序号：最近一次落地没有撤销（R3）时如实拒绝，不悄悄撤更早的', async () => {
  const { repo, store } = repoWithWork();
  const now = '2026-10-29T00:00:00.000Z';
  store.insertItem({ ...decideItem('d-old', { kind: 'git.branch.delete', repo, branch: 'x', sha: 'abc' }, null), status: 'reacted', reaction: 'Y', reactedAt: '2026-10-29T00:01:00Z', undo: JSON.stringify({ kind: 'git.branch.restore', repo, branch: 'x', sha: 'abc' }) });
  store.insertItem({ ...decideItem('d-push', { kind: 'git.push', repo, remote: 'origin', branch: 'main', localSha: 'a', remoteSha: 'b', shared: true }, null), rLevel: 'R3', status: 'reacted', reaction: 'Y', reactedAt: '2026-10-29T00:02:00Z', undo: null });
  const { latestLanded } = await import('../src/daemon/reactions.ts');
  assert.equal(latestLanded(store)?.id, 'd-push');
  const r = await applyUndo({ store, bus: new SignalBus(), guard: new Guard(store), executors: EXEC }, { kind: 'undo', id: 'u', itemId: null, note: '' });
  assert.equal(r.ok, false); assert.match(r.detail, /没有撤销/); assert.match(r.detail, /undo <序号>/);
  assert.equal(store.getItem('d-old')!.undoneAt ?? null, null, '更早的那条没被动');
  store.close();
});
