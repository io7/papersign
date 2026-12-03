CREATE TABLE "document_evidence_signature" (
	"document_id" text PRIMARY KEY NOT NULL,
	"manifest_sha256" text NOT NULL,
	"algorithm" text NOT NULL,
	"key_id" text NOT NULL,
	"body" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "document_evidence_signature" ADD CONSTRAINT "document_evidence_signature_document_id_document_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."document"("id") ON DELETE no action ON UPDATE no action;