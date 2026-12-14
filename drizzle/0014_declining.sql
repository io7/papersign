ALTER TABLE "evidence_record" DROP CONSTRAINT "evidence_kind_valid";--> statement-breakpoint
ALTER TABLE "invitation" ADD COLUMN "declined_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "invitation" ADD COLUMN "decline_reason" text;--> statement-breakpoint
ALTER TABLE "invitation" ADD COLUMN "continued_without_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "evidence_record" ADD CONSTRAINT "evidence_kind_valid" CHECK ("evidence_record"."kind" in ('review', 'acceptance', 'decline', 'finalization'));