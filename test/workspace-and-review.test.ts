import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { detectVerifyCommand } from '../src/daemon/verify.ts';
import { reviewGoals } from '../src/daemon/goals-review.ts';
import { computeMetrics } from '../src/cli/metrics.ts';
import { Store } from '../src/store/repo.ts';
import { Inbox } from '../src/daemon/inbox.ts';
import { Guard } from '../src/daemon/guard.ts';
import { ensureStoreDefaults, DEFAULT_GOAL_ID } from '../src/daemon/init.ts';
import { defaultAuthority } from '../src/daemon/tools/goals.ts';
import { DEFAULT_GUARD, type Goal } from '../src/shared/types.ts';

// 测试用执行器：shell 直接本机跑
const EXEC = { shell: async (cwd: string, cmd: string) => { const { execFileSync } = await import('node:child_process'); try { const stdout = execFileSync('/bin/zsh', ['-c', cmd], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); return { exitCode: 0, stdout, stderr: '', durationMs: 1, timedOut: false }; } catch (e) { const err = e as { status?: number; stdout?: string; stderr?: string }; return { exitCode: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '', durationMs: 1, timedOut: false }; } } };

const initRepo = (p: string) => { mkdirSync(p, { recursive: true }); execFileSync('git', ['init', '-q', '-b', 'main', p]); };

test('工作区：发现 roots 下的仓库，跳过 node_modules，按名字或路径解析，多个时要指明', () => {
  const root = tmp('ws');
  initRepo(join(root, 'alpha')); initRepo(join(root, 'nested', 'beta')); initRepo(join(root, 'alpha', 'node_modules', 'junk'));
  mkdirSync(join(root, 'plain'));
  const ws = new Workspace([root]);
  assert.deepEqual(ws.repos().map((r) => r.name), ['alpha', 'beta']);
  assert.equal(ws.contains(join(root, 'plain', 'x')), true);
  assert.equal(ws.contains('/etc'), false);
  assert.equal(ws.repoFor(join(root, 'nested', 'beta', 'src', 'a.ts'))?.name, 'beta');
  assert.equal(ws.repoFor(join(root, 'plain')), null);
  assert.equal(ws.resolveRepo(null).ok, false, '两个仓库，不指明就拒绝');
  const byName = ws.resolveRepo('beta'); assert.ok(byName.ok && byName.repo.path === join(root, 'nested', 'beta'));
  const byPath = ws.resolveRepo(join(root, 'alpha')); assert.ok(byPath.ok && byPath.repo.name === 'alpha');
  assert.equal(ws.resolveRepo('gamma').ok, false);
  const single = new Workspace([join(root, 'nested')]);
  const only = single.resolveRepo(null); assert.ok(only.ok && only.repo.name === 'beta', '只有一个仓库可以不给');
});

test('机器验证命令按仓库约定探测：pnpm/npm 的 test 脚本、Cargo、pytest、Makefile；没有就 null', () => {
  const root = tmp('verify');
  const mk = (name: string, files: Record<string, string>) => { const d = join(root, name); mkdirSync(d); for (const [f, c] of Object.entries(files)) writeFileSync(join(d, f), c); return d; };
  assert.deepEqual(detectVerifyCommand(mk('pnpm', { 'package.json': '{"scripts":{"test":"node --test"}}', 'pnpm-lock.yaml': '' })), ['pnpm', 'test']);
  assert.deepEqual(detectVerifyCommand(mk('npm', { 'package.json': '{"scripts":{"test":"jest"}}' })), ['npm', 'test']);
  assert.equal(detectVerifyCommand(mk('notest', { 'package.json': '{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}' })), null);
  assert.deepEqual(detectVerifyCommand(mk('rust', { 'Cargo.toml': '[package]' })), ['cargo', 'test', '--quiet']);
  assert.deepEqual(detectVerifyCommand(mk('py', { 'pyproject.toml': '[tool.pytest.ini_options]\n' })), ['python3', '-m', 'pytest', '-q']);
  assert.deepEqual(detectVerifyCommand(mk('make', { Makefile: 'test:\n\tgo test ./...\n' })), ['make', 'test']);
  assert.deepEqual(detectVerifyCommand(mk('gradle', { 'build.gradle.kts': '', gradlew: '' })), ['sh', './gradlew', 'test', '--console=plain', '-q']);
  assert.deepEqual(detectVerifyCommand(mk('maven', { 'pom.xml': '<project/>' })), ['mvn', '-q', '-B', 'test']);
  assert.deepEqual(detectVerifyCommand(mk('cmake', { 'CMakeLists.txt': '' })), null);   // 没有 build 目录就不猜
  assert.equal(detectVerifyCommand(mk('empty', { 'README.md': '' })), null);
  // 构建文件只在子目录：voice-data-platform 那种根 + cli/go.mod
  const nested = mk('nested', { 'README.md': '' });
  mkdirSync(join(nested, 'cli'));
  writeFileSync(join(nested, 'cli', 'go.mod'), 'module x\n');
  assert.deepEqual(detectVerifyCommand(nested), ['sh', '-c', 'cd "cli" && go test ./...']);
});

const goal = (id: string, extra: Partial<Goal>): Goal => ({ id, kind: 'small', by: 'chief', statement: id, hypothesis: 'h', serves: [DEFAULT_GOAL_ID], tags: [], dependsOn: [], roots: [], state: 'trial', priority: 50, budgetTokens: 1, authority: defaultAuthority(), record: { Y: 0, N: 0, E: 0, undo: 0, adversaryReject: 0, ignored: 0 }, history: [], createdAt: '2026-10-20T00:00:00Z', trialUntil: null, lastReportAt: null, lastAcceptedAt: null, note: null, ...extra });

test('目标的账：试用到期、像做完了、总目标久无产出、连续 Y 可提升级', () => {
  const dir = tmp('review');
  const store = new Store(join(dir, 's.sqlite'));
  ensureStoreDefaults(store, new Guard(store), new Date('2026-10-20T00:00:00Z'));
  const now = new Date('2026-10-28T12:00:00Z');
  store.insertGoal(goal('g-expired', { trialUntil: '2026-10-25T00:00:00Z', record: { Y: 2, N: 0, E: 0, undo: 0, adversaryReject: 0, ignored: 0 } }));
  store.insertGoal(goal('g-stale', { trialUntil: '2026-11-05T00:00:00Z', record: { Y: 1, N: 0, E: 0, undo: 0, adversaryReject: 0, ignored: 0 }, lastAcceptedAt: '2026-10-28T00:00:00Z' }));
  store.insertGoal(goal('g-fresh', { trialUntil: '2026-11-05T00:00:00Z', record: { Y: 1, N: 0, E: 0, undo: 0, adversaryReject: 0, ignored: 0 }, lastAcceptedAt: '2026-10-28T11:30:00Z' }));
  store.insertGoal(goal('g-top-silent', { kind: 'top', by: 'user', serves: [], state: 'active', createdAt: '2026-10-01T00:00:00Z' }));
  for (let i = 0; i < 5; i++) store.insertItem({ id: `i${i}`, type: 'decide', goalId: 'g-stale', reportId: null, handId: null, status: 'reacted', title: 't', detail: null, source: null, badges: [], rLevel: null, capability: null, options: null, whyNow: null, nudge: 0, landing: null, undo: null, createdAt: '', publishedAt: null, reaction: 'Y', reactedAt: `2026-10-2${i + 1}T00:00:00Z`, undoneAt: null });
  const r = reviewGoals(store, now, DEFAULT_GUARD);
  assert.deepEqual(r.trialExpired, ['g-expired']);
  assert.deepEqual(r.stale, ['g-stale']);
  assert.ok(r.lines.some((l) => l.startsWith('g-expired') && /被支持/.test(l)));
  assert.ok(r.lines.some((l) => l.startsWith('g-top-silent') && /天没有被用户接受/.test(l)));
  assert.deepEqual(r.promotable.map((p) => p.goalId), ['g-stale']);
  assert.ok(!r.lines.some((l) => l.startsWith('g-fresh')), '半小时前刚落地的不算做完');
  store.close();
});

test('效率指标从库里数：唤醒、有用决定、点头/完成、梯子反应率、token 按角色', () => {
  const dir = tmp('metrics');
  const store = new Store(join(dir, 's.sqlite'));
  const since = '2026-10-28T00:00:00Z';
  for (const [i, tools] of [['w1', ['recall', 'publish', 'sleep']], ['w2', ['sleep']], ['w3', ['dispatch_hand', 'sleep']]] as Array<[string, string[]]>) {
    store.insertWake({ id: i, ts: `2026-10-28T0${1}:00:00Z`, reason: [], urgent: i === 'w3', digestHash: '', flags: {} });
    store.finishWake(i, { selfNote: null, tokens: 10, durationMs: 1, outcome: '', toolCallCount: tools.length, endedWith: i === 'w2' ? 'no_sleep' : 'sleep', sleepUntil: null });
    for (const t of tools) store.insertToolCall({ id: `${i}-${t}`, wakeId: i, ts: since, tool: t, args: {}, outcome: 'accepted', result: {}, whyRejected: null, durationMs: 1 });
  }
  const item = (id: string, type: 'decide' | 'finding' | 'candidate', reaction: string | null, extra: object = {}) => store.insertItem({ id, type, goalId: null, reportId: null, handId: null, status: reaction ? 'reacted' : 'published', title: id, detail: null, source: null, badges: [], rLevel: null, capability: null, options: null, whyNow: null, nudge: 1, landing: null, undo: null, createdAt: since, publishedAt: since, reaction, reactedAt: reaction ? since : null, undoneAt: null, ...extra });
  item('d1', 'decide', 'Y', { undo: '{"kind":"git.reset"}' }); item('d2', 'decide', 'N'); item('f1', 'finding', 'A'); item('f2', 'finding', 'C'); item('c1', 'candidate', 'Y'); item('c2', 'candidate', null);
  store.insertAttention({ ts: since, state: 'gap', source: 'nudge', inboxReadAt: null, nudgeTier: 2, nudgeItemId: 'd1', reactedAfterMs: 120_000 });
  store.insertAttention({ ts: since, state: 'gap', source: 'nudge', inboxReadAt: null, nudgeTier: 2, nudgeItemId: 'd2', reactedAfterMs: null });
  store.insertLedgerEntry(since, 'tokens', null, 1000, 'chief:t1'); store.insertLedgerEntry(since, 'tokens', null, 500, 'hand:h1'); store.insertLedgerEntry(since, 'tokens', null, 70, 'replay:w1'); store.insertLedgerEntry(since, 'tokens', null, 30, 'adversary:x');
  assert.equal(store.tokensSince(since), 1530, '预算只算心智、手、对手，回放不占');
  const m = computeMetrics(store, since);
  assert.equal(m.wakes, 3); assert.equal(m.wakesWithoutDecision, 1); assert.equal(m.urgentWakes, 1); assert.equal(m.noSleepWakes, 1);
  assert.equal(m.wakesPerUsefulDecision, 1, '有用决定 3 个（Y、C、候选 Y）');
  assert.deepEqual(m.reactions, { Y: 2, N: 1, A: 1, C: 1 });
  assert.equal(m.landed, 1); assert.equal(m.nodsPerCompleted, 2);
  assert.equal(m.aRatio, 0.5); assert.equal(m.candidateConfirmRate, 1);
  assert.deepEqual(m.tiers[1], { tier: 2, delivered: 2, reacted: 1, medianDelayMin: 2 });
  assert.deepEqual(m.tokens, { chief: 1000, hands: 500, adversary: 30, replay: 70 });
  store.close();
});

test('收件箱：gap 时第 3 档能投；第 4 档不受注意状态限制但每天一条；看到后一天没反应才算被无视', async () => {
  const dir = tmp('nudge');
  const store = new Store(join(dir, 's.sqlite'));
  const guard = new Guard(store);
  ensureStoreDefaults(store, guard, new Date());
  const loud: number[] = [];
  const nudger = { deliver: (_i: unknown, tier: number) => { loud.push(tier); } };
  let attention: 'focused' | 'gap' | 'away' = 'gap';
  const inbox = new Inbox({ store, guard, attention: () => attention, workspace: new Workspace([dir]), stateDir: join(dir, 'state'), allowedHosts: [], log: () => {}, nudger: nudger as never });
  const base = { detail: null, whyNow: 'now', goalId: DEFAULT_GOAL_ID, handId: null, source: 'chief', memoryIds: [] };
  const got = (r: unknown) => (r as { delivered?: number }).delivered;
  const a = await inbox.publish({ ...base, type: 'finding', title: 'a', nudge: 3 }); assert.ok(a.ok && got(a) === 3);
  attention = 'focused';
  const b = await inbox.publish({ ...base, type: 'finding', title: 'b', nudge: 3 }); assert.ok(b.ok && b.nudge === 3 && got(b) === 1, 'focused 此刻只到 1，想要的 3 记着');
  const c = await inbox.publish({ ...base, type: 'finding', title: 'c', nudge: 4 }); assert.ok(c.ok && got(c) === 4, '第 4 档是兜底，focused 也能');
  const d = await inbox.publish({ ...base, type: 'finding', title: 'd', nudge: 4 }); assert.ok(d.ok && got(d) === 1, '第 4 档今天用完，退回按注意状态截');
  assert.deepEqual(loud, [3, 4], '只有第 3、4 档才真的送出去');
  // 被无视：用户看到了、一天以上没反应，心智撤掉时进战绩；从没看到的不算
  const old = await inbox.publish({ ...base, type: 'finding', title: 'old', nudge: 0 });
  const never = await inbox.publish({ ...base, type: 'finding', title: 'never', nudge: 0 });
  assert.ok(old.ok && never.ok);
  const ago26 = new Date(Date.now() - 26 * 3_600_000).toISOString();
  store.updateItem(old.itemId, { publishedAt: ago26, seenAt: ago26 });
  store.updateItem(never.itemId, { publishedAt: ago26 });
  inbox.drop(old.itemId, '过时了');
  assert.equal(store.getGoal(DEFAULT_GOAL_ID)!.record.ignored, 1);
  inbox.drop(never.itemId, '过时了');
  assert.equal(store.getGoal(DEFAULT_GOAL_ID)!.record.ignored, 1, '从没被看到的是没送到，不算无视');
  assert.equal(store.listEpisodes({ kinds: ['system'], limit: 50 }).find((e) => e.refId === never.itemId)!.meta.unseen, true);
  inbox.drop(a.ok ? a.itemId : '', '刚发的');
  assert.equal(store.getGoal(DEFAULT_GOAL_ID)!.record.ignored, 1, '刚发的不算无视');
  store.close();
});
