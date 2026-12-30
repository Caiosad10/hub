CREATE TABLE manual_interests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  tag TEXT NOT NULL,
  polarity TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX manual_interests_kind_tag_unique
  ON manual_interests (kind, lower(tag));
--> statement-breakpoint
CREATE TABLE avoided_titles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  based_on TEXT,
  recommendation_id INTEGER,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX avoided_titles_title_kind_unique
  ON avoided_titles (lower(title), kind);
--> statement-breakpoint
ALTER TABLE recommendations ADD COLUMN decision_backlog_item_id INTEGER;
--> statement-breakpoint
ALTER TABLE recommendations ADD COLUMN decision_created_item INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE recommendations ADD COLUMN decision_previous_state INTEGER;
--> statement-breakpoint
ALTER TABLE recommendations ADD COLUMN decision_previous_deleted_at INTEGER;
--> statement-breakpoint
ALTER TABLE recommendations ADD COLUMN decision_created_taste_pick INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE recommendations ADD COLUMN decision_created_avoid INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
INSERT OR IGNORE INTO avoided_titles (title, kind, based_on, recommendation_id, created_at)
SELECT title, kind, based_on, id, COALESCE(answered_at, created_at)
FROM recommendations
WHERE answer = 'nao';
