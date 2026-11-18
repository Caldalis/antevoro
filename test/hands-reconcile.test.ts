import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { WorktreeManager, secretPaths, readOnlyThread } from '../src/daemon/worktree.ts';
import { CopyManager } from '../src/daemon/copydir.ts';
import { HandManager } from '../src/daemon/hands.ts';
import type { Hand } from '../src/shared/types.ts';
import { ensureStoreDefaults, DEFAULT_GOAL_ID } from '../src/daemon/init.ts';

// 2026-10-30 阶段 II 第一天暴露的三处：重启后在跑的手只 resume 不续跑、刚派出的手被平时对账当成重启残留、只读线程读得到凭据

function fakeApp() {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const api = {
    threadStart: async (p: Record<string, unknown>) => { calls.push({ method: 'thread/start', params: p }); return { thread: { id: 'thr-new' } }; },
    threadResume: async (p: Record<string, unknown>) => { calls.push({ method: 'thread/resume', params: p }); if (p.threadId === 'gone') throw new Error('thread not found'); return { thread: { id: p.threadId } }; },
    turnStart: async (p: Record<string, unknown>) => { calls.push({ method: 'turn/start', params: p }); return { turn: { id: `turn-${calls.length}`, status: 'inProgress' } }; },
    turnInterrupt: async (threadId: string) => { calls.push({ method: 'turn/interrupt', params: { threadId } }); return {}; },
  };
  return { api, calls };
}

function setup() {
  const dir = tmp('hands');
  const store = new Store(join(dir, 's.sqlite'));
  const bus = new SignalBus();
  const charter = join(dir, 'hand-charter.md');
  writeFileSync(charter, '# hand');
  const ws = join(dir, 'ws'); mkdirSync(join(ws, 'notes'), { recursive: true });
  const fake = fakeApp();
  const hm = new HandManager({
    store, appServer: fake.api as never, config: { models: { hand: { model: 'm', provider: 'p' } } } as never,
    worktrees: new WorktreeManager(join(dir, 'wts'), () => []), copies: new CopyManager(join(dir, 'cps'), () => []), workspace: new Workspace([ws]),
    codexHome: dir, charterPath: charter, bus, guard: new Guard(store), attention: () => 'gap', log: () => {},
  });
  return { dir, store, bus, ws, hm, fake };
}

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const hand = (id: string, over: Partial<Hand>): Hand => ({
  id, goalId: null, threadId: 'thr-1', state: 'working', what: 'w', why: 'y', isolation: 'read_only', network: true, worktree: null, branch: null, baseBranch: null,
  budgetTokens: null, tokensUsed: 0, startedAt: minutesAgo(5), finishedAt: null, report: null, risk: null, changes: null, turnId: 'turn-old', wakeId: null, disposed: false,
  repo: null, dir: null, verification: null, ...over,
});

test('重启对账：queued 的手标失败；working 的手接回线程、再起一个 turn 续跑，权限档再给一遍', async () => {
  const { store, bus, hm, fake, ws } = setup();
  store.insertHand(hand('h-q', { state: 'queued', threadId: null }));
  store.insertHand(hand('h-w', { dir: join(ws, 'notes') }));
  await hm.reconcile(true);
  assert.equal(store.getHand('h-q')?.state, 'failed');
  assert.match(store.getHand('h-q')?.report ?? '', /还没起来/);
  const resume = fake.calls.find((c) => c.method === 'thread/resume')!;
  assert.equal(resume.params.threadId, 'thr-1');
  assert.equal(resume.params.permissions, 'hand');
  assert.equal(resume.params.cwd, join(ws, 'notes'), '只读手的工作目录从 dir 恢复');
  const cfg = resume.params.config as Record<string, unknown>;
  assert.equal(cfg['permissions.hand.extends'], ':read-only');
  const turn = fake.calls.find((c) => c.method === 'turn/start')!;
  assert.match(JSON.stringify(turn.params.input), /接着完成任务/);
  const w = store.getHand('h-w')!;
  assert.equal(w.state, 'working');
  assert.equal(w.turnId, 'turn-2', '新 turn 记下来，完成通知才对得上');
  assert.ok(!bus.drain().some((s) => s.key === 'h-w'), '接回成功不发信号');
  // 再对账一次：已接回的不再 resume
  await hm.reconcile();
  assert.equal(fake.calls.filter((c) => c.method === 'thread/resume').length, 1);
  store.close();
});

test('平时对账：刚派出还在起线程的手不算重启残留；派出 10 分钟还没起来才失败', async () => {
  const { store, hm } = setup();
  store.insertHand(hand('h-fresh', { state: 'queued', threadId: null, startedAt: minutesAgo(1) }));
  store.insertHand(hand('h-stuck', { state: 'queued', threadId: null, startedAt: minutesAgo(11) }));
  await hm.reconcile();
  assert.equal(store.getHand('h-fresh')?.state, 'queued');
  assert.equal(store.getHand('h-stuck')?.state, 'failed');
  assert.match(store.getHand('h-stuck')?.report ?? '', /10 分钟还没起来/);
  store.close();
});

test('接不回线程：worktree 的手标 lost 并保留 worktree，只读的手直接失败；都叫醒心智', async () => {
  const { store, bus, hm, dir } = setup();
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
  const repo = join(dir, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env });
  writeFileSync(join(repo, 'f.txt'), 'a\n');
  execFileSync('git', ['add', '.'], { cwd: repo, env }); execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo, env });
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'work/x', join(dir, 'wt'), 'main'], { cwd: repo, env });
  store.insertHand(hand('h-wt', { threadId: 'gone', isolation: 'worktree', worktree: join(dir, 'wt'), branch: 'work/x', baseBranch: 'main', repo }));
  store.insertHand(hand('h-ro', { threadId: 'gone' }));
  await hm.reconcile(true);
  assert.equal(store.getHand('h-wt')?.state, 'lost');
  assert.match(store.getHand('h-wt')?.report ?? '', /worktree 保留/);
  assert.equal(store.getHand('h-ro')?.state, 'failed');
  const sigs = bus.drain();
  assert.deepEqual(sigs.map((s) => s.key).sort(), ['h-ro', 'h-wt']);
  store.close();
});

test('超时从接回那一刻重新算：跑了 30 分钟被重启、接回后 19 分钟不算超时', async () => {
  const { store, hm, fake } = setup();
  store.insertHand(hand('h-long', { startedAt: minutesAgo(30) }));
  await hm.reconcile(true);
  assert.equal(store.getHand('h-long')?.state, 'working');
  const realNow = Date.now;
  Date.now = () => realNow() + 19 * 60_000;
  try {
    await hm.reconcile();
    assert.equal(store.getHand('h-long')?.state, 'working', '按派出时刻算已 49 分钟，按接回算 19 分钟');
    Date.now = () => realNow() + 46 * 60_000;
    await hm.reconcile();
    assert.equal(store.getHand('h-long')?.state, 'failed');
    assert.ok(fake.calls.some((c) => c.method === 'turn/interrupt'));
  } finally { Date.now = realNow; }
  store.close();
});

test('睡着的时间不算手的超时：跑了 10 分钟睡 8 小时，醒来按 10 分钟算', async () => {
  const { store, hm, fake } = setup();
  store.insertHand(hand('h-sleep', { startedAt: minutesAgo(0) }));
  await hm.reconcile(true);   // 接回：超时从这一刻算
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 10 * 60_000 + 8 * 3_600_000;   // 跑了 10 分钟，然后睡了 8 小时
    hm.excuseSleep(8 * 3_600_000);
    await hm.reconcile();
    assert.equal(store.getHand('h-sleep')?.state, 'working', '按墙钟算 8 小时 10 分，扣掉睡着的只有 10 分');
    Date.now = () => realNow() + 46 * 60_000 + 8 * 3_600_000;
    await hm.reconcile();
    assert.equal(store.getHand('h-sleep')?.state, 'failed', '醒来再跑 36 分钟就到 45 分钟了');
    assert.ok(fake.calls.some((c) => c.method === 'turn/interrupt'));
  } finally { Date.now = realNow; }
  store.close();
});

test('派只读手到工作区内不是仓库的目录：工作目录记在 dir 里', async () => {
  const { store, hm, ws } = setup();
  const r = await hm.dispatch({ goalId: null, repo: join(ws, 'notes'), dir: null, what: 'w', why: 'y', isolation: 'read_only', network: false, budgetTokens: null, deadline: null, freshThread: false, wakeId: 'wake-1' });
  assert.ok(r.ok);
  await new Promise((res) => setTimeout(res, 50));
  const h = store.getHand((r as { handId: string }).handId)!;
  assert.equal(h.state, 'working');
  assert.equal(h.dir, join(ws, 'notes'));
  await hm.reconcile();
  assert.equal(store.getHand(h.id)?.state, 'working', '刚起来的手不被平时对账动');
  store.close();
});

test('fresh_thread：同一目标上之前的手的报告默认写进任务，fresh 的手不带（投机的几种做法互不读对方）', async () => {
  const { store, hm, fake, ws } = setup();
  ensureStoreDefaults(store, new Guard(store), new Date());
  store.insertHand(hand('h-prior', { goalId: DEFAULT_GOAL_ID, state: 'finished', what: '滑动窗口', report: '滑动窗口做完了，测试 27/27', finishedAt: minutesAgo(1) }));
  const base = { goalId: DEFAULT_GOAL_ID, repo: join(ws, 'notes'), dir: null, why: 'y', isolation: 'read_only' as const, network: false, budgetTokens: null, deadline: null, wakeId: 'wake-1' };
  const assignment = async (freshThread: boolean) => {
    const before = fake.calls.length;
    const r = await hm.dispatch({ ...base, what: freshThread ? '令牌桶' : '接着看', freshThread });
    assert.ok(r.ok);
    await new Promise((res) => setTimeout(res, 50));
    return JSON.stringify(fake.calls.slice(before).find((c) => c.method === 'turn/start')!.params.input);
  };
  assert.match(await assignment(false), /这个目标上之前的手[\s\S]*滑动窗口做完了/);
  const fresh = await assignment(true);
  assert.doesNotMatch(fresh, /这个目标上之前的手/);
  assert.doesNotMatch(fresh, /滑动窗口做完了/);
  store.close();
});

test('凭据禁读清单：公司 CLI 的令牌也在；只读线程的权限档带同一份清单、关网', () => {
  const h = homedir();
  const deny = secretPaths(['/r']);
  for (const p of ['.config/appctl', '.hcloud', '.kube', '.docker', '.ssh', '.claude.json', '.cache/huggingface/token']) assert.ok(deny.includes(join(h, p)), p);
  assert.ok(deny.includes('/r/codex-key.md'));
  const t = readOnlyThread('chief', ['/r']);
  assert.equal(t.permissions, 'chief');
  assert.equal(t.config['permissions.chief.extends'], ':read-only');
  assert.equal(t.config['permissions.chief.network.enabled'], false);
  const fs = t.config['permissions.chief.filesystem'] as Record<string, string>;
  assert.equal(fs[join(h, '.config', 'appctl')], 'none');
  assert.equal(fs[join(h, '.antevoro', 'secrets')], 'none');
  assert.ok(Array.isArray(t.config['shell_environment_policy.exclude']));
});
