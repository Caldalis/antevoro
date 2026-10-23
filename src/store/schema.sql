-- antevoro 状态存储 schema
-- 对应 architecture-v3.md §3.1

CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('top', 'small')),
  by TEXT NOT NULL CHECK(by IN ('user', 'chief', 'system')),
  statement TEXT NOT NULL,
  hypothesis TEXT,
  serves TEXT NOT NULL DEFAULT '[]',
  tags TEXT NOT NULL DEFAULT '[]',
  depends_on TEXT NOT NULL DEFAULT '[]',
  roots TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL CHECK(state IN ('orienting', 'active', 'trial', 'paused', 'archived', 'done')),
  priority INTEGER NOT NULL DEFAULT 99,
  budget_tokens INTEGER NOT NULL,
  authority TEXT NOT NULL,
  record TEXT NOT NULL,
  thread_id TEXT,
  worktree TEXT,
  created_at TEXT NOT NULL,
  trial_until TEXT,
  last_report_at TEXT,
  last_accepted_at TEXT,
  note TEXT
);

CREATE INDEX IF NOT EXISTS idx_goals_state ON goals(state);
CREATE INDEX IF NOT EXISTS idx_goals_kind ON goals(kind);

CREATE TABLE IF NOT EXISTS triggers (
  id TEXT PRIMARY KEY,
  by TEXT NOT NULL CHECK(by IN ('chief', 'user', 'system')),
  goal_id TEXT,
  why TEXT NOT NULL,
  when_clause TEXT NOT NULL,
  deliver TEXT NOT NULL,
  coalesce_ms INTEGER NOT NULL DEFAULT 60000,
  cooldown_ms INTEGER NOT NULL DEFAULT 900000,
  max_fires INTEGER,
  expires_at TEXT,
  tokens_per_fire INTEGER,
  state TEXT NOT NULL CHECK(state IN ('active', 'disabled')) DEFAULT 'active',
  fires INTEGER NOT NULL DEFAULT 0,
  failures INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_fired_at TEXT,
  FOREIGN KEY (goal_id) REFERENCES goals(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_triggers_state ON triggers(state);
CREATE INDEX IF NOT EXISTS idx_triggers_goal ON triggers(goal_id);

CREATE TABLE IF NOT EXISTS signals (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  source TEXT NOT NULL,
  type TEXT NOT NULL,
  key TEXT,
  payload TEXT NOT NULL,
  salience INTEGER NOT NULL CHECK(salience IN (0, 1, 2, 3)),
  consumed_by TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_signals_ts ON signals(ts DESC);
CREATE INDEX IF NOT EXISTS idx_signals_type ON signals(type);
CREATE INDEX IF NOT EXISTS idx_signals_key ON signals(key) WHERE key IS NOT NULL;

CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  turn_id TEXT,
  ts TEXT NOT NULL,
  body TEXT NOT NULL,
  FOREIGN KEY (goal_id) REFERENCES goals(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_reports_goal ON reports(goal_id);
CREATE INDEX IF NOT EXISTS idx_reports_ts ON reports(ts DESC);

CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK(type IN ('decide', 'finding', 'candidate', 'question', 'status')),
  goal_id TEXT,
  report_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('pending', 'published', 'reacted', 'held', 'dropped')),
  title TEXT NOT NULL,
  detail TEXT,
  source TEXT,
  badges TEXT NOT NULL DEFAULT '[]',
  r_level TEXT CHECK(r_level IN ('R1', 'R2', 'R3')),
  capability TEXT,
  options TEXT,
  why_now TEXT,
  nudge INTEGER CHECK(nudge IN (0, 1, 2, 3, 4)),
  landing TEXT,
  undo TEXT,
  reaction TEXT,
  reacted_at TEXT,
  round_id TEXT,
  created_at TEXT NOT NULL,
  published_at TEXT,
  FOREIGN KEY (goal_id) REFERENCES goals(id) ON DELETE SET NULL,
  FOREIGN KEY (report_id) REFERENCES reports(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_items_status ON items(status);
CREATE INDEX IF NOT EXISTS idx_items_goal ON items(goal_id);
CREATE INDEX IF NOT EXISTS idx_items_round ON items(round_id);

CREATE TABLE IF NOT EXISTS rounds (
  id TEXT PRIMARY KEY,
  opened_at TEXT NOT NULL,
  closed_at TEXT,
  item_ids TEXT NOT NULL DEFAULT '[]',
  note TEXT
);

CREATE INDEX IF NOT EXISTS idx_rounds_opened ON rounds(opened_at DESC);

CREATE TABLE IF NOT EXISTS wakes (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  reason TEXT NOT NULL,
  urgent INTEGER NOT NULL DEFAULT 0,
  digest_hash TEXT NOT NULL,
  decisions TEXT NOT NULL,
  self_note TEXT,
  tokens INTEGER,
  duration_ms INTEGER,
  outcome TEXT
);

CREATE INDEX IF NOT EXISTS idx_wakes_ts ON wakes(ts DESC);

CREATE TABLE IF NOT EXISTS attention (
  ts TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK(state IN ('focused', 'gap', 'away')),
  source TEXT NOT NULL,
  inbox_read_at TEXT,
  nudge_tier INTEGER CHECK(nudge_tier IN (0, 1, 2, 3, 4)),
  nudge_item_id TEXT,
  reacted_after_ms INTEGER
);

CREATE INDEX IF NOT EXISTS idx_attention_ts ON attention(ts DESC);

CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('tokens', 'wake', 'interrupt')),
  goal_id TEXT,
  amount INTEGER NOT NULL,
  FOREIGN KEY (goal_id) REFERENCES goals(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_ledger_ts ON ledger(ts DESC);
CREATE INDEX IF NOT EXISTS idx_ledger_kind ON ledger(kind);

CREATE TABLE IF NOT EXISTS guard (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
