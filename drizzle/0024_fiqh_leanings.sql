CREATE TABLE "fiqh_leanings" (
	"dossier_id" uuid PRIMARY KEY NOT NULL,
	"part" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "fiqh_leanings" ADD CONSTRAINT "fiqh_leanings_dossier_id_fiqh_dossiers_id_fk" FOREIGN KEY ("dossier_id") REFERENCES "public"."fiqh_dossiers"("id") ON DELETE no action ON UPDATE no action;