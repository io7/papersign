ALTER TABLE "user" ADD COLUMN "default_place" text;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "date_style" text;--> statement-breakpoint
ALTER TABLE "user" ADD CONSTRAINT "user_date_style_valid" CHECK ("user"."date_style" IS NULL OR "user"."date_style" IN ('dots', 'long', 'iso'));