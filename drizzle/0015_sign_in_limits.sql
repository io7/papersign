CREATE TABLE "password_attempt" (
	"address_hash" text PRIMARY KEY NOT NULL,
	"attempts" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "mfa_method" text;--> statement-breakpoint
CREATE INDEX "audit_document_idx" ON "audit_event" USING btree ("document_id","created_at");