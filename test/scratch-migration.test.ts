import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';
import type { Hand } from '../src/shared/types.ts';

// v15 → v16：hands.isolation 的 CHECK 加 scratch。重建表时 v11 加的 verify_cmd、scale、base_sha 三列和数据都要带过去

const OLD_HANDS = `CREATE TABLE hands (
  id TEXT PRIMARY KEY, goal_id TEXT, thread_id TEXT,
  state TEXT NOT NULL CHECK(state IN ('queued', 'working', 'finished', 'blocked', 'failed', 'stopped', 'lost')),
  what TEXT NOT NULL, why TEXT NOT NULL,
  isolation TEXT NOT NULL CHECK(isolation IN ('worktree', 'read_only', 'copy', 'sidecar')),
  network INTEGER NOT NULL DEFAULT 1, worktree TEXT, branch TEXT, base_branch TEXT, budget_tokens INTEGER, tokens_used INTEGER NOT NULL DEFAULT 0,
  started_at TEXT, finished_at TEXT, report TEXT, risk TEXT, changes TEXT, turn_id TEXT, wake_id TEXT, disposed INTEGER NOT NULL DEFAULT 0, repo TEXT, verification TEXT, dir TEXT,
  verify_cmd TEXT, scale TEXT, base_sha TEXT,
  FOREIGN KEY (goal_id) REFERENCES goals(id) ON DELETE SET NULL)`;

test('迁移 v15 → v16：旧手的数据与 verify_cmd、scale、base_sha 都带过去；scratch 能写入，别的值仍被 CHECK 拦住', () => {
  const path = join(tmp('mig16'), 's.sqlite');
  const seed = new Store(path);
  const raw = seed.raw();
  raw.pragma('foreign_keys = OFF');
  raw.exec('DROP TABLE hands');
  raw.exec(OLD_HANDS);
  raw.prepare(`INSERT INTO hands (id, state, what, why, isolation, network, verify_cmd, scale, base_sha, dir) VALUES (?, 'finished', '老手', 'y', 'copy', 0, ?, ?, ?, ?)`)
    .run('hand-old', 'pnpm test', JSON.stringify({ files: 1, insertions: 2, deletions: 0, baseSha: null, drift: null }), 'abc123', '/tmp/notes');
  raw.pragma('user_version = 15');
  assert.doesNotMatch((raw.prepare(`SELECT sql FROM sqlite_master WHERE name='hands'`).get() as { sql: string }).sql, /scratch/, '前置条件：确实是旧表');
  seed.close();

  const store = new Store(path);
  assert.equal(store.raw().pragma('user_version', { simple: true }), 16);
  assert.match((store.raw().prepare(`SELECT sql FROM sqlite_master WHERE name='hands'`).get() as { sql: string }).sql, /'scratch'/);
  const old = store.getHand('hand-old')!;
  assert.equal(old.isolation, 'copy');
  assert.equal(old.verifyCmd, 'pnpm test');
  assert.equal(old.baseSha, 'abc123');
  assert.equal(old.dir, '/tmp/notes');
  assert.equal(old.scale?.insertions, 2);

  const base: Hand = { id: 'hand-new', goalId: null, threadId: null, state: 'queued', what: '缩图', why: 'y', isolation: 'scratch', network: false, worktree: null, branch: null, baseBranch: null, budgetTokens: null, tokensUsed: 0, startedAt: null, finishedAt: null, report: null, risk: null, changes: null, turnId: null, wakeId: null, disposed: false, repo: null, dir: null, verification: null };
  store.insertHand(base);
  assert.equal(store.getHand('hand-new')?.isolation, 'scratch');
  assert.throws(() => store.insertHand({ ...base, id: 'hand-bad', isolation: 'nope' as never }), /CHECK/);
  assert.equal(store.listHands({ state: ['queued'] }).length, 1);
  store.close();

  const again = new Store(path);
  assert.equal(again.getHand('hand-new')?.isolation, 'scratch', '重开不再迁移，数据还在');
  again.close();
});
