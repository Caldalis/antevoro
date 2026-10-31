import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseReact, allowedReaction } from '../src/shared/react-syntax.ts';
import { permissionFlags, permissionConfig, scrubEnv, setHandNetworkPolicy, handNetworkPolicy } from '../src/codex/permissions.ts';
import { TLDS } from '../src/codex/tlds.ts';
import { WorktreeManager } from '../src/daemon/worktree.ts';
import { Guard } from '../src/daemon/guard.ts';
import { land, parseRecipe } from '../src/daemon/landing/index.ts';
import { applyReactions } from '../src/daemon/reactions.ts';
import { Store } from '../src/store/repo.ts';
import { SignalBus } from '../src/daemon/bus.ts';

// 测试用执行器：shell 直接本机跑
const EXEC = { shell: async (cwd: string, cmd: string) => { const { execFileSync } = await import('node:child_process'); try { const stdout = execFileSync('/bin/zsh', ['-c', cmd], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); return { exitCode: 0, stdout, stderr: '', durationMs: 1, timedOut: false }; } catch (e) { const err = e as { status?: number; stdout?: string; stderr?: string }; return { exitCode: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '', durationMs: 1, timedOut: false }; } } };

// 测试里的 git 不读用户配置，也不跑用户的钩子
const GIT_ENV = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
Object.assign(process.env, GIT_ENV);
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function repoWithWork(): { root: string; repo: string; wt: string; branch: string } {
  const root = mkdtempSync(join(tmpdir(), 'antevoro-test-'));
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'f.txt'), 'a\n');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'init');
  const wt = join(root, 'wt'); const branch = 'work/t-1';
  git(repo, 'worktree', 'add', '-q', '-b', branch, wt, 'main');
  writeFileSync(join(wt, 'f.txt'), 'a\nb\n');
  git(wt, 'commit', '-qam', 'change');
  return { root, repo, wt, branch };
}

test('parseReact：字母、选项、=0 吃掉后文、尾巴是时机反馈', () => {
  assert.deepEqual(parseReact('1Y 2a 3=2 太早了'), { picks: [{ n: 1, reaction: 'Y' }, { n: 2, reaction: 'A' }, { n: 3, reaction: '=2' }], note: '太早了' });
  assert.deepEqual(parseReact('4=0 我其实在做 zgate'), { picks: [{ n: 4, reaction: '=0', text: '我其实在做 zgate' }], note: '' });
  assert.deepEqual(parseReact('别再准备这类事'), { picks: [], note: '别再准备这类事' });
});

test('allowedReaction：每类条目只认自己的字母', () => {
  assert.equal(allowedReaction('decide', 'Y', 0), true);
  assert.equal(allowedReaction('decide', 'A', 0), false);
  assert.equal(allowedReaction('finding', 'D', 0), true);
  assert.equal(allowedReaction('question', '=2', 2), true);
  assert.equal(allowedReaction('question', '=3', 2), false);
  assert.equal(allowedReaction('status', 'Y', 0), false);
});

test('permissionFlags 与 permissionConfig：同一份权限档，两种渲染一致', () => {
  const p = { base: ':workspace' as const, writeRoots: ['/w'], denyPaths: ['/s'], network: false, envExclude: ['ANTEVORO_*'] };
  const off = permissionFlags(p).join(' ');
  assert.match(off, /permissions\.hand\.network\.enabled=false/);
  assert.doesNotMatch(off, /network_proxy/);
  assert.match(off, /permissions\.hand\.filesystem=\{"\/w"="write","\/s"="none"\}/);
  assert.match(off, /shell_environment_policy\.exclude=\["ANTEVORO_\*"\]/);
  const on = permissionConfig({ ...p, network: true });
  assert.equal(on['permissions.hand.extends'], ':workspace');
  assert.equal(on['permissions.hand.network.enabled'], true);
  assert.deepEqual(on['permissions.hand.filesystem'], { '/w': 'write', '/s': 'none' });
  assert.deepEqual(on['shell_environment_policy.exclude'], ['ANTEVORO_*']);
  // 开网即经代理（D62）：全部公网顶级域放行、本机可监听；unix socket 默认一个都不开
  assert.equal(on['features.network_proxy'], true);
  assert.equal(on['permissions.hand.network.allow_local_binding'], true);
  const domains = on['permissions.hand.network.domains'] as Record<string, string>;
  assert.ok(TLDS.length > 1000 && TLDS.includes('com') && TLDS.includes('cn') && TLDS.includes('io'));
  assert.equal(domains['**.com'], 'allow'); assert.equal(domains['*.cn'], 'allow');
  assert.equal(on['permissions.hand.network.unix_sockets'], undefined);
  const onFlags = permissionFlags({ ...p, network: true }).join(' ');
  assert.match(onFlags, /features\.network_proxy=true/);
  assert.match(onFlags, /permissions\.hand\.network\.domains=\{"\*\*\.aaa"="allow"/);
  // 关网就没有代理那一套；用户自己开 Docker 的 socket
  assert.equal(permissionConfig(p)['features.network_proxy'], undefined);
  setHandNetworkPolicy({ unixSockets: ['~/.docker/run'] });
  assert.ok(Object.keys(permissionConfig({ ...p, network: true })['permissions.hand.network.unix_sockets'] as object)[0]!.endsWith('/.docker/run'));
  setHandNetworkPolicy({ proxy: false, unixSockets: [] });
  assert.equal(permissionConfig({ ...p, network: true })['features.network_proxy'], undefined);
  setHandNetworkPolicy({ proxy: true });
  assert.deepEqual(handNetworkPolicy(), { proxy: true, unixSockets: [] });
});

test('scrubEnv：按通配剔除敏感变量', () => {
  const env = scrubEnv({ PATH: '/bin', ANTEVORO_MODELBEST_API_KEY: 'x', GH_TOKEN: 'y', HOME: '/h' }, ['ANTEVORO_*', '*_TOKEN']);
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'PATH']);
});

test('land：快进合并，删掉 worktree 和分支，给出撤销点', () => {
  const { root, repo, wt, branch } = repoWithWork();
  const before = git(repo, 'rev-parse', 'main');
  // 用户 checkout 着 main 且已跟踪文件干净：在用户的工作树里快进
  const r = land({ kind: 'git.merge', repo, worktree: wt, branch, into: 'main' });
  assert.equal(r.ok, true, r.ok ? '' : r.why);
  assert.equal(readFileSync(join(repo, 'f.txt'), 'utf8'), 'a\nb\n');
  assert.equal(existsSync(wt), false);
  assert.equal(git(repo, 'branch', '--list', branch), '');
  if (r.ok && r.undo?.kind === 'git.reset') assert.equal(r.undo.to, before);
  rmSync(root, { recursive: true, force: true });
});

test('applyReactions：Y 落不了地时也发 user.reacted 信号并带原因', async () => {
  const { root, repo, wt, branch } = repoWithWork();
  writeFileSync(join(repo, 'g.txt'), 'x'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'main moved');
  const store = new Store(join(root, 's.sqlite'));
  const bus = new SignalBus();
  store.insertItem({ id: 'd1', type: 'decide', goalId: null, reportId: null, handId: null, status: 'published', title: '改动', detail: null, source: null, badges: [], rLevel: null, capability: null, options: null, whyNow: null, nudge: 1, landing: JSON.stringify({ kind: 'git.merge', repo, worktree: wt, branch, into: 'main' }), undo: null, createdAt: '', publishedAt: null, reaction: null, reactedAt: null });
  const out = await applyReactions({ store, bus, guard: new Guard(store), executors: EXEC }, { kind: 'react', id: 'r2', note: '', picks: [{ itemId: 'd1', reaction: 'Y' }] });
  assert.equal(out[0]?.ok, false);
  assert.equal(store.getItem('d1')?.status, 'published', '条目仍开着');
  assert.ok(store.getItem('d1')!.badges.includes('落地失败'), '带上落地失败的徽章，心智下次醒来看得见');
  const sig = bus.drain()[0];
  assert.equal(sig?.type, 'user.reacted');
  assert.match(sig!.summary, /前进了/);
  store.close();
  rmSync(root, { recursive: true, force: true });
});

test('land：main 前进过、worktree 不干净、用户的工作树有改动，都拒绝', () => {
  const a = repoWithWork();
  writeFileSync(join(a.repo, 'g.txt'), 'x'); git(a.repo, 'add', '.'); git(a.repo, 'commit', '-qm', 'moved');
  const r1 = land({ kind: 'git.merge', repo: a.repo, worktree: a.wt, branch: a.branch, into: 'main' });
  assert.equal(r1.ok, false);
  assert.equal(existsSync(a.wt), true, '拒绝时不删 worktree');

  const b = repoWithWork();
  writeFileSync(join(b.wt, 'f.txt'), 'dirty');
  assert.equal(land({ kind: 'git.merge', repo: b.repo, worktree: b.wt, branch: b.branch, into: 'main' }).ok, false);

  const c = repoWithWork();
  writeFileSync(join(c.repo, 'f.txt'), '用户正在编辑');
  const r3 = land({ kind: 'git.merge', repo: c.repo, worktree: c.wt, branch: c.branch, into: 'main' });
  assert.equal(r3.ok, false);
  assert.equal(readFileSync(join(c.repo, 'f.txt'), 'utf8'), '用户正在编辑', '不碰用户的文件');
  for (const x of [a, b, c]) rmSync(x.root, { recursive: true, force: true });
});

test('commitLeftovers：普通改动补提交，依赖目录拒绝且不提交', () => {
  const { root, repo, wt, branch } = repoWithWork();
  const wm = new WorktreeManager(root, () => [repo]);
  const ctx = { path: wt, repo, handId: 'h', createdAt: '', baseBranch: 'main', workBranch: branch };
  assert.equal(wm.commitLeftovers(ctx), 'clean');
  writeFileSync(join(wt, 'g.txt'), 'x');
  assert.equal(wm.commitLeftovers(ctx), 'committed');
  execFileSync('mkdir', ['-p', join(wt, '.pnpm-store', 'v11')]);
  writeFileSync(join(wt, '.pnpm-store', 'v11', 'index'), 'x');
  const head = git(wt, 'rev-parse', 'HEAD');
  assert.equal(wm.commitLeftovers(ctx), 'refused');
  assert.equal(git(wt, 'rev-parse', 'HEAD'), head, '拒绝时不产生提交');
  assert.equal(land({ kind: 'git.merge', repo, worktree: wt, branch, into: 'main' }).ok, false, '不干净的 worktree 落地被拒');
  rmSync(root, { recursive: true, force: true });
});

test('parseRecipe：坏输入返回 null', () => {
  assert.equal(parseRecipe(null), null);
  assert.equal(parseRecipe('{'), null);
  assert.equal(parseRecipe('{"kind":"deploy"}'), null);
});

test('applyReactions：Y 落地、A 记为经历、错字母被拒、重复反应被拒、时机反馈入经历', async () => {
  const { root, repo, wt, branch } = repoWithWork();
  const store = new Store(join(root, 's.sqlite'));
  const bus = new SignalBus();
  const item = (id: string, type: 'decide' | 'finding', landing: string | null) => store.insertItem({
    id, type, goalId: null, reportId: null, handId: null, status: 'published', title: `t-${id}`, detail: null, source: 'hand', badges: [],
    rLevel: null, capability: null, options: null, whyNow: null, nudge: 1, landing, undo: null,
    createdAt: new Date().toISOString(), publishedAt: null, reaction: null, reactedAt: null,
  });
  item('d1', 'decide', JSON.stringify({ kind: 'git.merge', repo, worktree: wt, branch, into: 'main' }));
  item('f1', 'finding', null);
  const out = await applyReactions({ store, bus, guard: new Guard(store), executors: EXEC }, {
    kind: 'react', id: 'r1', note: '太早了',
    picks: [{ itemId: 'd1', reaction: 'Y' }, { itemId: 'f1', reaction: 'A' }, { itemId: 'f1', reaction: 'Y' }],
  });
  assert.deepEqual(out.map((o) => o.ok), [true, true, false]);
  assert.equal(store.getItem('d1')?.status, 'reacted');
  assert.ok(store.getItem('d1')?.undo);
  assert.equal(readFileSync(join(repo, 'f.txt'), 'utf8'), 'a\nb\n');
  const eps = store.listEpisodes({ kinds: ['reaction'] });
  assert.equal(eps.length, 3, '成功两条加时机反馈一条；字母不合法的拒绝不进经历');
  assert.ok(eps.some((e) => /反应 A/.test(e.text) && e.meta.itemId === 'f1'));
  assert.ok(eps.some((e) => e.meta.note === '太早了'));
  assert.equal(bus.drain()[0]?.type, 'user.reacted');
  store.close();
  rmSync(root, { recursive: true, force: true });
});
