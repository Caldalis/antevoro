import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseReact, allowedReaction } from '../src/shared/react-syntax.ts';
import { permissionFlags, scrubEnv } from '../src/codex/exec.ts';
import { resolveDomains, NETWORK_ALLOWLIST, WorktreeManager } from '../src/daemon/worktree.ts';
import { land, parseLanding } from '../src/daemon/landing.ts';
import { applyReactions, appendLine } from '../src/daemon/reactions.ts';
import { Store } from '../src/store/repo.ts';
import { SignalBus } from '../src/daemon/bus.ts';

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

test('resolveDomains：默认整份白名单，白名单外的丢掉，关掉就是空', () => {
  assert.deepEqual(resolveDomains(undefined), []);
  assert.deepEqual(resolveDomains({ enabled: false }), []);
  assert.deepEqual(resolveDomains({ enabled: true }), [...NETWORK_ALLOWLIST]);
  assert.deepEqual(resolveDomains({ enabled: true, domains: ['Registry.npmjs.org', 'evil.example'] }), ['registry.npmjs.org']);
  assert.deepEqual(resolveDomains({ enabled: true, domains: ['evil.example'] }), []);
});

test('permissionFlags：白名单为空时断网，绝不退化成不限域名', () => {
  const base = { base: ':workspace' as const, writeRoots: ['/w'], denyPaths: ['/s'], envExclude: ['ANTEVORO_*'] };
  const off = permissionFlags({ ...base, network: { enabled: true, domains: [] } }).join(' ');
  assert.match(off, /permissions\.hand\.network\.enabled=false/);
  assert.doesNotMatch(off, /network_proxy/);
  const on = permissionFlags({ ...base, network: { enabled: true, domains: ['registry.npmjs.org'] } }).join(' ');
  assert.match(on, /features\.network_proxy=true/);
  assert.match(on, /permissions\.hand\.network\.domains=\{"registry\.npmjs\.org"="allow"\}/);
  assert.match(on, /permissions\.hand\.filesystem=\{"\/w"="write","\/s"="none"\}/);
  assert.match(on, /shell_environment_policy\.exclude=\["ANTEVORO_\*"\]/);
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
  if (r.ok) assert.equal(r.undo.to, before);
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
  const wm = new WorktreeManager(repo, root);
  const ctx = { path: wt, goalId: 'g', createdAt: '', baseBranch: 'main', workBranch: branch, threadId: null };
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

test('parseLanding：坏输入返回 null', () => {
  assert.equal(parseLanding(null), null);
  assert.equal(parseLanding('{'), null);
  assert.equal(parseLanding('{"kind":"deploy"}'), null);
});

test('appendLine：插在小节末尾，没有小节就新建', () => {
  const f = join(mkdtempSync(join(tmpdir(), 'antevoro-md-')), 'k.md');
  writeFileSync(f, '# k\n\n## 甲\n\n- 1\n\n## 乙\n\n- 2\n');
  appendLine(f, '甲', '- 新');
  appendLine(f, '丙', '- 3');
  assert.equal(readFileSync(f, 'utf8'), '# k\n\n## 甲\n\n- 1\n- 新\n\n## 乙\n\n- 2\n\n## 丙\n\n- 3\n');
});

test('applyReactions：Y 落地、A 进 known.md、错字母被拒、重复反应被拒', () => {
  const { root, repo, wt, branch } = repoWithWork();
  const mem = join(root, 'memory');
  execFileSync('mkdir', ['-p', mem]);
  writeFileSync(join(mem, 'known.md'), '# known.md\n');
  writeFileSync(join(mem, 'world.md'), '# world.md\n');
  const store = new Store(join(root, 's.sqlite'));
  const bus = new SignalBus();
  const item = (id: string, type: 'decide' | 'finding', landing: string | null) => store.insertItem({
    id, type, goalId: null, reportId: null, handId: null, status: 'pending', title: `t-${id}`, detail: null, source: 'hand', badges: [],
    rLevel: null, capability: null, options: null, whyNow: null, nudge: 1, landing, undo: null,
    createdAt: new Date().toISOString(), publishedAt: null, reaction: null, reactedAt: null,
  });
  item('d1', 'decide', JSON.stringify({ kind: 'git.merge', repo, worktree: wt, branch, into: 'main' }));
  item('f1', 'finding', null);
  const out = applyReactions(store, bus, mem, {
    kind: 'react', id: 'r1', note: '太早了',
    picks: [{ itemId: 'd1', reaction: 'Y' }, { itemId: 'f1', reaction: 'A' }, { itemId: 'f1', reaction: 'Y' }],
  });
  assert.deepEqual(out.map((o) => o.ok), [true, true, false]);
  assert.equal(store.getItem('d1')?.status, 'reacted');
  assert.ok(store.getItem('d1')?.undo);
  assert.equal(readFileSync(join(repo, 'f.txt'), 'utf8'), 'a\nb\n');
  assert.match(readFileSync(join(mem, 'known.md'), 'utf8'), /\[A 已知\] t-f1/);
  assert.match(readFileSync(join(mem, 'world.md'), 'utf8'), /## 时机反馈\n\n- .* 太早了/);
  assert.equal(bus.drain()[0]?.type, 'user.reacted');
  store.close();
  rmSync(root, { recursive: true, force: true });
});
