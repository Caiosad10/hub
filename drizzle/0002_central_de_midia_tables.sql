DROP TABLE IF EXISTS entries;
--> statement-breakpoint
DROP TABLE IF EXISTS entry_details;
--> statement-breakpoint
CREATE TABLE profile (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL DEFAULT 'Você',
  onboarded INTEGER NOT NULL DEFAULT 0,
  selected_title TEXT,
  wave_theme INTEGER NOT NULL DEFAULT 0,
  toggles TEXT NOT NULL DEFAULT '{}'
);
--> statement-breakpoint
CREATE TABLE taste_picks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT 'catalogo',
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE feed_cards (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL,
  kicker TEXT NOT NULL,
  ago TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT '',
  amber INTEGER NOT NULL DEFAULT 0,
  sub TEXT NOT NULL DEFAULT '',
  image_key TEXT,
  image_blob_key TEXT,
  text1 TEXT NOT NULL DEFAULT '',
  text2 TEXT NOT NULL DEFAULT '',
  facts TEXT NOT NULL DEFAULT '[]',
  backlog_title TEXT,
  backlog_sub TEXT,
  backlog_kind TEXT,
  seen INTEGER NOT NULL DEFAULT 0,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE backlog_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  sub TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  image_key TEXT,
  image_blob_key TEXT,
  state INTEGER NOT NULL DEFAULT 0,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);
--> statement-breakpoint
CREATE TABLE recommendations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  kicker TEXT NOT NULL DEFAULT '',
  why TEXT NOT NULL DEFAULT '',
  sub TEXT NOT NULL DEFAULT '',
  image_key TEXT,
  image_blob_key TEXT,
  answer TEXT,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE notices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  when_label TEXT NOT NULL,
  what TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0
);
