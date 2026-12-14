ALTER TABLE "invitation" ADD COLUMN "reminder_sent_for" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "invitation" ADD COLUMN "expiry_notice_sent_for" timestamp with time zone;--> statement-breakpoint
-- Links that expired before this release get no late notice.
UPDATE "invitation" SET "expiry_notice_sent_for" = "expires_at" WHERE "state" = 'pending' AND "expires_at" <= now();
