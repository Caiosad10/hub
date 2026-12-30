ALTER TABLE profile ADD COLUMN today_pick_id INTEGER;
--> statement-breakpoint
ALTER TABLE profile ADD COLUMN today_pick_date TEXT;
--> statement-breakpoint
ALTER TABLE feed_cards ADD COLUMN video_url TEXT;
--> statement-breakpoint
ALTER TABLE feed_cards ADD COLUMN video_label TEXT;
--> statement-breakpoint
ALTER TABLE feed_cards ADD COLUMN interacted_at INTEGER;
--> statement-breakpoint
ALTER TABLE feed_cards ADD COLUMN archived_at INTEGER;
--> statement-breakpoint
ALTER TABLE feed_cards ADD COLUMN expires_at INTEGER;
--> statement-breakpoint
UPDATE feed_cards SET expires_at = (unixepoch() + 86400) * 1000 WHERE expires_at IS NULL;
--> statement-breakpoint
ALTER TABLE backlog_items ADD COLUMN deleted_at INTEGER;
--> statement-breakpoint
ALTER TABLE recommendations ADD COLUMN video_url TEXT;
--> statement-breakpoint
ALTER TABLE recommendations ADD COLUMN video_label TEXT;
--> statement-breakpoint
ALTER TABLE recommendations ADD COLUMN answered_at INTEGER;
--> statement-breakpoint
ALTER TABLE recommendations ADD COLUMN archived_at INTEGER;
--> statement-breakpoint
UPDATE recommendations SET answered_at = unixepoch() * 1000 WHERE answer IS NOT NULL AND answered_at IS NULL;
--> statement-breakpoint
ALTER TABLE notices ADD COLUMN created_at INTEGER;
--> statement-breakpoint
ALTER TABLE notices ADD COLUMN expires_at INTEGER;
--> statement-breakpoint
UPDATE notices SET created_at = unixepoch() * 1000, expires_at = (unixepoch() + 604800) * 1000 WHERE created_at IS NULL;
--> statement-breakpoint
CREATE TABLE feed_signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  topic_title TEXT,
  category TEXT NOT NULL DEFAULT 'novidade',
  reaction TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  backlog_item_id INTEGER,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  type TEXT NOT NULL,
  headline TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '',
  source_label TEXT,
  source_url TEXT,
  checked_at INTEGER,
  due_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  snoozed_until INTEGER,
  image_key TEXT,
  image_blob_key TEXT,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
