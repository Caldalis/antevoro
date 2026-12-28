-- antevoro 状态存储 schema v5（architecture-v3.md v3.3 §3.2）
-- 新装直接建到这个形状；旧库由 repo.ts 的 migrate() 按 user_version 升。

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
  scopes TEXT NOT NULL DEFAULT '{}',
  record TEXT NOT NULL,
  history TEXT NOT NULL DEFAULT '[]',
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
  latched INTEGER NOT NULL DEFAULT 0,
  on_wake TEXT,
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
CREATE INDEX IF NOT EXISTS idx_signals_key ON signals(key);

CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  goal_id TEXT,
  thread_id TEXT NOT NULL,
  turn_id TEXT,
  ts TEXT NOT NULL,
  body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reports_ts ON reports(ts DESC);

CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK(type IN ('decide', 'finding', 'candidate', 'question', 'status')),
  goal_id TEXT,
  report_id TEXT,
  hand_id TEXT,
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
  undone_at TEXT,
  adversary TEXT,
  round_id TEXT,
  created_at TEXT NOT NULL,
  published_at TEXT,
  delivered INTEGER NOT NULL DEFAULT 0,
  seen_at TEXT,
  see_by TEXT,
  nudged_at TEXT,
  held_until TEXT,
  FOREIGN KEY (goal_id) REFERENCES goals(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_items_status ON items(status);
CREATE INDEX IF NOT EXISTS idx_items_goal ON items(goal_id);

CREATE TABLE IF NOT EXISTS rounds (
  id TEXT PRIMARY KEY,
  opened_at TEXT NOT NULL,
  closed_at TEXT,
  item_ids TEXT NOT NULL DEFAULT '[]',
  note TEXT
);

CREATE TABLE IF NOT EXISTS wakes (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  reason TEXT NOT NULL,
  urgent INTEGER NOT NULL DEFAULT 0,
  digest_hash TEXT NOT NULL,
  decisions TEXT NOT NULL DEFAULT '[]',
  self_note TEXT,
  tokens INTEGER,
  duration_ms INTEGER,
  outcome TEXT,
  flags TEXT NOT NULL DEFAULT '{}',
  tool_call_count INTEGER NOT NULL DEFAULT 0,
  ended_with TEXT CHECK(ended_with IN ('sleep', 'no_sleep', 'error')),
  sleep_until TEXT,
  thread_id TEXT,
  turn_id TEXT,
  tools_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_wakes_ts ON wakes(ts DESC);

CREATE TABLE IF NOT EXISTS attention (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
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
  ref TEXT
);
CREATE INDEX IF NOT EXISTS idx_ledger_ts ON ledger(ts DESC);

CREATE TABLE IF NOT EXISTS guard (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 事实层与经验层（§3.1、§3.3）
CREATE TABLE IF NOT EXISTS memory (
  id TEXT PRIMARY KEY,
  layer TEXT NOT NULL CHECK(layer IN ('fact', 'experience')),
  text TEXT NOT NULL,
  source_type TEXT NOT NULL CHECK(source_type IN ('user_said', 'user_edited', 'user_reacted', 'observed', 'hand_reported', 'web', 'inferred')),
  source_ref TEXT,
  confidence REAL NOT NULL CHECK(confidence >= 0 AND confidence <= 1),
  by TEXT NOT NULL CHECK(by IN ('chief', 'user', 'system')),
  goal_id TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL CHECK(status IN ('active', 'superseded', 'archived')) DEFAULT 'active',
  supersedes TEXT,
  superseded_by TEXT,
  created_at TEXT NOT NULL,
  archived_at TEXT,
  archived_why TEXT,
  recall_count INTEGER NOT NULL DEFAULT 0,
  last_recalled_at TEXT,
  volatile INTEGER NOT NULL DEFAULT 0,
  verified_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_memory_status ON memory(status, layer);
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(id UNINDEXED, text, tags, tokenize='trigram');

-- 经历层：只追加（§3.1）
CREATE TABLE IF NOT EXISTS episodes (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('wake', 'signal', 'report', 'reaction', 'tool_call', 'system', 'edit')),
  ref_id TEXT,
  text TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_episodes_ts ON episodes(ts DESC);
CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(id UNINDEXED, text, tokenize='trigram');

-- 心智每次工具调用的审计（§5.3）
CREATE TABLE IF NOT EXISTS tool_calls (
  id TEXT PRIMARY KEY,
  wake_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  tool TEXT NOT NULL,
  args TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('accepted', 'rejected', 'failed')),
  result TEXT,
  why_rejected TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_tool_calls_wake ON tool_calls(wake_id);

-- 手的账本（§3.2、§6）
CREATE TABLE IF NOT EXISTS hands (
  id TEXT PRIMARY KEY,
  goal_id TEXT,
  thread_id TEXT,
  state TEXT NOT NULL CHECK(state IN ('queued', 'working', 'finished', 'blocked', 'failed', 'stopped', 'lost')),
  what TEXT NOT NULL,
  why TEXT NOT NULL,
  isolation TEXT NOT NULL CHECK(isolation IN ('worktree', 'read_only', 'copy', 'sidecar', 'scratch')),
  network INTEGER NOT NULL DEFAULT 1,
  worktree TEXT,
  branch TEXT,
  base_branch TEXT,
  budget_tokens INTEGER,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  started_at TEXT,
  finished_at TEXT,
  report TEXT,
  risk TEXT,
  changes TEXT,
  turn_id TEXT,
  wake_id TEXT,
  disposed INTEGER NOT NULL DEFAULT 0,
  repo TEXT,
  verification TEXT,
  dir TEXT,
  verify_cmd TEXT,
  scale TEXT,
  base_sha TEXT,
  origin TEXT,
  access TEXT,
  grants TEXT,
  FOREIGN KEY (goal_id) REFERENCES goals(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_hands_state ON hands(state);
CREATE INDEX IF NOT EXISTS idx_hands_goal ON hands(goal_id);

-- 心智线程的身份与视图渲染状态（§3.2）
CREATE TABLE IF NOT EXISTS chief (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- 感知的活动账（architecture §4.6）：按分钟聚合的前台应用、浏览器站点与标签标题，排除名单里的从不进来；保留 retention_days
CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  minute TEXT NOT NULL,
  app TEXT NOT NULL,
  host TEXT,
  title TEXT,
  seconds INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_activity_minute ON activity(minute);


-- 联网的账（D76）：心智与手的每一次搜索、抓取，查询词与网址全部可查；结果全文留着给回放，保留 [web] retention_days
CREATE TABLE IF NOT EXISTS web_calls (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  by_kind TEXT NOT NULL CHECK(by_kind IN ('chief', 'hand')),
  by_ref TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('search', 'fetch')),
  input TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('ok', 'error', 'rejected')),
  cached INTEGER NOT NULL DEFAULT 0,
  detail TEXT NOT NULL DEFAULT '{}',
  content TEXT,
  tokens INTEGER NOT NULL DEFAULT 0,
  ms INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_web_calls_ts ON web_calls(ts DESC);
CREATE INDEX IF NOT EXISTS idx_web_calls_ref ON web_calls(by_ref);
