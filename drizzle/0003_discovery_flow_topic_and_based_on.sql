ALTER TABLE feed_cards ADD COLUMN topic_title text;
--> statement-breakpoint
ALTER TABLE feed_cards ADD COLUMN category text;
--> statement-breakpoint
ALTER TABLE recommendations ADD COLUMN based_on text;
