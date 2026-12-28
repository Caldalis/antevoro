import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { join } from 'node:path';
import { tmp } from './support/tmp.ts';
import { Store } from '../src/store/repo.ts';

// 10-24 到 10-26 的 v1 库的形状，只留迁移会碰到的部分
const V1 = `
CREATE TABLE goals (id TEXT PRIMARY KEY, kind TEXT NOT NULL, by TEXT NOT NULL, statement TEXT NOT NULL, hypothesis TEXT, serves TEXT NOT NULL DEFAULT '[]', tags TEXT NOT NULL DEFAULT '[]', depends_on TEXT NOT NULL DEFAULT '[]', roots TEXT NOT NULL DEFAULT '[]', state TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 99, budget_tokens INTEGER NOT NULL, authority TEXT NOT NULL, record TEXT NOT NULL, thread_id TEXT, worktree TEXT, created_at TEXT NOT NULL, trial_until TEXT, last_report_at TEXT, last_accepted_at TEXT, note TEXT);
CREATE TABLE reports (id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, thread_id TEXT NOT NULL, turn_id TEXT, ts TEXT NOT NULL, body TEXT NOT NULL, FOREIGN KEY (goal_id) REFERENCES goals(id) ON DELETE CASCADE);
CREATE TABLE items (id TEXT PRIMARY KEY, type TEXT NOT NULL, goal_id TEXT, report_id TEXT, status TEXT NOT NULL, title TEXT NOT NULL, detail TEXT, source TEXT, badges TEXT NOT NULL DEFAULT '[]', r_level TEXT, capability TEXT, options TEXT, why_now TEXT, nudge INTEGER, landing TEXT, undo TEXT, reaction TEXT, reacted_at TEXT, round_id TEXT, created_at TEXT NOT NULL, published_at TEXT, FOREIGN KEY (goal_id) REFERENCES goals(id) ON DELETE SET NULL, FOREIGN KEY (report_id) REFERENCES reports(id) ON DELETE SET NULL);
CREATE TABLE wakes (id TEXT PRIMARY KEY, ts TEXT NOT NULL, reason TEXT NOT NULL, urgent INTEGER NOT NULL DEFAULT 0, digest_hash TEXT NOT NULL, decisions TEXT NOT NULL, self_note TEXT, tokens INTEGER, duration_ms INTEGER, outcome TEXT);
CREATE TABLE ledger (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, kind TEXT NOT NULL, goal_id TEXT, amount INTEGER NOT NULL);
CREATE TABLE attention (ts TEXT PRIMARY KEY, state TEXT NOT NULL, source TEXT NOT NULL, inbox_read_at TEXT, nudge_tier INTEGER, nudge_item_id TEXT, reacted_after_ms INTEGER);
INSERT INTO attention VALUES ('2026-10-26T00:00:00Z', 'gap', 'inbox', '2026-10-26T00:00:00Z', NULL, NULL, NULL);
INSERT INTO goals (id, kind, by, statement, state, budget_tokens, authority, record, created_at) VALUES ('goal-x', 'top', 'user', 's', 'active', 1, '{}', '{"Y":1,"N":0,"E":0,"undo":0,"adversaryReject":0,"ignored":0}', '2026-10-26T00:00:00Z');
INSERT INTO reports VALUES ('rep-1', 'goal-x', 'thr', NULL, '2026-10-26T00:00:00Z', 'old report');
INSERT INTO items (id, type, goal_id, report_id, status, title, created_at) VALUES ('item-1', 'finding', 'goal-x', 'rep-1', 'reacted', 't', '2026-10-26T00:00:00Z');
INSERT INTO wakes (id, ts, reason, digest_hash, decisions) VALUES ('wake-1', '2026-10-26T00:00:00Z', '[]', 'h', '[]');
`;

function v1Db(): string {
  const path = join(tmp('mig'), 's.sqlite');
  const db = new Database(path);
  db.exec(V1);
  db.close();
  return path;
}

test('迁移 v1 → 现行：补列、reports 放宽、items 外键仍指向 reports、旧数据还在、能插新行', () => {
  const path = v1Db();
  const store = new Store(path);
  const raw = store.raw();
  assert.equal(raw.pragma('user_version', { simple: true }), 19);
  const itemsSql = (raw.prepare(`SELECT sql FROM sqlite_master WHERE name='items'`).get() as { sql: string }).sql;
  assert.ok((raw.prepare(`PRAGMA table_info(items)`).all() as Array<{ name: string }>).some((c) => c.name === 'undone_at'), 'v4 补了 undone_at');
  assert.ok((raw.prepare(`PRAGMA table_info(hands)`).all() as Array<{ name: string }>).some((c) => c.name === 'verification'), 'v4 补了 hands.verification');
  assert.ok((raw.prepare(`PRAGMA table_info(wakes)`).all() as Array<{ name: string }>).some((c) => c.name === 'turn_id'), 'v6 补了 wakes.turn_id');
  assert.ok((raw.prepare(`PRAGMA table_info(wakes)`).all() as Array<{ name: string }>).some((c) => c.name === 'tools_hash'), 'v7 补了 wakes.tools_hash');
  assert.match((raw.prepare(`SELECT sql FROM sqlite_master WHERE name='hands'`).get() as { sql: string }).sql, /'copy'/, 'v8 重建 hands：isolation 允许 copy');
  assert.ok((raw.prepare(`PRAGMA table_info(hands)`).all() as Array<{ name: string }>).some((c) => c.name === 'dir'), 'v8 补了 hands.dir');
  assert.match((raw.prepare(`SELECT sql FROM sqlite_master WHERE name='hands'`).get() as { sql: string }).sql, /'sidecar'/, 'v9 重建 hands：isolation 允许 sidecar');
  assert.ok(raw.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='activity'`).get(), 'v9 建了 activity 表');
  assert.ok((raw.prepare(`PRAGMA table_info(goals)`).all() as Array<{ name: string }>).some((c) => c.name === 'scopes'), 'v10 补了 goals.scopes');
  assert.deepEqual(store.getGoal('goal-x')?.scopes, {}, '旧目标的范围是空对象');
  assert.match(itemsSql, /REFERENCES reports\(id\)/);
  assert.doesNotMatch(itemsSql, /reports_v1/);
  assert.equal(store.getReport('rep-1')?.body, 'old report');
  assert.equal(store.getItem('item-1')?.reportId, 'rep-1');
  assert.deepEqual(store.getGoal('goal-x')?.history, []);
  assert.equal(store.getWake('wake-1')?.toolCallCount, 0);
  assert.equal(store.listAttention(5)[0]?.inboxReadAt, '2026-10-26T00:00:00Z', 'attention 数据搬过来了');
  const same = { ts: '2026-10-27T00:00:00.000Z', state: 'gap' as const, source: 'nudge', inboxReadAt: null, nudgeTier: 1 as const, nudgeItemId: 'a', reactedAfterMs: null };
  store.insertAttention(same); store.insertAttention({ ...same, nudgeItemId: 'b' });
  assert.equal(store.listAttention(10).filter((a) => a.ts === same.ts).length, 2, '同一毫秒两条投递不再冲突');
  store.insertReport('rep-2', null, 'thr', null, '2026-10-27T00:00:00Z', 'goal 可空');
  store.insertItem({ id: 'item-2', type: 'decide', goalId: 'goal-x', reportId: 'rep-2', handId: null, status: 'published', title: 't2', detail: null, source: null, badges: [], rLevel: null, capability: null, options: null, whyNow: null, nudge: 1, landing: null, undo: null, createdAt: '2026-10-27T00:00:00Z', publishedAt: null, reaction: null, reactedAt: null });
  assert.equal(store.getItem('item-2')?.title, 't2');
  assert.throws(() => store.insertItem({ id: 'item-3', type: 'decide', goalId: 'nope', reportId: null, handId: null, status: 'published', title: 't3', detail: null, source: null, badges: [], rLevel: null, capability: null, options: null, whyNow: null, nudge: 1, landing: null, undo: null, createdAt: '', publishedAt: null, reaction: null, reactedAt: null }), /FOREIGN KEY/, '外键仍然生效');
  store.close();
});

// 复现 v2 迁移的坏结果：items 的外键指向已删除的 reports_v1
function brokenV2(): { path: string; db: Database.Database } {
  const path = v1Db();
  const db = new Database(path);
  // 不开 legacy_alter_table 重命名，items 的外键被改写，然后表被删。
  // better-sqlite3 默认开着外键，DROP 会顺手把 items.report_id 置空；这里关掉，只测修复本身不丢数据
  db.pragma('foreign_keys = OFF');
  db.exec(`ALTER TABLE reports RENAME TO reports_v1`);
  db.exec(`CREATE TABLE reports (id TEXT PRIMARY KEY, goal_id TEXT, thread_id TEXT NOT NULL, turn_id TEXT, ts TEXT NOT NULL, body TEXT NOT NULL)`);
  db.exec(`INSERT INTO reports SELECT * FROM reports_v1`);
  db.exec(`DROP TABLE reports_v1`);
  db.exec(`ALTER TABLE items ADD COLUMN hand_id TEXT`);
  db.pragma('user_version = 2');
  assert.match((db.prepare(`SELECT sql FROM sqlite_master WHERE name='items'`).get() as { sql: string }).sql, /reports_v1/, '前置条件：确实坏了');
  return { path, db };
}

test('修复被 v2 迁移改坏的库：items 指向 reports_v1 时重建', () => {
  const { path, db } = brokenV2();
  db.close();
  const store = new Store(path);
  const sql = (store.raw().prepare(`SELECT sql FROM sqlite_master WHERE name='items'`).get() as { sql: string }).sql;
  assert.doesNotMatch(sql, /reports_v1/);
  assert.equal(store.getItem('item-1')?.reportId, 'rep-1', '数据搬过来了');
  store.insertItem({ id: 'item-2', type: 'status', goalId: null, reportId: null, handId: null, status: 'published', title: 'ok', detail: null, source: null, badges: [], rLevel: null, capability: null, options: null, whyNow: null, nudge: 0, landing: null, undo: null, createdAt: '', publishedAt: null, reaction: null, reactedAt: null });
  assert.equal(store.listItems().length, 2);
  store.close();
});

test('迁移 v12 → v13：旧条目的档位算已投、还开着的按之后第一次看收件箱算看到、压后的捞出时限', () => {
  const path = join(tmp('mig13'), 's.sqlite');
  const seed = new Store(path);
  const raw = seed.raw();
  for (const c of ['delivered', 'seen_at', 'see_by', 'nudged_at', 'held_until']) raw.exec(`ALTER TABLE items DROP COLUMN ${c}`);
  const ins = raw.prepare(`INSERT INTO items (id, type, status, title, detail, badges, nudge, reaction, reacted_at, created_at, published_at) VALUES (?, 'finding', ?, 't', ?, '[]', ?, ?, ?, ?, ?)`);
  ins.run('i-open', 'published', null, 2, null, null, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
  ins.run('i-unseen', 'published', null, 1, null, null, '2026-11-03T00:00:00.000Z', '2026-11-03T00:00:00.000Z');
  ins.run('i-reacted', 'reacted', null, 1, 'C', '2026-11-01T05:00:00.000Z', '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
  ins.run('i-held', 'held', '细节\n\n（压到 2026-11-06T10:00:00.000Z：等门解除）', 0, null, null, '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z');
  raw.prepare(`INSERT INTO signals (id, ts, source, type, payload, salience) VALUES ('s1', '2026-11-02T09:00:00.000Z', 'user', 'inbox.read', '{}', 0)`).run();
  raw.pragma('user_version = 12');
  seed.close();

  const store = new Store(path);
  assert.equal(store.raw().pragma('user_version', { simple: true }), 19);
  const open = store.getItem('i-open')!;
  assert.equal(open.delivered, 2); assert.equal(open.seenAt, '2026-11-02T09:00:00.000Z'); assert.equal(open.nudgedAt, '2026-11-01T00:00:00.000Z');
  assert.equal(store.getItem('i-unseen')!.seenAt, null, '发布之后没人看过收件箱');
  assert.equal(store.getItem('i-reacted')!.seenAt, '2026-11-01T05:00:00.000Z', '反应过的至少在反应那一刻看到了');
  assert.equal(store.getItem('i-held')!.heldUntil, '2026-11-06T10:00:00.000Z');
  store.close();
});

test('被 v2 迁移改坏的库一路升上来：重建 items 之后，投递那几列照样从旧数据里补', () => {
  const { path, db } = brokenV2();
  const ins = db.prepare(`INSERT INTO items (id, type, status, title, detail, nudge, reaction, reacted_at, created_at, published_at) VALUES (?, 'finding', ?, 't', ?, ?, ?, ?, ?, ?)`);
  ins.run('i-open', 'published', null, 2, null, null, '2026-10-26T01:00:00.000Z', '2026-10-26T01:00:00.000Z');
  ins.run('i-reacted', 'reacted', null, 1, 'C', '2026-10-26T05:00:00.000Z', '2026-10-26T01:00:00.000Z', '2026-10-26T01:00:00.000Z');
  ins.run('i-held', 'held', '（压到 2026-11-06T10:00:00.000Z：等门解除）', 0, null, null, '2026-10-26T01:00:00.000Z', '2026-10-26T01:00:00.000Z');
  db.close();
  const store = new Store(path);
  assert.deepEqual([store.getItem('i-open')!.delivered, store.getItem('i-open')!.nudgedAt], [2, '2026-10-26T01:00:00.000Z']);
  assert.equal(store.getItem('i-reacted')!.seenAt, '2026-10-26T05:00:00.000Z');
  assert.equal(store.getItem('i-held')!.heldUntil, '2026-11-06T10:00:00.000Z');
  store.close();
});
