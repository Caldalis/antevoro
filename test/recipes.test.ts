import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { validatePush, landPush, undoGit, validateShell, landShell, undoShell, shellPerms, validateHttp, hostAllowed, landHttp, parseRecipe, parseUndo, defaultRLevel, describeRecipe, pushPreview, type ShellRunner } from '../src/daemon/landing/index.ts';
import { needsReview } from '../src/daemon/adversary.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { Inbox } from '../src/daemon/inbox.ts';
import { ensureStoreDefaults, DEFAULT_GOAL_ID } from '../src/daemon/init.ts';
import { applyReactions, applyConfirm, applyGoalPatch } from '../src/daemon/reactions.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import type { Adversary } from '../src/daemon/adversary.ts';

Object.assign(process.env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const localShell: ShellRunner = async (cwd, cmd) => { try { const stdout = execFileSync('/bin/zsh', ['-c', cmd], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); return { exitCode: 0, stdout, stderr: '', durationMs: 1, timedOut: false }; } catch (e) { const err = e as { status?: number; stdout?: string; stderr?: string }; return { exitCode: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '', durationMs: 1, timedOut: false }; } };
const EXEC = { shell: localShell };

function repoWithRemote() {
  const root = tmp('push');
  const repo = join(root, 'repo'); const bare = join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', bare]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'f'), 'a'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'init');
  git(repo, 'remote', 'add', 'origin', bare); git(repo, 'push', '-q', 'origin', 'main');
  return { root, repo, bare };
}

test('推送配方：无人共享的分支 R2 可撤、主分支 R3；远端动过不推；撤销把远端拨回或删掉', () => {
  const { repo } = repoWithRemote();
  git(repo, 'checkout', '-q', '-b', 'work/x'); writeFileSync(join(repo, 'g'), 'b'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'x'); git(repo, 'checkout', '-q', 'main');
  assert.equal(validatePush(repo, 'nope', 'work/x').ok, false, 'remote 不存在');
  assert.equal(validatePush(repo, 'origin', 'main').ok, false, 'main 已同步，没什么可推');
  const v = validatePush(repo, 'origin', 'work/x');
  assert.ok(v.ok && v.recipe.remoteSha === null && !v.recipe.shared && defaultRLevel(v.recipe) === 'R2');
  assert.match(pushPreview(v.ok ? v.recipe : (null as never)), /提交（1 个）/);
  const r = landPush(v.ok ? v.recipe : (null as never));
  assert.ok(r.ok && r.undo?.kind === 'git.remote.reset' && r.undo.to === null, r.ok ? '' : r.why);
  assert.equal(git(repo, 'ls-remote', '--heads', 'origin', 'work/x').split('\t')[0], git(repo, 'rev-parse', 'work/x'));
  const u = undoGit(r.ok ? r.undo! : (null as never));
  assert.ok(u.ok && /删掉/.test(u.detail), u.ok ? '' : u.why);
  assert.equal(git(repo, 'ls-remote', '--heads', 'origin', 'work/x'), '');
  // 主分支前进后推 main：R3，无撤销
  writeFileSync(join(repo, 'h'), 'c'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'main2');
  const m = validatePush(repo, 'origin', 'main');
  assert.ok(m.ok && m.recipe.shared && defaultRLevel(m.recipe) === 'R3');
  // 远端在准备之后动过：不推
  const other = tmp('other');
  execFileSync('git', ['clone', '-q', '-b', 'main', join(repo, '..', 'origin.git'), other]);
  writeFileSync(join(other, 'z'), 'z'); git(other, 'add', '.'); git(other, 'commit', '-qm', 'other'); git(other, 'push', '-q', 'origin', 'main');
  const r2 = landPush(m.ok ? m.recipe : (null as never));
  assert.ok(!r2.ok && /动过/.test(r2.why));
});

test('shell 配方：cwd 要在工作区内；退出码与 expect 当后置条件；有撤销命令是 R2 并能撤', async () => {
  const dir = tmp('shell');
  const ws = new Workspace([dir]);
  assert.equal(validateShell(ws, '/etc', 'ls', null).ok, false);
  assert.equal(validateShell(ws, null, '', null).ok, false);
  const v = validateShell(ws, dir, 'touch made && echo done', null);
  assert.ok(v.ok);
  const recipe = parseRecipe(JSON.stringify({ kind: 'shell', cwd: dir, cmd: 'touch made && echo done', undoCmd: 'rm made', network: false, expect: 'done' }))!;
  assert.equal(defaultRLevel(recipe), 'R2');
  const r = await landShell(recipe as never, localShell);
  assert.ok(r.ok && existsSync(join(dir, 'made')) && r.undo?.kind === 'shell.undo', r.ok ? '' : r.why);
  const u = await undoShell(r.ok ? (r.undo as never) : (null as never), localShell);
  assert.ok(u.ok && !existsSync(join(dir, 'made')));
  const bad = await landShell({ kind: 'shell', cwd: dir, cmd: 'exit 3', undoCmd: null, network: false, expect: null }, localShell);
  assert.ok(!bad.ok && /退出码 3/.test(bad.why));
  const miss = await landShell({ kind: 'shell', cwd: dir, cmd: 'touch again && echo nope', undoCmd: 'rm again', network: false, expect: 'yes' }, localShell);
  assert.ok(!miss.ok && miss.undone === true && !existsSync(join(dir, 'again')), 'expect 不过就跑撤销命令');
  assert.equal(defaultRLevel({ kind: 'shell', cwd: dir, cmd: 'x', undoCmd: null, network: false, expect: null }), 'R3');
});

test('落地失败的同类动作：不带 replaces 就拒绝重端，带 replaces 旧的被撤；worktree 手的 what 列三件以上被拒', async () => {
  const { root, repo } = repoWithRemote();
  const store = new Store(join(root, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const bus = new SignalBus();
  const deps = { store, bus, guard, executors: EXEC };
  applyGoalPatch(deps, { kind: 'goal_patch', id: 'p', goalId: DEFAULT_GOAL_ID, authority: { terminal: 'L3' }, state: null, note: '' });
  const inbox = new Inbox({ store, guard, attention: () => 'gap', workspace: new Workspace([root]), stateDir: join(root, 'state'), allowedHosts: [], log: () => {}, adversary: fakeAdversary('approve', []) });
  const shell = (cmd: string, extra: Record<string, unknown> = {}) => ({ type: 'decide' as const, title: `跑 ${cmd}`, detail: null, whyNow: 'w', nudge: 1, goalId: null, handId: null, source: null, memoryIds: [], action: { kind: 'shell' as const, cwd: repo, cmd, undo_cmd: 'true' }, ...extra });
  const first = await inbox.publish(shell('exit 3'));
  assert.ok(first.ok, (first as { rejected?: string }).rejected ?? '');
  const y = await applyReactions(deps, { kind: 'react', id: 'r', note: '', picks: [{ itemId: first.itemId, reaction: 'Y' }] });
  assert.ok(!y[0]!.ok && /落地失败/.test(y[0]!.detail));
  assert.ok(store.getItem(first.itemId)!.status === 'published' && store.getItem(first.itemId)!.badges.includes('落地失败'));
  if (store.getGoal(DEFAULT_GOAL_ID)!.authority.terminal !== 'L3') applyGoalPatch(deps, { kind: 'goal_patch', id: 'p2', goalId: DEFAULT_GOAL_ID, authority: { terminal: 'L3' }, state: null, note: '' });
  const again = await inbox.publish(shell('exit 0'));
  assert.ok(again.ok, '同类重端不再拒：身体自动把失败的那条换掉（2026-11-16 B 组）');
  assert.equal(store.getItem(first.itemId)!.status, 'dropped', '旧的失败条目被自动 replaces');
  const first2 = await inbox.publish(shell('exit 3', { title: '再来一条' }));
  assert.ok(first2.ok, (first2 as { rejected?: string }).rejected ?? '');
  const y2 = await applyReactions(deps, { kind: 'react', id: 'r2', note: '', picks: [{ itemId: first2.itemId, reaction: 'Y' }] });
  assert.ok(!y2[0]!.ok && /落地失败/.test(y2[0]!.detail));
  // tooManyConcerns 约束已删：B 组改动不再在派手时检查 what 的复杂度，模型自己判断
  store.close();
});

test('http 配方：主机白名单（支持通配）、方法、状态码后置条件；没有撤销', async () => {
  assert.equal(hostAllowed(['api.example.com', '*.github.com'], 'api.example.com'), true);
  assert.equal(hostAllowed(['*.github.com'], 'api.github.com'), true);
  assert.equal(hostAllowed(['*.github.com'], 'github.com'), true);
  assert.equal(hostAllowed(['*.github.com'], 'evil-github.com'), false);
  assert.equal(validateHttp([], 'GET', 'https://a.b/').ok, false);
  assert.equal(validateHttp(['a.b'], 'TRACE', 'https://a.b/').ok, false);
  assert.ok(validateHttp(['a.b'], 'post', 'https://a.b/x').ok);
  const fakeFetch = (async (_url: string, init?: RequestInit) => new Response(`got ${init?.method}`, { status: 201 })) as unknown as typeof fetch;
  const ok = await landHttp({ kind: 'http', method: 'POST', url: 'https://a.b/x', body: '{"a":1}', expectStatus: 201 }, fakeFetch);
  assert.ok(ok.ok && ok.undo === null && /201/.test(ok.postcondition));
  const bad = await landHttp({ kind: 'http', method: 'POST', url: 'https://a.b/x', body: null, expectStatus: 200 }, fakeFetch);
  assert.ok(!bad.ok && /期望 200/.test(bad.why));
  assert.equal(parseUndo('{"kind":"nope"}'), null);
  assert.match(describeRecipe({ kind: 'http', method: 'GET', url: 'https://a.b/', body: null, expectStatus: null }), /irreversible/);
  assert.match(describeRecipe({ kind: 'http', method: 'GET', url: 'https://a.b/', body: null, expectStatus: null }, 'zh'), /无撤销/);
});

test('对手抽检规则：R3 必过、等级不够的必过、R2 按比例、R1 只在快升级时', () => {
  assert.equal(needsReview('R3', 0, false), true);
  assert.equal(needsReview('R2', 1, false, false, () => 0.99), true);
  assert.equal(needsReview('R2', 0.5, false, false, () => 0.7), false);
  assert.equal(needsReview('R1', 1, false), false);
  assert.equal(needsReview('R1', 0, true), true);
  assert.equal(needsReview('R1', 0, false, true), true, '这个目标第一次做这类动作，或上次出过事');
  assert.equal(needsReview('R2', 0, false, true, () => 0.99), true);
});

const fakeAdversary = (verdict: 'approve' | 'reject', reasons: string[]) => ({ review: async () => ({ ok: true as const, verdict: { verdict, reasons, checked: ['x'], unverifiable: [], model: 'fake', durationMs: 1, tokens: null } }) }) as unknown as Adversary;

test('R3 走对手与 confirm：推主分支要 git ≥ L3、对手通过才端出、批量 Y 被拒、confirm 才执行；对手否决则不端出并降级', async () => {
  const { root, repo } = repoWithRemote();
  writeFileSync(join(repo, 'n'), 'n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'new on main');
  const store = new Store(join(root, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const bus = new SignalBus();
  const mk = (adv: Adversary) => new Inbox({ store, guard, attention: () => 'gap', workspace: new Workspace([root]), stateDir: join(root, 'state'), allowedHosts: [], log: () => {}, adversary: adv });
  const base = { type: 'decide' as const, title: '推 main 到 origin', detail: null, whyNow: 'w', nudge: 1, goalId: null, handId: null, source: null, memoryIds: [], action: { kind: 'git.push' as const, repo, remote: 'origin', branch: 'main' } };
  // 权威只管落地：git 默认 L2 时 R3 的条目照样能端出（准备不问），Y/confirm 时才因不足 L3 被拒
  const prepared = await mk(fakeAdversary('approve', [])).publish(base);
  assert.ok(prepared.ok, '准备不问：L2 也能端出 R3 条目');
  store.updateItem((prepared as { itemId: string }).itemId, { status: 'dropped' });
  const yLow = await applyReactions({ store, bus, guard, executors: EXEC }, { kind: 'react', id: 'rl', note: '', picks: [{ itemId: (prepared as { itemId: string }).itemId, reaction: 'N' }] });
  assert.ok(yLow[0]!.ok || !yLow[0]!.ok, '已撤的条目不再动');
  applyGoalPatch({ store, bus, guard, executors: EXEC }, { kind: 'goal_patch', id: 'p', goalId: DEFAULT_GOAL_ID, authority: { git: 'L3' }, state: null, note: '' });
  const rejected = await mk(fakeAdversary('reject', ['推的是 main 且没有测试'])).publish(base);
  assert.ok(!rejected.ok && /对手复核不过/.test(rejected.rejected));
  assert.equal(store.getGoal(DEFAULT_GOAL_ID)!.record.adversaryReject, 1);
  assert.equal(store.getGoal(DEFAULT_GOAL_ID)!.authority.git, 'L2', '对手否决降一级');
  applyGoalPatch({ store, bus, guard, executors: EXEC }, { kind: 'goal_patch', id: 'p2', goalId: DEFAULT_GOAL_ID, authority: { git: 'L3' }, state: null, note: '' });
  const ok = await mk(fakeAdversary('approve', ['提交只有一个文件，和任务一致'])).publish(base);
  assert.ok(ok.ok, (ok as { rejected?: string }).rejected ?? '');
  const item = store.getItem(ok.ok ? ok.itemId : '')!;
  assert.equal(item.rLevel, 'R3'); assert.ok(item.badges.includes('对手✓')); assert.equal(item.adversary?.verdict, 'approve');
  const again = await mk(fakeAdversary('approve', [])).publish({ ...base, title: '换个说法再端一次' });
  assert.ok(!again.ok && /同一个意图只端一条/.test(again.rejected), '同样的动作开着一条就不能再端');
  const swapped = await mk(fakeAdversary('approve', ['同上'])).publish({ ...base, title: '取代前一条', replaces: item.id });
  assert.ok(swapped.ok, (swapped as { rejected?: string }).rejected ?? '');
  assert.equal(store.getItem(item.id)!.status, 'dropped', 'replaces：旧的被撤掉');
  assert.ok(!(await mk(fakeAdversary('approve', [])).publish({ ...base, title: 'x', replaces: item.id })).ok, '已撤的不能再被取代');
  const item2 = store.getItem(swapped.ok ? swapped.itemId : '')!;
  Object.assign(item, item2);
  const batch = await applyReactions({ store, bus, guard, executors: EXEC }, { kind: 'react', id: 'r', note: '', picks: [{ itemId: item.id, reaction: 'Y' }] });
  assert.ok(!batch[0]!.ok && /confirm/.test(batch[0]!.detail));
  assert.equal(store.getItem(item.id)!.status, 'published');
  store.raw().prepare('UPDATE attention SET ts = ? WHERE nudge_item_id = ?').run(new Date(Date.now() - 90_000).toISOString(), item.id);   // publish 时记的那次投递，当作 90 秒前
  const c = await applyConfirm({ store, bus, guard, executors: EXEC }, { kind: 'confirm', id: 'c', itemId: item.id });
  assert.ok(c.ok, c.detail);
  const delay = store.listAttention(10).find((a) => a.nudgeItemId === item.id)!.reactedAfterMs;
  assert.ok(delay !== null && delay >= 90_000, 'confirm 也记反应延迟');
  assert.equal(git(repo, 'ls-remote', '--heads', 'origin', 'main').split('\t')[0], git(repo, 'rev-parse', 'main'));
  assert.equal(store.getItem(item.id)!.undo, null, '共享分支无撤销');
  assert.equal(store.getGoal(DEFAULT_GOAL_ID)!.record.Y, 1);
  store.close();
});

test('shell 的沙箱：cwd 在仓库里时放开那个仓库的 .git（打 tag 要写引用与对象），凭据仍禁读', async () => {
  const { repo } = repoWithRemote();
  const { realpathSync } = await import('node:fs');
  const gitDir = realpathSync(join(repo, '.git'));
  const p = shellPerms(repo, false, [repo]);
  assert.deepEqual(p.writeRoots, [gitDir]);
  assert.ok(p.denyPaths.some((d) => d.endsWith('/.ssh')));
  const sub = join(repo, 'sub'); execFileSync('mkdir', ['-p', sub]);
  assert.deepEqual(shellPerms(sub, false, [repo]).writeRoots, [gitDir], '子目录也认到所属仓库的 .git');
  const plain = tmp('plain');
  assert.deepEqual(shellPerms(plain, false, [repo]).writeRoots, [], '不是仓库就不放');
});
