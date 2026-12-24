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
import { HandManager } from '../src/daemon/hands.ts';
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

  turnMode = 'already-terminal';
  const d2 = await hm.dispatch({ goalId: null, repo: join(ws, 'notes'), dir: null, what: '终态测试', why: 'y', isolation: 'read_only', network: false, budgetTokens: null, deadline: null, freshThread: false, wakeId: 'w2' });
  assert.ok(d2.ok);
  await until(() => store.getHand(d2.handId)?.state === 'failed');
  assert.match(store.getHand(d2.handId)?.report ?? '', /boom/);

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
    turnInterrupt: async () => ({}),
  };

  const hm = new HandManager({
    store, appServer: app as never, config: { home: dir, models: { hand: { model: 'm', provider: 'p' } } } as never,
    worktrees, copies: new CopyManager(join(dir, 'cps'), () => [repo]),
    workspace: new Workspace([repo]), codexHome: dir, charterPath: charter, bus, guard: new Guard(store),
    attention: () => 'gap', log: () => {},
  });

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

  writeFileSync(join(wt.path, 'new-work.txt'), 'from turn-s1\n');
  hm.onNotification('item/completed', { threadId: 'thr-wt', turnId: 'turn-s1', item: { type: 'agentMessage', id: 'm1', text: '新方案完成' } });
  hm.onNotification('turn/completed', { threadId: 'thr-wt', turn: { id: 'turn-s1', status: 'completed' } });
  await until(() => store.getHand('h-wt')?.state === 'finished');
  assert.match(store.getHand('h-wt')?.report ?? '', /新方案完成/);
  assert.doesNotMatch(store.getHand('h-wt')?.report ?? '', /旧 turn 报告/);
  assert.equal(existsSync(join(wt.path, 'new-work.txt')), true);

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
