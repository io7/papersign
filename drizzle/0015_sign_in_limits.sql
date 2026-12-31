CREATE TABLE "password_attempt" (
	"address_hash" text PRIMARY KEY NOT NULL,
	"attempts" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "mfa_method" text;--> statement-breakpoint
ALTER TABLE "session" ADD COLUMN "code_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "audit_document_idx" ON "audit_event" USING btree ("document_id","created_at");--> statement-breakpoint
-- What confirmed these sessions was not kept, so their open approvals to sign cannot say "authenticator".
UPDATE "signer_verification" SET "expires_at" = now() WHERE "factor" = 'session' AND "consumed_at" IS NULL AND "expires_at" > now();--> statement-breakpoint
-- Older versions kept any message here, and the owner of the document reads it. The ones that say what to do stay.
UPDATE "document_export" SET "error" = 'The PDF could not be prepared. Try again. If it keeps failing, contact the PaperSign operator.' WHERE "state" = 'failed' AND "error" !~* '(contact the PaperSign operator|account storage is full|prepare the download again)';
