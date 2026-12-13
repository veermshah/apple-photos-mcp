CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
ALTER TABLE "photos" ADD COLUMN "search_tsv" tsvector GENERATED ALWAYS AS (to_tsvector('english', "search_text")) STORED;
--> statement-breakpoint
CREATE INDEX "photos_search_tsv_gin" ON "photos" USING gin ("search_tsv");
--> statement-breakpoint
CREATE INDEX "photos_search_text_trgm" ON "photos" USING gin ("search_text" gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX "photos_place_text_trgm" ON "photos" USING gin ("place_text" gin_trgm_ops);
--> statement-breakpoint
ALTER TABLE "photo_text" ADD COLUMN "tsv" tsvector GENERATED ALWAYS AS (to_tsvector('english', "text")) STORED;
--> statement-breakpoint
CREATE INDEX "photo_text_tsv_gin" ON "photo_text" USING gin ("tsv");
--> statement-breakpoint
CREATE INDEX "photo_text_trgm" ON "photo_text" USING gin ("text" gin_trgm_ops);
