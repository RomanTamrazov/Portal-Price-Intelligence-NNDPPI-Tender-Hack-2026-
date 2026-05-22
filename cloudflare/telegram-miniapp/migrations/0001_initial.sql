CREATE TABLE IF NOT EXISTS search_jobs (
  id TEXT PRIMARY KEY,
  telegram_user_id INTEGER,
  chat_id INTEGER,
  query TEXT NOT NULL,
  canonical_query TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  normalized_json TEXT,
  source_summaries_json TEXT,
  offers_json TEXT,
  errors_json TEXT,
  timings_json TEXT,
  offers_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_search_jobs_user_created_at
  ON search_jobs (telegram_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS watch_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_user_id INTEGER NOT NULL,
  chat_id INTEGER NOT NULL,
  query TEXT NOT NULL,
  canonical_query TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_search_id TEXT,
  last_best_price REAL,
  last_status TEXT,
  last_checked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (telegram_user_id, query)
);

CREATE INDEX IF NOT EXISTS idx_watch_subscriptions_enabled_updated
  ON watch_subscriptions (enabled, updated_at ASC);
