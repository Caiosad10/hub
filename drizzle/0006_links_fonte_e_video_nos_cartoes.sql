ALTER TABLE feed_cards ADD COLUMN source_url TEXT;
--> statement-breakpoint
ALTER TABLE feed_cards ADD COLUMN source_label TEXT;
--> statement-breakpoint
ALTER TABLE feed_cards ADD COLUMN link_label TEXT;
--> statement-breakpoint
ALTER TABLE recommendations ADD COLUMN source_url TEXT;
--> statement-breakpoint
ALTER TABLE recommendations ADD COLUMN source_label TEXT;
--> statement-breakpoint
ALTER TABLE recommendations ADD COLUMN link_label TEXT;
