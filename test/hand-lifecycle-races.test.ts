import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import { Guard } from '../src/daemon/guard.ts';
import { SignalBus } from '../src/daemon/bus.ts';
import { Workspace } from '../src/daemon/workspace.ts';
import { WorktreeManager } from '../src/daemon/worktree.ts';
import { CopyManager } from '../src/daemon/copydir.ts';
import { SidecarManager } from '../src/daemon/sidecar.ts';
import { HandManager } from '../src/daemon/hands.ts';
import { Daemon } from '../src/daemon/tick.ts';
import { AppServer } from '../src/codex/appserver.ts';
import { loadConfig } from '../src/shared/config.ts';
import type { Hand, Signal } from '../src/shared/types.ts';

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@t',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@t',
};

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, env: GIT_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (fn: () => boolean, ms = 4000): Promise<void> => {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('等待超时');
    await sleep(15);
  }
};

function makeRepo(root: string, name = 'repo'): string {
  const repo = join(root, name);
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env: GIT_ENV });
  writeFileSync(join(repo, 'a.txt'), 'init\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  return repo;
}

function makeHand(id: string, over: Partial<Hand> = {}): Hand {
  return {
    id, goalId: null, threadId: 'thr-1', state: 'working', what: 'w', why: 'y', isolation: 'read_only',
    network: true, worktree: null, branch: null, baseBranch: null, budgetTokens: null, tokensUsed: 0,
    startedAt: new Date().toISOString(), finishedAt: null, report: null, risk: null, changes: null,
    turnId: 'turn-1', wakeId: null, disposed: false, repo: null, dir: null, verification: null, ...over,
  };
}

test('Issue 1: launch() 期间早到的工具调用、token、agentMessage 与 turn/completed 不被丢弃', async () => {
  const dir = tmp('hand-race-launch');
  const store = new Store(join(dir, 's.sqlite'));
  const bus = new SignalBus();
  const signals: Signal[] = [];
  bus.subscribe((s) => signals.push(s));
  const charter = join(dir, 'hand.md');
  writeFileSync(charter, '# hand');
  const ws = join(dir, 'ws');
  mkdirSync(join(ws, 'notes'), { recursive: true });

  const webCalls: Array<{ query: string; by: unknown }> = [];
  const web = {
    search: async (a: { query: string }, by: unknown) => {
      webCalls.push({ query: a.query, by });
      return { ok: true as const, results: 'hit' };
    },
    fetch: async () => ({ ok: true as const, text: 'body' }),
  };

  let hm!: HandManager;
  let earlyToolRes: unknown = null;
  let turnMode: 'early-notify' | 'already-terminal' | 'halt-mid-turnstart' = 'early-notify';
  let releaseTurnStart: (() => void) | undefined;
  const interrupted: Array<{ threadId: string; turnId: string }> = [];
  let seq = 0;

  const app = {
    threadStart: async () => ({ thread: { id: `thr-${++seq}` } }),
    threadResume: async (p: { threadId: string }) => ({ thread: { id: p.threadId } }),
    turnStart: async (p: { threadId: string }) => {
      const turnId = `turn-${seq}`;
      if (turnMode === 'early-notify') {
        // 模拟 codex 在 turnStart 响应微任务恢复前即下发 tool/call、token、agentMessage 与 turn/completed
        earlyToolRes = await hm.onToolCall({ threadId: p.threadId, turnId, callId: 'c1', namespace: null, tool: 'web_search', arguments: { query: 'early' } });
        hm.onNotification('thread/tokenUsage/updated', { threadId: p.threadId, turnId, tokenUsage: { total: { totalTokens: 88 }, last: { totalTokens: 88 } } });
        hm.onNotification('item/completed', { threadId: p.threadId, turnId, item: { type: 'agentMessage', id: 'm1', text: '早到报告' } });
        hm.onNotification('turn/completed', { threadId: p.threadId, turn: { id: turnId, status: 'completed' } });
        return { turn: { id: turnId, status: 'inProgress' } };
      }
      if (turnMode === 'already-terminal') {
        return { turn: { id: turnId, status: 'failed', error: { message: 'boom' } } };
      }
      await new Promise<void>((r) => { releaseTurnStart = r; });
      return { turn: { id: turnId, status: 'inProgress' } };
    },
    turnInterrupt: async (threadId: string, turnId: string) => {
      interrupted.push({ threadId, turnId });
      return {};
    },
  };

  let halted = false;
  hm = new HandManager({
    store, appServer: app as never, config: { home: dir, models: { hand: { model: 'm', provider: 'p' } } } as never,
    worktrees: new WorktreeManager(join(dir, 'wts'), () => []), copies: new CopyManager(join(dir, 'cps'), () => []),
    workspace: new Workspace([ws]), codexHome: dir, charterPath: charter, bus, guard: new Guard(store),
    attention: () => 'gap', halted: () => halted, log: () => {}, web: web as never,
  });

  // 1a) 早到的 tool/call + agentMessage + token + turn/completed
  const d1 = await hm.dispatch({ goalId: null, repo: join(ws, 'notes'), dir: null, what: '早到测试', why: 'y', isolation: 'read_only', network: true, budgetTokens: null, deadline: null, freshThread: false, wakeId: 'w1' });
  assert.ok(d1.ok);
  const id1 = d1.handId;
  await until(() => store.getHand(id1)?.state === 'finished');
  assert.ok(earlyToolRes !== null, 'await turnStart 期间的工具调用必须查得到手');
  assert.equal(webCalls.length, 1);
  assert.deepEqual(webCalls[0], { query: 'early', by: { kind: 'hand', ref: id1 } });
  const h1 = store.getHand(id1)!;
  assert.equal(h1.tokensUsed, 88);
  assert.match(h1.report ?? '', /早到报告/);
  assert.ok(signals.some((s) => s.key === id1 && s.type === 'hand.finished'));

  // 1b) turnStart 直接返回终态 failed（无额外通知）
  turnMode = 'already-terminal';
  const d2 = await hm.dispatch({ goalId: null, repo: join(ws, 'notes'), dir: null, what: '终态测试', why: 'y', isolation: 'read_only', network: false, budgetTokens: null, deadline: null, freshThread: false, wakeId: 'w2' });
  assert.ok(d2.ok);
  await until(() => store.getHand(d2.handId)?.state === 'failed');
  assert.match(store.getHand(d2.handId)?.report ?? '', /boom/);

  // 1c) await turnStart 期间发生急停 stopAll：恢复后必须 interrupt 新 turn 且不进入 working/complete
  turnMode = 'halt-mid-turnstart';
  const d3 = await hm.dispatch({ goalId: null, repo: join(ws, 'notes'), dir: null, what: '中途急停', why: 'y', isolation: 'read_only', network: false, budgetTokens: null, deadline: null, freshThread: false, wakeId: 'w3' });
  assert.ok(d3.ok);
  await until(() => releaseTurnStart !== undefined);
  halted = true;
  await hm.stopAll('用户紧急停止');
  hm.onNotification('turn/completed', { threadId: `thr-${seq}`, turn: { id: `turn-${seq}`, status: 'interrupted' } });
  releaseTurnStart!();
  await sleep(40);
  assert.equal(store.getHand(d3.handId)?.state, 'stopped');
  assert.ok(interrupted.some((x) => x.turnId === `turn-${seq}`), '中途被停的 turnStart 返回后必须立即 interrupt');
  store.close();
});

test('Issue 2: stop/stopAll/reconcile 在 turnInterrupt 返回前收到 turn/completed 时不触发 complete/commit/verify 或唤醒心智', async () => {
  const dir = tmp('hand-race-stop');
  const repo = makeRepo(dir);
  const store = new Store(join(dir, 's.sqlite'));
  const bus = new SignalBus();
  const signals: Signal[] = [];
  bus.subscribe((s) => signals.push(s));
  const charter = join(dir, 'hand.md');
  writeFileSync(charter, '# hand');
  const worktrees = new WorktreeManager(join(dir, 'wts'), () => [repo]);
  const sidecars = new SidecarManager(join(dir, 'scs'), () => [repo]);

  let hm!: HandManager;
  const app = {
    threadStart: async () => ({ thread: { id: 'thr-x' } }),
    threadResume: async (p: { threadId: string }) => ({ thread: { id: p.threadId } }),
    turnStart: async () => ({ turn: { id: 'turn-x', status: 'inProgress' } }),
    turnInterrupt: async (threadId: string, turnId: string) => {
      // 模拟真实 codex：在 turn/interrupt 响应回来前先发出 turn/completed (interrupted)
      hm.onNotification('turn/completed', { threadId, turn: { id: turnId, status: 'interrupted' } });
      await sleep(20);
      return {};
    },
  };

  hm = new HandManager({
    store, appServer: app as never, config: { home: dir, models: { hand: { model: 'm', provider: 'p' } } } as never,
    worktrees, copies: new CopyManager(join(dir, 'cps'), () => [repo]), sidecars,
    workspace: new Workspace([repo]), codexHome: dir, charterPath: charter, bus, guard: new Guard(store),
    attention: () => 'gap', log: () => {},
  });

  // 2a) 静默 stopAll 停旁路手：绝不能走 complete() 唤醒心智
  const sc = sidecars.create(repo, 'h-side');
  store.insertHand(makeHand('h-side', { isolation: 'sidecar', threadId: 'thr-side', turnId: 'tu-side', repo, worktree: sc.path, baseBranch: sc.branch }));
  await hm.stopAll('用户回来了', (h) => h.isolation === 'sidecar', true);
  await sleep(30);
  assert.equal(store.getHand('h-side')?.state, 'stopped');
  assert.equal(store.getHand('h-side')?.disposed, true);
  assert.equal(existsSync(sc.path), false);
  assert.equal(signals.filter((s) => s.key === 'h-side').length, 0, '静默停旁路手不得发任何信号唤醒心智');

  // 2b) stopAll（紧急停止）停 worktree 手：不得补 commit 或跑 verify
  const wt1 = worktrees.create(repo, 'h-halt');
  const head1 = git(wt1.path, 'rev-parse', 'HEAD');
  writeFileSync(join(wt1.path, 'dirty.txt'), 'uncommitted\n');
  store.insertHand(makeHand('h-halt', {
    isolation: 'worktree', threadId: 'thr-halt', turnId: 'tu-halt', repo, worktree: wt1.path,
    branch: wt1.workBranch, baseBranch: wt1.baseBranch, baseSha: wt1.baseSha, verifyCmd: 'echo should-not-run > verified.flag',
  }));
  await hm.stopAll('用户紧急停止');
  await sleep(40);
  assert.equal(store.getHand('h-halt')?.state, 'stopped');
  assert.equal(git(wt1.path, 'rev-parse', 'HEAD'), head1, 'HALT 时绝不能走 complete() 补提交');
  assert.equal(existsSync(join(wt1.path, 'verified.flag')), false, 'HALT 时绝不能跑 verify');
  assert.equal(signals.filter((s) => s.key === 'h-halt').length, 1, '只应有 stopAll 的一条停止信号，不能再发 hand.failed');

  // 2c) 手动 stop() 停 worktree 手：同样不得补 commit、跑 verify 或发失败信号
  const wt2 = worktrees.create(repo, 'h-manual');
  const head2 = git(wt2.path, 'rev-parse', 'HEAD');
  writeFileSync(join(wt2.path, 'dirty2.txt'), 'wip\n');
  store.insertHand(makeHand('h-manual', {
    isolation: 'worktree', threadId: 'thr-manual', turnId: 'tu-manual', repo, worktree: wt2.path,
    branch: wt2.workBranch, baseBranch: wt2.baseBranch, baseSha: wt2.baseSha, verifyCmd: 'echo bad > verified2.flag',
  }));
  const stopRes = await hm.stop('h-manual', '改方向了');
  await sleep(40);
  assert.equal(stopRes.ok, true);
  assert.equal(store.getHand('h-manual')?.state, 'stopped');
  assert.equal(git(wt2.path, 'rev-parse', 'HEAD'), head2, '手动停止绝不能走 complete() 补提交');
  assert.equal(existsSync(join(wt2.path, 'verified2.flag')), false);
  assert.equal(signals.filter((s) => s.key === 'h-manual').length, 0);

  // 2d) reconcile() 超时打断：不得被早到 turn/completed 抢跑 complete() 覆盖超时报告或补提交
  const wt3 = worktrees.create(repo, 'h-stall');
  const head3 = git(wt3.path, 'rev-parse', 'HEAD');
  writeFileSync(join(wt3.path, 'dirty3.txt'), 'wip\n');
  store.insertHand(makeHand('h-stall', {
    isolation: 'worktree', threadId: 'thr-stall', turnId: 'tu-stall', repo, worktree: wt3.path,
    branch: wt3.workBranch, baseBranch: wt3.baseBranch, baseSha: wt3.baseSha, verifyCmd: 'echo bad > verified3.flag',
  }));
  await hm.reconcile(true); // 先接回使 attached 包含 h-stall
  const realNow = Date.now;
  Date.now = () => realNow() + 60 * 60_000;
  try {
    await hm.reconcile();
  } finally {
    Date.now = realNow;
  }
  await sleep(40);
  const stalled = store.getHand('h-stall')!;
  assert.equal(stalled.state, 'failed');
  assert.match(stalled.report ?? '', /没有任何进展/);
  assert.equal(git(wt3.path, 'rev-parse', 'HEAD'), head3, '超时停手绝不能补提交');
  assert.equal(existsSync(join(wt3.path, 'verified3.flag')), false);
  assert.equal(signals.filter((s) => s.key === 'h-stall').length, 1);
  store.close();
});

test('Issue 3: steer() 严格校验 turnId，旧 turn 结束不触发 complete() 或清理新 turn 正在写入的 worktree', async () => {
  const dir = tmp('hand-race-steer');
  const repo = makeRepo(dir);
  const store = new Store(join(dir, 's.sqlite'));
  const bus = new SignalBus();
  const charter = join(dir, 'hand.md');
  writeFileSync(charter, '# hand');
  const worktrees = new WorktreeManager(join(dir, 'wts'), () => [repo]);

  let turnN = 0;
  let holdSteer = false;
  let failSteer = false;
  let releaseSteer: (() => void) | undefined;
  const interrupted: Array<{ threadId: string; turnId: string }> = [];
  const app = {
    threadStart: async () => ({ thread: { id: 'thr-1' } }),
    threadResume: async (p: { threadId: string }) => ({ thread: { id: p.threadId } }),
    turnStart: async () => {
      if (holdSteer) {
        holdSteer = false;
        await new Promise<void>((r) => { releaseSteer = r; });
      }
      if (failSteer) {
        failSteer = false;
        throw new Error('steer rpc failed');
      }
      return { turn: { id: `turn-s${++turnN}`, status: 'inProgress' } };
    },
    turnInterrupt: async (threadId: string, turnId: string) => {
      interrupted.push({ threadId, turnId });
      return {};
    },
  };

  const hm = new HandManager({
    store, appServer: app as never, config: { home: dir, models: { hand: { model: 'm', provider: 'p' } } } as never,
    worktrees, copies: new CopyManager(join(dir, 'cps'), () => [repo]),
    workspace: new Workspace([repo]), codexHome: dir, charterPath: charter, bus, guard: new Guard(store),
    attention: () => 'gap', log: () => {},
  });

  // 3a) steer 成功后旧 turn 完成：worktree 干净时也不得被 complete() 删除
  const wt = worktrees.create(repo, 'h-wt');
  store.insertHand(makeHand('h-wt', {
    isolation: 'worktree', threadId: 'thr-wt', turnId: 'turn-old', repo, worktree: wt.path,
    branch: wt.workBranch, baseBranch: wt.baseBranch, baseSha: wt.baseSha,
  }));
  const sr = await hm.steer('h-wt', '改用新方案');
  assert.equal(sr.ok, true);
  assert.equal(store.getHand('h-wt')?.turnId, 'turn-s1');

  hm.onNotification('item/completed', { threadId: 'thr-wt', turnId: 'turn-old', item: { type: 'agentMessage', id: 'm0', text: '旧 turn 报告' } });
  hm.onNotification('turn/completed', { threadId: 'thr-wt', turn: { id: 'turn-old', status: 'completed' } });
  await sleep(40);
  assert.equal(store.getHand('h-wt')?.state, 'working', '旧 turn 结束绝不能让手提前收尾');
  assert.equal(existsSync(wt.path), true, '新 turn 正在使用的 worktree 绝不能被清理');

  // 新 turn 写改动并完成 -> 正常收尾并保留改动与新报告
  writeFileSync(join(wt.path, 'new-work.txt'), 'from turn-s1\n');
  hm.onNotification('item/completed', { threadId: 'thr-wt', turnId: 'turn-s1', item: { type: 'agentMessage', id: 'm1', text: '新方案完成' } });
  hm.onNotification('turn/completed', { threadId: 'thr-wt', turn: { id: 'turn-s1', status: 'completed' } });
  await until(() => store.getHand('h-wt')?.state === 'finished');
  assert.match(store.getHand('h-wt')?.report ?? '', /新方案完成/);
  assert.doesNotMatch(store.getHand('h-wt')?.report ?? '', /旧 turn 报告/);
  assert.equal(existsSync(join(wt.path, 'new-work.txt')), true);

  // 3b) steer 正在 await turnStart 期间旧 turn 结束：
  //     (i) steer 成功 -> 旧 turn 缓冲被丢弃，手继续工作
  const wt2 = worktrees.create(repo, 'h-wt2');
  store.insertHand(makeHand('h-wt2', {
    isolation: 'worktree', threadId: 'thr-wt2', turnId: 'turn-a', repo, worktree: wt2.path,
    branch: wt2.workBranch, baseBranch: wt2.baseBranch, baseSha: wt2.baseSha,
  }));
  holdSteer = true;
  const steerPromise = hm.steer('h-wt2', '补充一');
  await until(() => releaseSteer !== undefined);
  hm.onNotification('turn/completed', { threadId: 'thr-wt2', turn: { id: 'turn-a', status: 'completed' } });
  await sleep(20);
  assert.equal(store.getHand('h-wt2')?.state, 'working');
  releaseSteer!();
  releaseSteer = undefined;
  await steerPromise;
  await sleep(30);
  assert.equal(store.getHand('h-wt2')?.state, 'working');
  assert.equal(existsSync(wt2.path), true);

  //     (ii) steer 正在 await turnStart 期间当前 turn 结束，且 steer 失败 -> 补回当前 turn 收尾，不卡死
  holdSteer = true;
  failSteer = true;
  const currentTurn = store.getHand('h-wt2')!.turnId!;
  const failingSteer = hm.steer('h-wt2', '补充二');
  await until(() => releaseSteer !== undefined);
  hm.onNotification('turn/completed', { threadId: 'thr-wt2', turn: { id: currentTurn, status: 'completed' } });
  releaseSteer!();
  releaseSteer = undefined;
  await assert.rejects(failingSteer, /steer rpc failed/);
  await until(() => store.getHand('h-wt2')?.state === 'finished');

  // 3c) steer 后旧 turn 未完时 stop() 会打断新旧两个 turn
  store.insertHand(makeHand('h-both', { threadId: 'thr-both', turnId: 'turn-orig' }));
  await hm.steer('h-both', '补一句');
  const newTid = store.getHand('h-both')!.turnId!;
  await hm.stop('h-both', '不需要了');
  const stoppedTurns = interrupted.filter((x) => x.threadId === 'thr-both').map((x) => x.turnId);
  assert.ok(stoppedTurns.includes('turn-orig') && stoppedTurns.includes(newTid), 'stop() 应打断新旧全部活跃 turn');

  // 3d) steer 的新 turn 在 await turnStart 返回前就早到完成：仍能正常收尾不卡死
  store.insertHand(makeHand('h-fast-steer', { threadId: 'thr-fast', turnId: 'turn-prev' }));
  const origTurnStart = app.turnStart;
  app.turnStart = async () => {
    const id = `turn-s${++turnN}`;
    hm.onNotification('item/completed', { threadId: 'thr-fast', turnId: id, item: { type: 'agentMessage', id: 'mf', text: '秒完补充' } });
    hm.onNotification('turn/completed', { threadId: 'thr-fast', turn: { id, status: 'completed' } });
    return { turn: { id, status: 'inProgress' } };
  };
  try {
    const fastRes = await hm.steer('h-fast-steer', '马上结束');
    assert.equal(fastRes.ok, true);
    await until(() => store.getHand('h-fast-steer')?.state === 'finished');
    assert.match(store.getHand('h-fast-steer')?.report ?? '', /秒完补充/);
  } finally {
    app.turnStart = origTurnStart;
  }
  store.close();
});

test('Issue 4: app-server 重拉时复用 HandManager（swap），旧 verify() 运行期间 reconcile(true) 不并发续跑同一 worktree', async () => {
  const dir = tmp('hand-race-swap');
  const repo = makeRepo(dir);
  const store = new Store(join(dir, 's.sqlite'));
  const bus = new SignalBus();
  const charter = join(dir, 'hand.md');
  writeFileSync(charter, '# hand');
  const worktrees = new WorktreeManager(join(dir, 'wts'), () => [repo]);

  const makeMockApp = () => {
    const calls: Array<{ method: string; threadId: string }> = [];
    return {
      calls,
      api: {
        threadStart: async () => ({ thread: { id: 'thr-new' } }),
        threadResume: async (p: { threadId: string }) => { calls.push({ method: 'thread/resume', threadId: p.threadId }); return { thread: { id: p.threadId } }; },
        turnStart: async (p: { threadId: string }) => { calls.push({ method: 'turn/start', threadId: p.threadId }); return { turn: { id: `turn-${calls.length}`, status: 'inProgress' } }; },
        turnInterrupt: async () => ({}),
      },
    };
  };

  const app1 = makeMockApp();
  const app2 = makeMockApp();

  const hm = new HandManager({
    store, appServer: app1.api as never, config: { home: dir, models: { hand: { model: 'm', provider: 'p' } } } as never,
    worktrees, copies: new CopyManager(join(dir, 'cps'), () => [repo]),
    workspace: new Workspace([repo]), codexHome: dir, charterPath: charter, bus, guard: new Guard(store),
    attention: () => 'gap', log: () => {},
  });

  // 控住 verify() 的执行节奏：让 h-verifying 长时间停留在 completing 态
  let verifyStarted = false;
  let releaseVerify: (() => void) | undefined;
  (hm as unknown as { verify: () => Promise<Hand['verification']> }).verify = async () => {
    verifyStarted = true;
    await new Promise<void>((r) => { releaseVerify = r; });
    return { ok: true, command: 'test', exitCode: 0, tail: 'ok', durationMs: 10, ranAt: new Date().toISOString(), limited: null };
  };

  const wtV = worktrees.create(repo, 'h-verifying');
  writeFileSync(join(wtV.path, 'change.txt'), 'v1\n');
  store.insertHand(makeHand('h-verifying', {
    isolation: 'worktree', threadId: 'thr-v', turnId: 'tu-v', repo, worktree: wtV.path,
    branch: wtV.workBranch, baseBranch: wtV.baseBranch, baseSha: wtV.baseSha,
  }));
  store.insertHand(makeHand('h-running', { threadId: 'thr-r', turnId: 'tu-r' }));

  // 1) h-verifying 收到 turn/completed，进入 completing 并卡在 verify()
  hm.onNotification('turn/completed', { threadId: 'thr-v', turn: { id: 'tu-v', status: 'completed' } });
  await until(() => verifyStarted);
  assert.equal(store.getHand('h-verifying')?.state, 'working', 'verify 未完成前库中仍为 working');

  // 2) 正在 verify() 期间 app-server 重拉：swap + reconcile(true)
  hm.swap(app2.api as never);
  await hm.reconcile(true);

  assert.equal(app2.calls.some((c) => c.threadId === 'thr-v'), false, '正在 verify() 的手绝不能被 reconcile(true) 续跑新 turn');
  assert.equal(app2.calls.filter((c) => c.threadId === 'thr-r' && c.method === 'thread/resume').length, 1, '仍在干活的另一只手应正常接回');
  assert.equal(app2.calls.filter((c) => c.threadId === 'thr-r' && c.method === 'turn/start').length, 1);

  // 正在 verify() 期间 steer 也必须被拒
  const steerDuringVerify = await hm.steer('h-verifying', '加一行');
  assert.equal(steerDuringVerify.ok, false);

  // 3) 放行 verify()：h-verifying 正常收尾为 finished 且带验证结果
  releaseVerify!();
  await until(() => store.getHand('h-verifying')?.state === 'finished');
  assert.equal(store.getHand('h-verifying')?.verification?.ok, true);
  store.close();
});

test('Issue 4 (Daemon.startAppServer): 重拉 app-server 时保留同一个 HandManager 实例而非重建', async () => {
  const home = tmp('daemon-swap-hands');
  const ws = join(home, 'ws');
  mkdirSync(ws, { recursive: true });
  const cfg = loadConfig(home);
  const daemon = new Daemon({ config: cfg, workspaceRoots: [ws], log: () => {} });
  const d = daemon as unknown as {
    startAppServer(): Promise<void>;
    hands: HandManager;
    appServer: AppServer;
  };
  const origStart = AppServer.prototype.start;
  AppServer.prototype.start = async function () { this.alive = true; };
  try {
    await d.startAppServer();
    const firstHands = d.hands;
    const firstApp = d.appServer;
    const completingSet = (firstHands as unknown as { completing: Set<string> }).completing;
    completingSet.add('hand-in-verify');

    // 模拟 app-server 重启时再次调用 startAppServer()
    await d.startAppServer();
    assert.equal(d.hands, firstHands, 'startAppServer 重拉时必须复用同一个 HandManager 实例');
    assert.notEqual(d.appServer, firstApp, '应切换到新的 AppServer 实例');
    assert.equal((d.hands as unknown as { d: { appServer: AppServer } }).d.appServer, d.appServer);
    assert.equal(completingSet.has('hand-in-verify'), true, '重拉后 completing 集合必须保留');
  } finally {
    AppServer.prototype.start = origStart;
    daemon.stop();
  }
});
