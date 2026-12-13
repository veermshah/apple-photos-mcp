CREATE TABLE "preview_cache" (
	"uuid" text PRIMARY KEY NOT NULL,
	"data" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "preview_requests" (
	"uuid" text PRIMARY KEY NOT NULL,
	"requested_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "photos" ADD COLUMN "preview_cached" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "preview_cache" ADD CONSTRAINT "preview_cache_uuid_photos_uuid_fk" FOREIGN KEY ("uuid") REFERENCES "public"."photos"("uuid") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "preview_requests" ADD CONSTRAINT "preview_requests_uuid_photos_uuid_fk" FOREIGN KEY ("uuid") REFERENCES "public"."photos"("uuid") ON DELETE cascade ON UPDATE no action;