import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type {
  Goal, Trigger, Signal, HandReport, InboxItem, AttentionEntry, GuardValues
} from '../shared/types.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCHEMA_SQL = readFileSync(join(__dirname, 'schema.sql'), 'utf8');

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
    this.db.exec(SCHEMA_SQL);
  }

  // ---- Goals ----

  insertGoal(goal: Goal): void {
    this.db.prepare(`
      INSERT INTO goals (
        id, kind, by, statement, hypothesis, serves, tags, depends_on, roots,
        state, priority, budget_tokens, authority, record, thread_id, worktree,
        created_at, trial_until, last_report_at, last_accepted_at, note
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      goal.id, goal.kind, goal.by, goal.statement, goal.hypothesis,
      JSON.stringify(goal.serves), JSON.stringify(goal.tags), JSON.stringify(goal.dependsOn),
      JSON.stringify(goal.roots), goal.state, goal.priority, goal.budgetTokens,
      JSON.stringify(goal.authority), JSON.stringify(goal.record),
      goal.threadId ?? null, goal.worktree ?? null, goal.createdAt,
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
    params.push(id);
    this.db.prepare(`UPDATE goals SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  }

  // ---- Triggers ----

  insertTrigger(trigger: Trigger): void {
    this.db.prepare(`
      INSERT INTO triggers (
        id, by, goal_id, why, when_clause, deliver, coalesce_ms, cooldown_ms,
        max_fires, expires_at, tokens_per_fire, state, fires, failures,
        created_at, last_fired_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      trigger.id, trigger.by, trigger.goalId ?? null, trigger.why,
      JSON.stringify(trigger.when), trigger.deliver, trigger.coalesceMs, trigger.cooldownMs,
      trigger.maxFires ?? null, trigger.expiresAt ?? null, trigger.tokensPerFire ?? null,
      trigger.state, trigger.fires, trigger.failures, trigger.createdAt,
      trigger.lastFiredAt ?? null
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
      const col = this.camelToSnake(k);
      sets.push(`${col} = ?`);
      params.push(this.serialize(v));
    }
    params.push(id);
    this.db.prepare(`UPDATE triggers SET ${sets.join(', ')} WHERE id = ?`).run(...params);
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

  drainSignals(since: string): Signal[] {
    const rows = this.db.prepare('SELECT * FROM signals WHERE ts > ? ORDER BY ts ASC').all(since) as any[];
    return rows.map(r => JSON.parse(r.payload) as Signal);
  }

  // ---- Reports ----

  insertReport(id: string, goalId: string, threadId: string, turnId: string | null, ts: string, body: HandReport): void {
    this.db.prepare(`
      INSERT INTO reports (id, goal_id, thread_id, turn_id, ts, body)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, goalId, threadId, turnId ?? null, ts, JSON.stringify(body));
  }

  getReport(id: string): { id: string; goalId: string; body: HandReport } | null {
    const row = this.db.prepare('SELECT * FROM reports WHERE id = ?').get(id) as any;
    if (!row) return null;
    return { id: row.id, goalId: row.goal_id, body: JSON.parse(row.body) };
  }

  // ---- Items ----

  insertItem(item: InboxItem): void {
    this.db.prepare(`
      INSERT INTO items (
        id, type, goal_id, report_id, status, title, detail, source, badges,
        r_level, capability, options, why_now, nudge, landing, undo,
        reaction, reacted_at, round_id, created_at, published_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      item.id, item.type, item.goalId ?? null, item.reportId ?? null, item.status,
      item.title, item.detail ?? null, item.source ?? null, JSON.stringify(item.badges),
      item.rLevel ?? null, item.capability ?? null, item.options ? JSON.stringify(item.options) : null,
      item.whyNow ?? null, item.nudge ?? null, item.landing ?? null, item.undo ?? null,
      item.reaction ?? null, item.reactedAt ?? null, null, item.createdAt, item.publishedAt ?? null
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
    params.push(id);
    this.db.prepare(`UPDATE items SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  }

  // ---- Wakes ----

  insertWake(wake: { id: string; ts: string; reason: any; urgent: boolean; digestHash: string; decisions: any; selfNote: string | null; tokens: number | null; durationMs: number | null; outcome: string | null }): void {
    this.db.prepare(`
      INSERT INTO wakes (id, ts, reason, urgent, digest_hash, decisions, self_note, tokens, duration_ms, outcome)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      wake.id, wake.ts, JSON.stringify(wake.reason), wake.urgent ? 1 : 0, wake.digestHash,
      JSON.stringify(wake.decisions), wake.selfNote ?? null, wake.tokens ?? null, wake.durationMs ?? null,
      wake.outcome ?? null
    );
  }

  listWakes(limit: number): any[] {
    return this.db.prepare('SELECT * FROM wakes ORDER BY ts DESC LIMIT ?').all(limit) as any[];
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

  listAttention(limit: number): AttentionEntry[] {
    return (this.db.prepare('SELECT * FROM attention ORDER BY ts DESC LIMIT ?').all(limit) as any[]).map(r => this.rowToAttention(r));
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

  insertLedgerEntry(ts: string, kind: 'tokens' | 'wake' | 'interrupt', goalId: string | null, amount: number): void {
    this.db.prepare('INSERT INTO ledger (ts, kind, goal_id, amount) VALUES (?, ?, ?, ?)').run(ts, kind, goalId, amount);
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
      record: JSON.parse(r.record),
      threadId: r.thread_id,
      worktree: r.worktree,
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
    };
  }

  private rowToItem(r: any): InboxItem {
    return {
      id: r.id,
      type: r.type,
      goalId: r.goal_id,
      reportId: r.report_id,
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
    };
  }

  private rowToAttention(r: any): AttentionEntry {
    return {
      ts: r.ts,
      state: r.state,
      source: r.source,
      inboxReadAt: r.inbox_read_at,
      nudgeTier: r.nudge_tier,
      nudgeItemId: r.nudge_item_id,
      reactedAfterMs: r.reacted_after_ms,
    };
  }

  private camelToSnake(s: string): string {
    return s.replace(/[A-Z]/g, m => '_' + m.toLowerCase());
  }

  private serialize(v: any): any {
    if (v === null || v === undefined) return null;
    if (typeof v === 'object') return JSON.stringify(v);
    return v;
  }

  close(): void {
    this.db.close();
  }
}
