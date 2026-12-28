import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type {
  Goal, Trigger, Signal, InboxItem, AttentionEntry, MemoryEntry, MemoryLayer, Episode, EpisodeKind,
  ToolCallRecord, Hand, WakeRecord,
} from '../shared/types.ts';

export interface WebCallRow { id: string; ts: string; byKind: 'chief' | 'hand'; byRef: string | null; kind: 'search' | 'fetch'; input: string; status: 'ok' | 'error' | 'rejected'; cached: boolean; detail: Record<string, unknown>; content: string | null; tokens: number; ms: number }

const SCHEMA_VERSION = 19; // v19：memory.volatile / verified_at（易过期的事实与核对时间）。   // v18：hands.grants（一次放行）。   // v17：hands.origin（手是用户主动还是项目主动派的）；上一版 v16：hands.isolation 的 CHECK 加 scratch；上一版 v15：triggers.on_wake（触发器醒来时先取好的现场，D79）

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCHEMA_SQL = readFileSync(join(__dirname, 'schema.sql'), 'utf8');

// 整句中文在 trigram 里是单个短语：换个说法就完全命中不了。兜底用二字片段，只在前面都没结果时才用（不是 embedding）
const CJK = /[㐀-鿿]/;
const BIGRAM_STOP = new Set(['什么', '时候', '哪个', '怎么', '为什', '么要', '可以', '需要', '现在', '今天', '昨天', '明天', '用户', '他的', '我的', '这个', '那个', '一个', '是不', '不是', '没有', '就是', '还是', '因为', '所以', '但是', '而且', '如果', '的话', '我们', '你们', '他们', '自己', '一下', '已经', '正在', '哪些', '哪种']);

export class Store {
  private db: Database.Database;

  // readonly：给 CLI 读收件箱用。单写者原则下只有 daemon 以读写方式打开库。
  constructor(dbPath: string, opts: { readonly?: boolean } = {}) {
    if (opts.readonly) {
      this.db = new Database(dbPath, { readonly: true, fileMustExist: true });
      return;
    }
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.init();
  }

  private init() {
    this.migrate();
    this.db.exec(SCHEMA_SQL);
    this.db.pragma(`user_version = ${SCHEMA_VERSION}`);
  }

  // 迁移。v1（10-24 到 10-26 的库）→ v2：旧表补列、reports 放宽；v2 → v3：修 v2 迁移改坏的 items 外键。
  // 重命名表时必须开 legacy_alter_table：否则 SQLite 会把别的表里指向它的外键一起改名（v2 迁移就是这样把 items 弄坏的）。
  private migrate(): void {
    const version = this.db.pragma('user_version', { simple: true }) as number;
    if (version >= SCHEMA_VERSION) return;
    const hadDelivery = this.columns('items').includes('delivered');   // 先看清楚：下面修外键会按现行 schema 重建 items，之后就分不出是不是旧库了
    this.db.pragma('foreign_keys = OFF');
    this.db.pragma('legacy_alter_table = ON');
    try {
      this.db.transaction(() => {
        if (version < 2) this.migrateV1();
        if (version < 3) { this.repairItemsFk(); this.rebuildAttention(); }
        if (version < 4) this.migrateV3();
        if (version < 5) this.addColumn('items', 'adversary', 'TEXT');
        if (version < 6) { this.addColumn('wakes', 'thread_id', 'TEXT'); this.addColumn('wakes', 'turn_id', 'TEXT'); }
        if (version < 7) this.addColumn('wakes', 'tools_hash', 'TEXT');
        if (version < 8) this.migrateV7();
        if (version < 9) this.migrateV8();
        if (version < 10) this.addColumn('goals', 'scopes', "TEXT NOT NULL DEFAULT '{}'");   // v10：L4 的范围
        if (version < 11) {                                                                  // v11：验命令、改动规模、派手时的基线
          this.addColumn('hands', 'verify_cmd', 'TEXT');
          this.addColumn('hands', 'scale', 'TEXT');
          this.addColumn('hands', 'base_sha', 'TEXT');
        }
        if (version < 12) this.addColumn('triggers', 'latched', 'INTEGER NOT NULL DEFAULT 0');   // v12：state/script 触发器的闩，重启不丢
        if (version < 13) this.migrateV12(!hadDelivery);                                         // v13：投递队列（想要的档与已投的档分开、看到时刻、最晚时限、压后到期）
        if (version < 15) this.addColumn('triggers', 'on_wake', 'TEXT');                          // v15：醒来时先取好的现场（D79）
        if (version < 16) this.migrateV15();                                                     // v16：hands.isolation 的 CHECK 加 scratch
        if (version < 17) { this.addColumn('hands', 'origin', 'TEXT'); this.addColumn('hands', 'access', 'TEXT'); }                               // v17：手的来源
        if (version < 18) this.addColumn('hands', 'grants', 'TEXT');   // v18：一次放行
        if (version < 19) {                                                                      // v19：易过期的事实与核对时间
          this.addColumn('memory', 'volatile', 'INTEGER NOT NULL DEFAULT 0');
          this.addColumn('memory', 'verified_at', 'TEXT');
        }
      })();
    } finally {
      this.db.pragma('legacy_alter_table = OFF');
      this.db.pragma('foreign_keys = ON');
    }
  }

  private hasTable(name: string): boolean {
    return !!this.db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).get(name);
  }

  private tableSql(name: string): string {
    return (this.db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name=?`).get(name) as { sql: string } | undefined)?.sql ?? '';
  }

  private columns(table: string): string[] {
    return (this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
  }

  private migrateV1(): void {
    const add = (table: string, col: string, decl: string) => { if (this.hasTable(table) && !this.columns(table).includes(col)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`); };
    add('goals', 'history', "TEXT NOT NULL DEFAULT '[]'");
    add('items', 'hand_id', 'TEXT');
    add('wakes', 'flags', "TEXT NOT NULL DEFAULT '{}'");
    add('wakes', 'tool_call_count', 'INTEGER NOT NULL DEFAULT 0');
    add('wakes', 'ended_with', 'TEXT');
    add('wakes', 'sleep_until', 'TEXT');
    add('ledger', 'ref', 'TEXT');
    if (this.hasTable('reports') && /goal_id TEXT NOT NULL/.test(this.tableSql('reports'))) {
      this.db.exec(`ALTER TABLE reports RENAME TO reports_v1`);
      this.db.exec(`CREATE TABLE reports (id TEXT PRIMARY KEY, goal_id TEXT, thread_id TEXT NOT NULL, turn_id TEXT, ts TEXT NOT NULL, body TEXT NOT NULL)`);
      this.db.exec(`INSERT INTO reports SELECT id, goal_id, thread_id, turn_id, ts, body FROM reports_v1`);
      this.db.exec(`DROP TABLE reports_v1`);
    }
  }

  // v8：hands.isolation 的 CHECK 加 copy（普通目录的副本），加 dir 列。改 CHECK 只能重建表；legacy_alter_table 已开，外键不会被改名
  private migrateV7(): void {
    if (!this.hasTable('hands')) return;
    const cols = this.columns('hands');
    this.db.exec(`ALTER TABLE hands RENAME TO hands_v7`);
    this.db.exec(`CREATE TABLE hands (
      id TEXT PRIMARY KEY, goal_id TEXT, thread_id TEXT,
      state TEXT NOT NULL CHECK(state IN ('queued', 'working', 'finished', 'blocked', 'failed', 'stopped', 'lost')),
      what TEXT NOT NULL, why TEXT NOT NULL,
      isolation TEXT NOT NULL CHECK(isolation IN ('worktree', 'read_only', 'copy')),
      network INTEGER NOT NULL DEFAULT 1, worktree TEXT, branch TEXT, base_branch TEXT, budget_tokens INTEGER, tokens_used INTEGER NOT NULL DEFAULT 0,
      started_at TEXT, finished_at TEXT, report TEXT, risk TEXT, changes TEXT, turn_id TEXT, wake_id TEXT, disposed INTEGER NOT NULL DEFAULT 0, repo TEXT, verification TEXT, dir TEXT,
      FOREIGN KEY (goal_id) REFERENCES goals(id) ON DELETE SET NULL)`);
    const keep = cols.filter((c) => c !== 'dir').join(', ');
    this.db.exec(`INSERT INTO hands (${keep}) SELECT ${keep} FROM hands_v7`);
    this.db.exec(`DROP TABLE hands_v7`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_hands_state ON hands(state)`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_hands_goal ON hands(goal_id)`);
  }

  // v9：hands.isolation 的 CHECK 加 sidecar（旁路手）。activity 表由 SCHEMA_SQL 建
  private migrateV8(): void {
    if (!this.hasTable('hands') || /'sidecar'/.test(this.tableSql('hands'))) return;
    const cols = this.columns('hands').join(', ');
    this.db.exec(`ALTER TABLE hands RENAME TO hands_v8`);
    this.db.exec(`CREATE TABLE hands (
      id TEXT PRIMARY KEY, goal_id TEXT, thread_id TEXT,
      state TEXT NOT NULL CHECK(state IN ('queued', 'working', 'finished', 'blocked', 'failed', 'stopped', 'lost')),
      what TEXT NOT NULL, why TEXT NOT NULL,
      isolation TEXT NOT NULL CHECK(isolation IN ('worktree', 'read_only', 'copy', 'sidecar')),
      network INTEGER NOT NULL DEFAULT 1, worktree TEXT, branch TEXT, base_branch TEXT, budget_tokens INTEGER, tokens_used INTEGER NOT NULL DEFAULT 0,
      started_at TEXT, finished_at TEXT, report TEXT, risk TEXT, changes TEXT, turn_id TEXT, wake_id TEXT, disposed INTEGER NOT NULL DEFAULT 0, repo TEXT, verification TEXT, dir TEXT,
      FOREIGN KEY (goal_id) REFERENCES goals(id) ON DELETE SET NULL)`);
    this.db.exec(`INSERT INTO hands (${cols}) SELECT ${cols} FROM hands_v8`);
    this.db.exec(`DROP TABLE hands_v8`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_hands_state ON hands(state)`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_hands_goal ON hands(goal_id)`);
  }

  // v16：hands.isolation 的 CHECK 加 scratch。到这一步 hands 表已经有 v11 加的 verify_cmd、scale、base_sha，重建时一并带上
  private migrateV15(): void {
    if (!this.hasTable('hands') || /'scratch'/.test(this.tableSql('hands'))) return;
    const cols = this.columns('hands').join(', ');
    this.db.exec(`ALTER TABLE hands RENAME TO hands_v15`);
    this.db.exec(`CREATE TABLE hands (
      id TEXT PRIMARY KEY, goal_id TEXT, thread_id TEXT,
      state TEXT NOT NULL CHECK(state IN ('queued', 'working', 'finished', 'blocked', 'failed', 'stopped', 'lost')),
      what TEXT NOT NULL, why TEXT NOT NULL,
      isolation TEXT NOT NULL CHECK(isolation IN ('worktree', 'read_only', 'copy', 'sidecar', 'scratch')),
      network INTEGER NOT NULL DEFAULT 1, worktree TEXT, branch TEXT, base_branch TEXT, budget_tokens INTEGER, tokens_used INTEGER NOT NULL DEFAULT 0,
      started_at TEXT, finished_at TEXT, report TEXT, risk TEXT, changes TEXT, turn_id TEXT, wake_id TEXT, disposed INTEGER NOT NULL DEFAULT 0, repo TEXT, verification TEXT, dir TEXT,
      verify_cmd TEXT, scale TEXT, base_sha TEXT,
      FOREIGN KEY (goal_id) REFERENCES goals(id) ON DELETE SET NULL)`);
    this.db.exec(`INSERT INTO hands (${cols}) SELECT ${cols} FROM hands_v15`);
    this.db.exec(`DROP TABLE hands_v15`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_hands_state ON hands(state)`);
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_hands_goal ON hands(goal_id)`);
  }

  // v12 → v13：旧条目按发布那一刻截断后的档位算"已投"；还开着的按之后第一次看收件箱算"看到"；压后的从细节里把时限捞出来
  private migrateV12(backfill: boolean): void {
    if (!this.hasTable('items')) return;
    this.addColumn('items', 'delivered', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumn('items', 'seen_at', 'TEXT');
    this.addColumn('items', 'see_by', 'TEXT');
    this.addColumn('items', 'nudged_at', 'TEXT');
    this.addColumn('items', 'held_until', 'TEXT');
    if (!backfill) return;
    this.db.exec(`UPDATE items SET delivered = COALESCE(nudge, 0), nudged_at = published_at`);
    if (this.hasTable('signals')) this.db.exec(`UPDATE items SET seen_at = (SELECT MIN(s.ts) FROM signals s WHERE s.type = 'inbox.read' AND s.ts >= items.published_at) WHERE status IN ('pending', 'published', 'held')`);
    this.db.exec(`UPDATE items SET seen_at = reacted_at WHERE status = 'reacted' AND seen_at IS NULL`);
    for (const r of this.db.prepare(`SELECT id, detail FROM items WHERE status = 'held' AND reaction IS NULL`).all() as Array<{ id: string; detail: string | null }>) {
      const m = [...(r.detail ?? '').matchAll(/（压到 (\S+?)：/g)].pop();
      if (m && !Number.isNaN(new Date(m[1]!).getTime())) this.db.prepare('UPDATE items SET held_until = ? WHERE id = ?').run(m[1], r.id);
    }
  }

  private addColumn(table: string, col: string, decl: string): void {
    if (this.hasTable(table) && !this.columns(table).includes(col)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
  }

  // v3 → v4：条目记撤销时刻；手记仓库与机器验证结果
  private migrateV3(): void {
    this.addColumn('items', 'undone_at', 'TEXT');
    this.addColumn('hands', 'repo', 'TEXT');
    this.addColumn('hands', 'verification', 'TEXT');
  }

  // items 的外键被 v2 迁移改成了指向已删除的 reports_v1：按现行 schema 重建 items，数据原样搬过去
  private repairItemsFk(): void {
    if (!this.hasTable('items') || !/REFERENCES "?reports_v1"?/.test(this.tableSql('items'))) return;
    const body = /CREATE TABLE IF NOT EXISTS items \(([\s\S]*?)\n\);/.exec(SCHEMA_SQL)?.[1];
    if (!body) throw new Error('schema.sql 里找不到 items 的定义');
    const cols = this.columns('items').join(', ');
    this.db.exec(`CREATE TABLE items_new (${body}\n)`);
    this.db.exec(`INSERT INTO items_new (${cols}) SELECT ${cols} FROM items`);
    this.db.exec(`DROP TABLE items`);
    this.db.exec(`ALTER TABLE items_new RENAME TO items`);
  }

  // v1/v2 的 attention 以 ts 为主键，同一毫秒两条投递就撞：改成自增 id
  private rebuildAttention(): void {
    if (!this.hasTable('attention') || !/ts TEXT PRIMARY KEY/.test(this.tableSql('attention'))) return;
    const body = /CREATE TABLE IF NOT EXISTS attention \(([\s\S]*?)\n\);/.exec(SCHEMA_SQL)?.[1];
    if (!body) throw new Error('schema.sql 里找不到 attention 的定义');
    const cols = this.columns('attention').join(', ');
    this.db.exec(`CREATE TABLE attention_new (${body}\n)`);
    this.db.exec(`INSERT INTO attention_new (${cols}) SELECT ${cols} FROM attention`);
    this.db.exec(`DROP TABLE attention`);
    this.db.exec(`ALTER TABLE attention_new RENAME TO attention`);
  }

  // 给测试和 CLI 的只读查询
  raw(): Database.Database { return this.db; }

  // ---- Goals ----

  insertGoal(goal: Goal): void {
    this.db.prepare(`
      INSERT INTO goals (
        id, kind, by, statement, hypothesis, serves, tags, depends_on, roots,
        state, priority, budget_tokens, authority, scopes, record, history,
        created_at, trial_until, last_report_at, last_accepted_at, note
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      goal.id, goal.kind, goal.by, goal.statement, goal.hypothesis,
      JSON.stringify(goal.serves), JSON.stringify(goal.tags), JSON.stringify(goal.dependsOn),
      JSON.stringify(goal.roots), goal.state, goal.priority, goal.budgetTokens,
      JSON.stringify(goal.authority), JSON.stringify(goal.scopes ?? {}), JSON.stringify(goal.record), JSON.stringify(goal.history ?? []),
      goal.createdAt,
      goal.trialUntil ?? null, goal.lastReportAt ?? null, goal.lastAcceptedAt ?? null,
      goal.note ?? null
    );
  }

  getGoal(id: string): Goal | null {
    const row = this.db.prepare('SELECT * FROM goals WHERE id = ?').get(id) as any;
    return row ? this.rowToGoal(row) : null;
  }

  listGoals(filter?: { state?: string; kind?: string }): Goal[] {
    let sql = 'SELECT * FROM goals WHERE 1=1';
    const params: any[] = [];
    if (filter?.state) { sql += ' AND state = ?'; params.push(filter.state); }
    if (filter?.kind) { sql += ' AND kind = ?'; params.push(filter.kind); }
    sql += ' ORDER BY priority ASC, created_at ASC';
    return (this.db.prepare(sql).all(...params) as any[]).map(r => this.rowToGoal(r));
  }

  updateGoal(id: string, patch: Partial<Goal>): void {
    const sets: string[] = [];
    const params: any[] = [];
    for (const [k, v] of Object.entries(patch)) {
      const col = this.camelToSnake(k);
      sets.push(`${col} = ?`);
      params.push(this.serialize(v));
    }
    this.applyPatch('goals', id, sets, params);
  }

  // ---- Triggers ----

  insertTrigger(trigger: Trigger): void {
    this.db.prepare(`
      INSERT INTO triggers (
        id, by, goal_id, why, when_clause, deliver, coalesce_ms, cooldown_ms,
        max_fires, expires_at, tokens_per_fire, state, fires, failures,
        created_at, last_fired_at, on_wake
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      trigger.id, trigger.by, trigger.goalId ?? null, trigger.why,
      JSON.stringify(trigger.when), trigger.deliver, trigger.coalesceMs, trigger.cooldownMs,
      trigger.maxFires ?? null, trigger.expiresAt ?? null, trigger.tokensPerFire ?? null,
      trigger.state, trigger.fires, trigger.failures, trigger.createdAt,
      trigger.lastFiredAt ?? null, trigger.onWake?.length ? JSON.stringify(trigger.onWake) : null
    );
  }

  listTriggers(filter?: { state?: string; goalId?: string }): Trigger[] {
    let sql = 'SELECT * FROM triggers WHERE 1=1';
    const params: any[] = [];
    if (filter?.state) { sql += ' AND state = ?'; params.push(filter.state); }
    if (filter?.goalId) { sql += ' AND goal_id = ?'; params.push(filter.goalId); }
    return (this.db.prepare(sql).all(...params) as any[]).map(r => this.rowToTrigger(r));
  }

  updateTrigger(id: string, patch: Partial<Trigger>): void {
    const sets: string[] = [];
    const params: any[] = [];
    for (const [k, v] of Object.entries(patch)) {
      const col = k === 'when' ? 'when_clause' : this.camelToSnake(k);
      sets.push(`${col} = ?`);
      params.push(this.serialize(v));
    }
    this.applyPatch('triggers', id, sets, params);
  }

  deleteTrigger(id: string): void {
    this.db.prepare('DELETE FROM triggers WHERE id = ?').run(id);
  }

  // ---- Signals ----

  insertSignal(signal: Signal): void {
    this.db.prepare(`
      INSERT INTO signals (id, ts, source, type, key, payload, salience, consumed_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      signal.id, signal.ts, signal.source, signal.type, signal.key ?? null,
      JSON.stringify(signal), signal.salience, null
    );
  }

  hasSignalKey(key: string): boolean {
    return !!this.db.prepare('SELECT 1 FROM signals WHERE key = ? LIMIT 1').get(key);
  }

  countSignalsSince(type: string, since: string, key?: string): number {
    const r = (key === undefined
      ? this.db.prepare('SELECT COUNT(*) n FROM signals WHERE type = ? AND ts >= ?').get(type, since)
      : this.db.prepare('SELECT COUNT(*) n FROM signals WHERE type = ? AND ts >= ? AND key = ?').get(type, since, key)) as { n: number };
    return r.n;
  }

  drainSignals(since: string): Signal[] {
    const rows = this.db.prepare('SELECT * FROM signals WHERE ts > ? ORDER BY ts ASC').all(since) as any[];
    return rows.map(r => JSON.parse(r.payload) as Signal);
  }

  signalVocabulary(since: string, until = '9999'): Array<{ source: string; type: string; count: number; lastTs: string; sample: string }> {
    const rows = this.db.prepare('SELECT source, type, COUNT(*) AS n, MAX(ts) AS last FROM signals WHERE ts >= ? AND ts <= ? GROUP BY source, type ORDER BY n DESC').all(since, until) as any[];
    const latest = this.db.prepare('SELECT payload FROM signals WHERE source = ? AND type = ? AND ts <= ? ORDER BY ts DESC LIMIT 1');
    return rows.map((r) => {
      const p = latest.get(r.source, r.type, until) as { payload: string } | undefined;
      return { source: r.source, type: r.type, count: r.n, lastTs: r.last, sample: p ? (JSON.parse(p.payload) as Signal).summary.slice(0, 120) : '' };
    });
  }

  recentSignals(type: string, since: string, limit: number, until = '9999'): Signal[] {
    const rows = (type.endsWith('*')
      ? this.db.prepare('SELECT payload FROM signals WHERE substr(type, 1, ?) = ? AND ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT ?').all(type.length - 1, type.slice(0, -1), since, until, limit)
      : this.db.prepare('SELECT payload FROM signals WHERE type = ? AND ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT ?').all(type, since, until, limit)) as any[];
    return rows.map((r) => JSON.parse(r.payload) as Signal);
  }

  knownSignalTypes(): string[] {
    return (this.db.prepare('SELECT DISTINCT type FROM signals').all() as any[]).map((r) => r.type as string);
  }

  // ---- Reports ----

  insertReport(id: string, goalId: string | null, threadId: string, turnId: string | null, ts: string, body: string): void {
    this.db.prepare(`INSERT INTO reports (id, goal_id, thread_id, turn_id, ts, body) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(id, goalId, threadId, turnId ?? null, ts, body);
  }

  getReport(id: string): { id: string; goalId: string | null; ts: string; body: string } | null {
    const row = this.db.prepare('SELECT * FROM reports WHERE id = ?').get(id) as any;
    return row ? { id: row.id, goalId: row.goal_id, ts: row.ts, body: row.body } : null;
  }

  // ---- Items ----

  insertItem(item: InboxItem): void {
    this.db.prepare(`
      INSERT INTO items (
        id, type, goal_id, report_id, hand_id, status, title, detail, source, badges,
        r_level, capability, options, why_now, nudge, landing, undo,
        reaction, reacted_at, undone_at, adversary, round_id, created_at, published_at,
        delivered, seen_at, see_by, nudged_at, held_until
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      item.id, item.type, item.goalId ?? null, item.reportId ?? null, item.handId ?? null, item.status,
      item.title, item.detail ?? null, item.source ?? null, JSON.stringify(item.badges),
      item.rLevel ?? null, item.capability ?? null, item.options ? JSON.stringify(item.options) : null,
      item.whyNow ?? null, item.nudge ?? null, item.landing ?? null, item.undo ?? null,
      item.reaction ?? null, item.reactedAt ?? null, item.undoneAt ?? null, item.adversary ? JSON.stringify(item.adversary) : null, null, item.createdAt, item.publishedAt ?? null,
      item.delivered ?? 0, item.seenAt ?? null, item.seeBy ?? null, item.nudgedAt ?? item.publishedAt ?? null, item.heldUntil ?? null
    );
  }

  getItem(id: string): InboxItem | null {
    const row = this.db.prepare('SELECT * FROM items WHERE id = ?').get(id) as any;
    return row ? this.rowToItem(row) : null;
  }

  listItems(filter?: { status?: string[] }): InboxItem[] {
    let sql = 'SELECT * FROM items WHERE 1=1';
    const params: any[] = [];
    if (filter?.status) {
      sql += ` AND status IN (${filter.status.map(() => '?').join(',')})`;
      params.push(...filter.status);
    }
    sql += ' ORDER BY created_at DESC';
    return (this.db.prepare(sql).all(...params) as any[]).map(r => this.rowToItem(r));
  }

  updateItem(id: string, patch: Partial<InboxItem>): void {
    const sets: string[] = [];
    const params: any[] = [];
    for (const [k, v] of Object.entries(patch)) {
      const col = this.camelToSnake(k);
      sets.push(`${col} = ?`);
      params.push(this.serialize(v));
    }
    this.applyPatch('items', id, sets, params);
  }

  // ---- Wakes ----

  insertWake(wake: { id: string; ts: string; reason: unknown; urgent: boolean; digestHash: string; flags: WakeRecord['flags'] }): void {
    this.db.prepare(`
      INSERT INTO wakes (id, ts, reason, urgent, digest_hash, decisions, flags)
      VALUES (?, ?, ?, ?, ?, '[]', ?)
    `).run(wake.id, wake.ts, JSON.stringify(wake.reason), wake.urgent ? 1 : 0, wake.digestHash, JSON.stringify(wake.flags));
  }

  // 唤醒跑在哪条线程的哪个 turn 上、当时的工具清单：回放从这个 turn 之前分叉，分叉带的是当时的工具
  setWakeTurn(id: string, threadId: string, turnId: string, toolsHash: string): void {
    this.db.prepare('UPDATE wakes SET thread_id = ?, turn_id = ?, tools_hash = ? WHERE id = ?').run(threadId, turnId, toolsHash, id);
  }
  finishWake(id: string, patch: { selfNote: string | null; tokens: number | null; durationMs: number; outcome: string; toolCallCount: number; endedWith: WakeRecord['endedWith']; sleepUntil: string | null }): void {
    this.db.prepare(`UPDATE wakes SET self_note = ?, tokens = ?, duration_ms = ?, outcome = ?, tool_call_count = ?, ended_with = ?, sleep_until = ? WHERE id = ?`)
      .run(patch.selfNote, patch.tokens, patch.durationMs, patch.outcome, patch.toolCallCount, patch.endedWith, patch.sleepUntil, id);
  }

  getWake(id: string): WakeRecord | null {
    const r = this.db.prepare('SELECT * FROM wakes WHERE id = ?').get(id) as any;
    return r ? this.rowToWake(r) : null;
  }

  listWakes(limit: number): WakeRecord[] {
    return (this.db.prepare('SELECT * FROM wakes ORDER BY ts DESC LIMIT ?').all(limit) as any[]).map((r) => this.rowToWake(r));
  }

  countWakesSince(ts: string, onlyUrgent = false): number {
    const r = this.db.prepare(`SELECT COUNT(*) c FROM wakes WHERE ts >= ?${onlyUrgent ? ' AND urgent = 1' : ''}`).get(ts) as { c: number };
    return r.c;
  }

  // daemon 死在唤醒中途：ended_with 为空的都要收尾
  listUnfinishedWakes(): WakeRecord[] {
    return (this.db.prepare('SELECT * FROM wakes WHERE ended_with IS NULL ORDER BY ts DESC').all() as any[]).map((r) => this.rowToWake(r));
  }

  // 最近一次正常结束的唤醒：出错的那次心智多半没读到摘要，"自上次唤醒"要从这里算
  lastSettledWake(excludeId = ''): WakeRecord | null {
    const r = this.db.prepare(`SELECT * FROM wakes WHERE ended_with IN ('sleep', 'no_sleep') AND id != ? ORDER BY ts DESC LIMIT 1`).get(excludeId) as any;
    return r ? this.rowToWake(r) : null;
  }

  lastWakeTs(): string | null {
    const r = this.db.prepare('SELECT ts FROM wakes ORDER BY ts DESC LIMIT 1').get() as { ts: string } | undefined;
    return r?.ts ?? null;
  }

  // ---- Memory：事实与经验（§3.1）----

  insertMemory(m: MemoryEntry): void {
    this.db.prepare(`
      INSERT INTO memory (id, layer, text, source_type, source_ref, confidence, by, goal_id, tags, status, supersedes, superseded_by, created_at, archived_at, archived_why, recall_count, last_recalled_at, volatile, verified_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(m.id, m.layer, m.text, m.sourceType, m.sourceRef, m.confidence, m.by, m.goalId, JSON.stringify(m.tags), m.status, m.supersedes, m.supersededBy, m.createdAt, m.archivedAt, m.archivedWhy, m.recallCount, m.lastRecalledAt, m.volatile ? 1 : 0, m.verifiedAt ?? null);
    this.db.prepare('INSERT INTO memory_fts (id, text, tags) VALUES (?, ?, ?)').run(m.id, m.text, m.tags.join(' '));
  }

  getMemory(id: string): MemoryEntry | null {
    const r = this.db.prepare('SELECT * FROM memory WHERE id = ?').get(id) as any;
    return r ? this.rowToMemory(r) : null;
  }

  updateMemory(id: string, patch: Partial<Pick<MemoryEntry, 'status' | 'supersededBy' | 'archivedAt' | 'archivedWhy' | 'recallCount' | 'lastRecalledAt' | 'volatile' | 'verifiedAt'>>): void {
    const sets: string[] = []; const params: any[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (k === 'volatile') { sets.push('volatile = ?'); params.push(v ? 1 : 0); continue; }
      sets.push(`${this.camelToSnake(k)} = ?`); params.push(this.serialize(v));
    }
    this.applyPatch('memory', id, sets, params);
  }

  listMemory(filter: MemoryFilter & { limit?: number } = {}): MemoryEntry[] {
    const only = memoryWhere(filter);
    return (this.db.prepare(`SELECT * FROM memory t WHERE 1=1${only.sql} ORDER BY t.created_at DESC LIMIT ?`).all(...only.params, filter.limit || -1) as any[]).map((r) => this.rowToMemory(r));
  }

  // 全文检索：返回 id 与 bm25 分（越小越相关）。心智的查询多半是一串关键词，按词匹配：先要全部命中，没有就退到任一命中。
  // trigram 索引下短于 3 个字符的词不命中（中文两字词很多）：这些词走 LIKE，和长词在同一条 SQL 里取交。
  // 筛选条件也在这条 SQL 里：拿到前几名再筛，够格的会被不够格的挤掉。
  searchMemory(query: string, limit: number, filter: MemoryFilter = {}): Hit[] {
    return this.ftsSearch('memory', query, limit, memoryWhere(filter));
  }

  private ftsSearch(table: 'memory' | 'episodes', query: string, limit: number, only: Where): Hit[] {
    const fts = `${table}_fts`;
    const words = query.trim().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    const long = words.filter((w) => [...w].length >= 3), short = words.filter((w) => [...w].length < 3);
    const tsCol = table === 'memory' ? 'created_at' : 'ts';
    // 短词：正文里含有就算，记忆还看标签（长词的索引本来就带着标签）
    const has = table === 'memory' ? `(t.text LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM json_each(t.tags) WHERE value LIKE ? ESCAPE '\\'))` : `t.text LIKE ? ESCAPE '\\'`;
    const hasArgs = short.flatMap((w) => (table === 'memory' ? [likeAnywhere(w), likeAnywhere(w)] : [likeAnywhere(w)]));
    const hasShort = (mode: 'AND' | 'OR') => `(${short.map(() => has).join(` ${mode} `)})`;
    const byIndex = (mode: 'AND' | 'OR', andShort: boolean): Hit[] => this.db.prepare(`SELECT t.id, bm25(${fts}) rank FROM ${fts} JOIN ${table} t ON t.id = ${fts}.id WHERE ${fts} MATCH ?${andShort ? ` AND ${hasShort('AND')}` : ''}${only.sql} ORDER BY rank LIMIT ?`)
      .all(long.map(ftsQuote).join(` ${mode} `), ...(andShort ? hasArgs : []), ...only.params, limit) as Hit[];
    const byLike = (mode: 'AND' | 'OR'): Hit[] => this.db.prepare(`SELECT t.id, -1 rank FROM ${table} t WHERE ${hasShort(mode)}${only.sql} ORDER BY t.${tsCol} DESC LIMIT ?`).all(...hasArgs, ...only.params, limit) as Hit[];

    const strict = long.length ? byIndex('AND', short.length > 0) : byLike('AND');
    if (strict.length) return strict;
    if (words.length > 1) {
      const broad = new Map<string, Hit>();
      for (const h of [...(long.length ? byIndex('OR', false) : []), ...(short.length ? byLike('OR') : [])]) if (!broad.has(h.id)) broad.set(h.id, h);
      if (broad.size) return [...broad.values()].sort((x, y) => x.rank - y.rank).slice(0, limit);
    }
    // 整句中文没有字面命中：退到二字片段 OR，按命中的片段数排。只在前面都没结果时兜底，宁可多给几条候选
    return this.bigramSearch(table, tsCol, words, limit, only);
  }

  private bigramSearch(table: 'memory' | 'episodes', tsCol: string, words: string[], limit: number, only: Where): Hit[] {
    const grams: string[] = [];
    for (const w of words) {
      const chars = [...w];
      if (chars.length < 4) continue;
      for (let i = 0; i + 1 < chars.length; i++) {
        const a = chars[i]!, b = chars[i + 1]!;
        if (!CJK.test(a) || !CJK.test(b)) continue;
        const g = a + b;
        if (!BIGRAM_STOP.has(g)) grams.push(g);
      }
    }
    const uniq = [...new Set(grams)].slice(0, 16);
    if (!uniq.length) return [];
    return this.db.prepare(`SELECT t.id, -(${uniq.map(() => '(t.text LIKE ?)').join(' + ')}) rank FROM ${table} t WHERE rank < 0${only.sql} ORDER BY rank, t.${tsCol} DESC LIMIT ?`)
      .all(...uniq.map((g) => `%${g}%`), ...only.params, limit) as Hit[];
  }

  // ---- Episodes：经历，只追加（§3.1）----

  appendEpisode(e: Omit<Episode, 'id'> & { id?: string }): string {
    const id = e.id ?? `ep-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    this.db.prepare('INSERT INTO episodes (id, ts, kind, ref_id, text, meta) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, e.ts, e.kind, e.refId, e.text, JSON.stringify(e.meta ?? {}));
    this.db.prepare('INSERT INTO episodes_fts (id, text) VALUES (?, ?)').run(id, e.text);
    return id;
  }

  listEpisodes(filter: EpisodeFilter & { limit?: number } = {}): Episode[] {
    const only = episodeWhere(filter);
    return (this.db.prepare(`SELECT * FROM episodes t WHERE 1=1${only.sql} ORDER BY t.ts DESC, t.rowid DESC LIMIT ?`).all(...only.params, filter.limit ?? 50) as any[])   // 同一毫秒的按写入顺序
      .map((r) => ({ id: r.id, ts: r.ts, kind: r.kind, refId: r.ref_id, text: r.text, meta: JSON.parse(r.meta) }));
  }

  // 用户说过话、反应过、亲手改过的那些：在库里按类型挑，不和满屏的文件信号一起受条数限制
  listUserEpisodes(since: string, until?: string): Array<{ id: string; ts: string }> {
    return this.db.prepare(`SELECT id, ts FROM episodes WHERE ts >= ? AND ts <= ? AND (kind IN ('edit', 'reaction') OR (kind = 'signal' AND json_extract(meta, '$.type') IN ('user.told', 'user.reacted'))) ORDER BY ts`)
      .all(since, until ?? '9999') as Array<{ id: string; ts: string }>;
  }

  searchEpisodes(query: string, limit: number, filter: EpisodeFilter = {}): Hit[] {
    return this.ftsSearch('episodes', query, limit, episodeWhere(filter));
  }


  getEpisode(id: string): Episode | null {
    const r = this.db.prepare('SELECT * FROM episodes WHERE id = ?').get(id) as any;
    return r ? { id: r.id, ts: r.ts, kind: r.kind, refId: r.ref_id, text: r.text, meta: JSON.parse(r.meta) } : null;
  }

  // ---- Tool calls：心智的审计（§5.3）----

  insertToolCall(c: ToolCallRecord): void {
    this.db.prepare('INSERT INTO tool_calls (id, wake_id, ts, tool, args, outcome, result, why_rejected, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(c.id, c.wakeId, c.ts, c.tool, JSON.stringify(c.args ?? null), c.outcome, JSON.stringify(c.result ?? null), c.whyRejected, c.durationMs);
  }

  listToolCalls(wakeId: string): ToolCallRecord[] {
    return (this.db.prepare('SELECT * FROM tool_calls WHERE wake_id = ? ORDER BY ts ASC').all(wakeId) as any[]).map((r) => ({
      id: r.id, wakeId: r.wake_id, ts: r.ts, tool: r.tool, args: JSON.parse(r.args), outcome: r.outcome,
      result: r.result ? JSON.parse(r.result) : null, whyRejected: r.why_rejected, durationMs: r.duration_ms,
    }));
  }

  listRecentToolCalls(limit: number): ToolCallRecord[] {
    return (this.db.prepare('SELECT * FROM tool_calls ORDER BY ts DESC LIMIT ?').all(limit) as any[]).map((r) => ({
      id: r.id, wakeId: r.wake_id, ts: r.ts, tool: r.tool, args: JSON.parse(r.args), outcome: r.outcome,
      result: r.result ? JSON.parse(r.result) : null, whyRejected: r.why_rejected, durationMs: r.duration_ms,
    }));
  }

  // ---- Hands（§6）----

  insertHand(h: Hand): void {
    this.db.prepare(`
      INSERT INTO hands (id, goal_id, thread_id, state, what, why, isolation, network, worktree, branch, base_branch, budget_tokens, tokens_used, started_at, finished_at, report, risk, changes, turn_id, wake_id, disposed, repo, verification, dir, verify_cmd, scale, base_sha, origin, access, grants)
      VALUES (?,?, ?,?, ?,?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(h.id, h.goalId, h.threadId, h.state, h.what, h.why, h.isolation, h.network ? 1 : 0, h.worktree, h.branch, h.baseBranch, h.budgetTokens, h.tokensUsed, h.startedAt, h.finishedAt, h.report, h.risk ? JSON.stringify(h.risk) : null, h.changes ? JSON.stringify(h.changes) : null, h.turnId, h.wakeId, h.disposed ? 1 : 0, h.repo ?? null, h.verification ? JSON.stringify(h.verification) : null, h.dir ?? null, h.verifyCmd ?? null, h.scale ? JSON.stringify(h.scale) : null, h.baseSha ?? null, h.origin ?? null, h.access ?? null, h.grants?.length ? JSON.stringify(h.grants) : null);
  }

  getHand(id: string): Hand | null {
    const r = this.db.prepare('SELECT * FROM hands WHERE id = ?').get(id) as any;
    return r ? this.rowToHand(r) : null;
  }

  updateHand(id: string, patch: Partial<Hand>): void {
    const sets: string[] = []; const params: any[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (k === 'id') continue;
      sets.push(`${this.camelToSnake(k)} = ?`);
      params.push(typeof v === 'boolean' ? (v ? 1 : 0) : this.serialize(v));
    }
    this.applyPatch('hands', id, sets, params);
  }

  listHands(filter: { state?: Hand['state'][]; goalId?: string; disposed?: boolean; limit?: number } = {}): Hand[] {
    let sql = 'SELECT * FROM hands WHERE 1=1'; const params: any[] = [];
    if (filter.state) { sql += ` AND state IN (${filter.state.map(() => '?').join(',')})`; params.push(...filter.state); }
    if (filter.goalId) { sql += ' AND goal_id = ?'; params.push(filter.goalId); }
    if (filter.disposed !== undefined) { sql += ' AND disposed = ?'; params.push(filter.disposed ? 1 : 0); }
    sql += ' ORDER BY started_at DESC';
    if (filter.limit) { sql += ' LIMIT ?'; params.push(filter.limit); }
    return (this.db.prepare(sql).all(...params) as any[]).map((r) => this.rowToHand(r));
  }

  findHandByThread(threadId: string): Hand | null {
    const r = this.db.prepare('SELECT * FROM hands WHERE thread_id = ? ORDER BY started_at DESC LIMIT 1').get(threadId) as any;
    return r ? this.rowToHand(r) : null;
  }

  // 目标最近一只手的线程：复用线程时用（§6.1）
  latestThreadForGoal(goalId: string): string | null {
    const r = this.db.prepare('SELECT thread_id FROM hands WHERE goal_id = ? AND thread_id IS NOT NULL ORDER BY started_at DESC LIMIT 1').get(goalId) as { thread_id: string } | undefined;
    return r?.thread_id ?? null;
  }

  // ---- Chief：键值（§3.2）----

  getChief(key: string): string | null {
    const r = this.db.prepare('SELECT value FROM chief WHERE key = ?').get(key) as { value: string } | undefined;
    return r?.value ?? null;
  }

  setChief(key: string, value: string | null): void {
    if (value === null) this.db.prepare('DELETE FROM chief WHERE key = ?').run(key);
    else this.db.prepare('INSERT OR REPLACE INTO chief (key, value) VALUES (?, ?)').run(key, value);
  }

  // ---- 守卫要的真实计数 ----

  // 守卫的预算只算自主花的：心智、手、对手。回放是用户亲手跑的实验，记账但不占预算，不然跑几次回放心智就休眠一天
  tokensSince(ts: string): number {
    const r = this.db.prepare(`SELECT COALESCE(SUM(amount), 0) s FROM ledger WHERE kind = 'tokens' AND ts >= ? AND (ref IS NULL OR ref NOT LIKE 'replay:%')`).get(ts) as { s: number };
    return r.s;
  }

  // 各角色用了多少（ledger 的 ref 以 chief: / hand: / adversary: / replay: 开头）
  tokensByRefKind(since: string, until?: string): { chief: number; hand: number; adversary: number; replay: number; other: number } {
    const rows = this.db.prepare(`SELECT substr(ref, 1, instr(ref, ':') - 1) k, COALESCE(SUM(amount), 0) s FROM ledger WHERE kind = 'tokens' AND ts >= ? AND ts <= ? GROUP BY k`).all(since, until ?? '9999') as Array<{ k: string | null; s: number }>;
    const out = { chief: 0, hand: 0, adversary: 0, replay: 0, other: 0 };
    for (const r of rows) { if (r.k === 'chief') out.chief += r.s; else if (r.k === 'hand') out.hand += r.s; else if (r.k === 'adversary') out.adversary += r.s; else if (r.k === 'replay') out.replay += r.s; else out.other += r.s; }
    return out;
  }

  countItemsSince(type: InboxItem['type'], ts: string): number {
    const r = this.db.prepare('SELECT COUNT(*) c FROM items WHERE type = ? AND created_at >= ?').get(type, ts) as { c: number };
    return r.c;
  }

  // 用掉了几次：第 3 档的汇总给里面每一条各记一行、时刻相同，合起来算一次；第 4 档没有汇总，逐条算
  countNudgesSince(tier: number, ts: string): number {
    const r = this.db.prepare(`SELECT COUNT(${tier === 3 ? 'DISTINCT ts' : '*'}) c FROM attention WHERE nudge_tier = ? AND ts >= ?`).get(tier, ts) as { c: number };
    return r.c;
  }

  // 记忆的账要的体积：几张只增的表各有多少行、库文件多大
  countRows(table: 'episodes' | 'signals' | 'tool_calls' | 'activity' | 'items' | 'wakes'): number {
    return (this.db.prepare(`SELECT COUNT(*) c FROM ${table}`).get() as { c: number }).c;
  }

  dbSizeBytes(): number {
    return (this.db.pragma('page_count', { simple: true }) as number) * (this.db.pragma('page_size', { simple: true }) as number);
  }

  backupTo(path: string): void {
    this.db.exec(`VACUUM INTO '${path.replace(/'/g, "''")}'`);
  }

  // ---- Attention ----

  insertAttention(entry: AttentionEntry): void {
    this.db.prepare(`
      INSERT INTO attention (ts, state, source, inbox_read_at, nudge_tier, nudge_item_id, reacted_after_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      entry.ts, entry.state, entry.source, entry.inboxReadAt ?? null,
      entry.nudgeTier ?? null, entry.nudgeItemId ?? null, entry.reactedAfterMs ?? null
    );
  }

  // ---- 感知的活动账（§4.6）----
  addActivity(rows: Array<{ minute: string; app: string; host: string | null; title: string | null; seconds: number }>): void {
    const stmt = this.db.prepare('INSERT INTO activity (minute, app, host, title, seconds) VALUES (?, ?, ?, ?, ?)');
    this.db.transaction(() => { for (const r of rows) stmt.run(r.minute, r.app, r.host, r.title, r.seconds); })();
  }

  activitySince(minute: string): Array<{ minute: string; app: string; host: string | null; title: string | null; seconds: number }> {
    return this.db.prepare('SELECT minute, app, host, title, seconds FROM activity WHERE minute >= ? ORDER BY minute').all(minute) as Array<{ minute: string; app: string; host: string | null; title: string | null; seconds: number }>;
  }

  pruneActivity(beforeMinute: string): number {
    return this.db.prepare('DELETE FROM activity WHERE minute < ?').run(beforeMinute).changes;
  }

  // ---- 联网的账（D76）----
  insertWebCall(r: WebCallRow): void {
    this.db.prepare('INSERT INTO web_calls (id, ts, by_kind, by_ref, kind, input, status, cached, detail, content, tokens, ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(r.id, r.ts, r.byKind, r.byRef, r.kind, r.input, r.status, r.cached ? 1 : 0, JSON.stringify(r.detail), r.content, r.tokens, r.ms);
  }

  // 只看元数据时不带全文：一页正文可能几十万字
  listWebCalls(o: { limit?: number; since?: string; byRef?: string; withContent?: boolean } = {}): WebCallRow[] {
    const where: string[] = [];
    const args: unknown[] = [];
    if (o.since) { where.push('ts >= ?'); args.push(o.since); }
    if (o.byRef) { where.push('by_ref = ?'); args.push(o.byRef); }
    const cols = o.withContent ? '*' : 'id, ts, by_kind, by_ref, kind, input, status, cached, detail, NULL AS content, tokens, ms';
    return (this.db.prepare(`SELECT ${cols} FROM web_calls ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ts DESC, rowid DESC LIMIT ?`).all(...args, o.limit ?? 50) as any[]).map((r) => this.rowToWebCall(r));
  }

  getWebCall(id: string): WebCallRow | null {
    const r = this.db.prepare('SELECT * FROM web_calls WHERE id = ?').get(id) as any;
    return r ? this.rowToWebCall(r) : null;
  }

  // 回放：原唤醒里同一次查询（同一个查询词或网址）那一条
  findWebCall(byRef: string, kind: 'search' | 'fetch', input: string): WebCallRow | null {
    const r = this.db.prepare(`SELECT * FROM web_calls WHERE by_ref = ? AND kind = ? AND input = ? AND status = 'ok' ORDER BY ts LIMIT 1`).get(byRef, kind, input) as any;
    return r ? this.rowToWebCall(r) : null;
  }

  // 占当天上限的：真的发出去了的（被拒的、命中缓存的不算）
  countWebCallsSince(ts: string): number {
    return (this.db.prepare(`SELECT COUNT(*) c FROM web_calls WHERE ts >= ? AND status != 'rejected' AND cached = 0`).get(ts) as { c: number }).c;
  }

  pruneWebCalls(before: string): number {
    return this.db.prepare('DELETE FROM web_calls WHERE ts < ?').run(before).changes;
  }

  private rowToWebCall(r: any): WebCallRow {
    return { id: r.id, ts: r.ts, byKind: r.by_kind, byRef: r.by_ref, kind: r.kind, input: r.input, status: r.status, cached: !!r.cached, detail: JSON.parse(r.detail || '{}'), content: r.content ?? null, tokens: r.tokens, ms: r.ms };
  }

  listAttention(limit: number): AttentionEntry[] {
    return (this.db.prepare('SELECT * FROM attention ORDER BY ts DESC, id DESC LIMIT ?').all(limit) as any[]).map(r => this.rowToAttention(r));
  }

  // 梯子投递换来了反应：回填延迟（§8.4）
  recordReactionDelay(attentionId: number, ms: number): void {
    this.db.prepare('UPDATE attention SET reacted_after_ms = ? WHERE id = ? AND reacted_after_ms IS NULL').run(ms, attentionId);
  }

  // ---- Guard ----

  getGuard(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM guard WHERE key = ?').get(key) as any;
    return row ? row.value : null;
  }

  setGuard(key: string, value: string): void {
    this.db.prepare('INSERT OR REPLACE INTO guard (key, value) VALUES (?, ?)').run(key, value);
  }

  // ---- Ledger ----

  insertLedgerEntry(ts: string, kind: 'tokens' | 'wake' | 'interrupt', goalId: string | null, amount: number, ref: string | null = null): void {
    this.db.prepare('INSERT INTO ledger (ts, kind, goal_id, amount, ref) VALUES (?, ?, ?, ?, ?)').run(ts, kind, goalId, amount, ref);
  }

  // ---- Helpers ----

  private rowToGoal(r: any): Goal {
    return {
      id: r.id,
      kind: r.kind,
      by: r.by,
      statement: r.statement,
      hypothesis: r.hypothesis,
      serves: JSON.parse(r.serves),
      tags: JSON.parse(r.tags),
      dependsOn: JSON.parse(r.depends_on),
      roots: JSON.parse(r.roots),
      state: r.state,
      priority: r.priority,
      budgetTokens: r.budget_tokens,
      authority: JSON.parse(r.authority),
      scopes: r.scopes ? JSON.parse(r.scopes) : {},
      record: JSON.parse(r.record),
      history: r.history ? JSON.parse(r.history) : [],
      createdAt: r.created_at,
      trialUntil: r.trial_until,
      lastReportAt: r.last_report_at,
      lastAcceptedAt: r.last_accepted_at,
      note: r.note,
    };
  }

  private rowToTrigger(r: any): Trigger {
    return {
      id: r.id,
      by: r.by,
      goalId: r.goal_id,
      why: r.why,
      when: JSON.parse(r.when_clause),
      deliver: r.deliver,
      coalesceMs: r.coalesce_ms,
      cooldownMs: r.cooldown_ms,
      maxFires: r.max_fires,
      expiresAt: r.expires_at,
      tokensPerFire: r.tokens_per_fire,
      state: r.state,
      fires: r.fires,
      failures: r.failures,
      createdAt: r.created_at,
      lastFiredAt: r.last_fired_at,
      latched: !!r.latched,
      ...(r.on_wake ? { onWake: JSON.parse(r.on_wake) as Trigger['onWake'] } : {}),
    };
  }

  private rowToItem(r: any): InboxItem {
    return {
      id: r.id,
      type: r.type,
      goalId: r.goal_id,
      reportId: r.report_id,
      handId: r.hand_id ?? null,
      status: r.status,
      title: r.title,
      detail: r.detail,
      source: r.source,
      badges: JSON.parse(r.badges),
      rLevel: r.r_level,
      capability: r.capability,
      options: r.options ? JSON.parse(r.options) : null,
      whyNow: r.why_now,
      nudge: r.nudge,
      landing: r.landing,
      undo: r.undo,
      createdAt: r.created_at,
      publishedAt: r.published_at,
      reaction: r.reaction,
      reactedAt: r.reacted_at,
      undoneAt: r.undone_at ?? null,
      adversary: r.adversary ? JSON.parse(r.adversary) : null,
      delivered: r.delivered ?? 0,
      seenAt: r.seen_at ?? null,
      seeBy: r.see_by ?? null,
      nudgedAt: r.nudged_at ?? null,
      heldUntil: r.held_until ?? null,
    };
  }

  private rowToWake(r: any): WakeRecord {
    return {
      id: r.id, ts: r.ts, reason: JSON.parse(r.reason), urgent: !!r.urgent,
      flags: r.flags ? JSON.parse(r.flags) : {}, selfNote: r.self_note, tokens: r.tokens, durationMs: r.duration_ms,
      outcome: r.outcome, toolCallCount: r.tool_call_count ?? 0, endedWith: r.ended_with ?? null, sleepUntil: r.sleep_until ?? null,
      threadId: r.thread_id ?? null, turnId: r.turn_id ?? null, toolsHash: r.tools_hash ?? null,
    };
  }

  private rowToMemory(r: any): MemoryEntry {
    return {
      id: r.id, layer: r.layer, text: r.text, sourceType: r.source_type, sourceRef: r.source_ref, confidence: r.confidence,
      by: r.by, goalId: r.goal_id, tags: JSON.parse(r.tags), status: r.status, supersedes: r.supersedes, supersededBy: r.superseded_by,
      createdAt: r.created_at, archivedAt: r.archived_at, archivedWhy: r.archived_why, recallCount: r.recall_count, lastRecalledAt: r.last_recalled_at,
      volatile: !!r.volatile, verifiedAt: r.verified_at ?? null,
    };
  }

  private rowToHand(r: any): Hand {
    return {
      id: r.id, goalId: r.goal_id, threadId: r.thread_id, state: r.state, what: r.what, why: r.why, isolation: r.isolation,
      network: !!r.network, worktree: r.worktree, branch: r.branch, baseBranch: r.base_branch, budgetTokens: r.budget_tokens,
      tokensUsed: r.tokens_used, startedAt: r.started_at, finishedAt: r.finished_at, report: r.report,
      risk: r.risk ? JSON.parse(r.risk) : null, changes: r.changes ? JSON.parse(r.changes) : null, turnId: r.turn_id,
      wakeId: r.wake_id, disposed: !!r.disposed, repo: r.repo ?? null, verification: r.verification ? JSON.parse(r.verification) : null, dir: r.dir ?? null,
      verifyCmd: r.verify_cmd ?? null, scale: r.scale ? JSON.parse(r.scale) : null, baseSha: r.base_sha ?? null, origin: r.origin ?? null, access: r.access ?? null, grants: r.grants ? JSON.parse(r.grants) : null,
    };
  }

  private rowToAttention(r: any): AttentionEntry {
    return {
      id: r.id,
      ts: r.ts,
      state: r.state,
      source: r.source,
      inboxReadAt: r.inbox_read_at,
      nudgeTier: r.nudge_tier,
      nudgeItemId: r.nudge_item_id,
      reactedAfterMs: r.reacted_after_ms,
    };
  }

  private applyPatch(table: 'goals' | 'triggers' | 'items' | 'memory' | 'hands', id: string, sets: string[], params: any[]): void {
    if (!sets.length) return;   // 空补丁：没有要改的
    this.db.prepare(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
  }

  private camelToSnake(s: string): string {
    return s.replace(/[A-Z]/g, m => '_' + m.toLowerCase());
  }

  private serialize(v: any): any {
    if (v === null || v === undefined) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    if (typeof v === 'object') return JSON.stringify(v);
    return v;
  }

  close(): void {
    this.db.close();
  }
}

// FTS5 的 MATCH 语法把引号、星号、AND 这些当操作符；把整段查询当一个短语。
function ftsQuote(q: string): string {
  return '"' + q.replace(/"/g, '""') + '"';
}

type Hit = { id: string; rank: number };
export interface MemoryFilter { layer?: MemoryLayer; status?: MemoryEntry['status'][]; goalId?: string; since?: string; until?: string }
export interface EpisodeFilter { since?: string; until?: string; kinds?: EpisodeKind[] }

// 筛选条件，列表和检索共用；没给的（null）不限
type Cond = [sql: string, params: string[]] | null;
interface Where { sql: string; params: string[] }
const where = (...conds: Cond[]): Where => {
  const given = conds.filter((c) => c !== null);
  return { sql: given.map(([sql]) => ` AND ${sql}`).join(''), params: given.flatMap(([, params]) => params) };
};
const is = (expr: string, value?: string): Cond => (value ? [`${expr} ?`, [value]] : null);
const oneOf = (col: string, values?: string[]): Cond => (values ? [`${col} IN (${values.map(() => '?').join(', ')})`, values] : null);
const memoryWhere = (f: MemoryFilter): Where => where(is('t.layer =', f.layer), oneOf('t.status', f.status), is('t.goal_id =', f.goalId), is('t.created_at >=', f.since), is('t.created_at <=', f.until));
const episodeWhere = (f: EpisodeFilter): Where => where(is('t.ts >=', f.since), is('t.ts <=', f.until), oneOf('t.kind', f.kinds?.length ? f.kinds : undefined));

// LIKE 的 % 和 _ 是通配符：要查的就是这两个字符时按字面匹配
const likeAnywhere = (w: string): string => `%${w.replace(/[\\%_]/g, '\\$&')}%`;

