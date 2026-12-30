ALTER TABLE feed_cards ADD COLUMN event_at integer;
--> statement-breakpoint
ALTER TABLE feed_cards ADD COLUMN hoje_action text;
--> statement-breakpoint
ALTER TABLE feed_cards ADD COLUMN hoje_action_date text;
--> statement-breakpoint
UPDATE feed_cards
SET event_at = (
  SELECT r.due_at FROM reminders r
  WHERE r.due_at IS NOT NULL
    AND (r.title = feed_cards.backlog_title OR r.title = feed_cards.title OR r.title = feed_cards.topic_title)
  ORDER BY r.due_at ASC
  LIMIT 1
)
WHERE event_at IS NULL;
--> statement-breakpoint
UPDATE feed_cards
SET expires_at = event_at + 86400000
WHERE event_at IS NOT NULL
  AND (expires_at IS NULL OR expires_at < event_at + 86400000);
