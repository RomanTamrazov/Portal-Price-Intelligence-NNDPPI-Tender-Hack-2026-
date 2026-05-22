ALTER TABLE search_jobs ADD COLUMN extra_json TEXT;

CREATE TABLE IF NOT EXISTS favorite_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_user_id INTEGER NOT NULL,
  chat_id INTEGER,
  canonical_query TEXT,
  source TEXT NOT NULL,
  offer_url TEXT NOT NULL,
  title TEXT NOT NULL,
  image_url TEXT,
  price REAL,
  currency TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (telegram_user_id, offer_url)
);

CREATE INDEX IF NOT EXISTS idx_favorite_items_user_updated
  ON favorite_items (telegram_user_id, updated_at DESC);
