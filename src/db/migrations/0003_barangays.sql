CREATE TYPE "public"."barangay_status" AS ENUM('ACTIVE', 'INACTIVE');--> statement-breakpoint
CREATE TABLE "barangays" (
	"id" uuid PRIMARY KEY NOT NULL,
	"municipality_id" uuid NOT NULL,
	"name" text NOT NULL,
	"psgc_code" text,
	"status" "barangay_status" DEFAULT 'ACTIVE' NOT NULL,
	"address" text,
	"contact_information" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "barangays_municipality_id_name_key" UNIQUE("municipality_id","name"),
	CONSTRAINT "barangays_municipality_id_psgc_code_key" UNIQUE("municipality_id","psgc_code")
);
--> statement-breakpoint
ALTER TABLE "barangays" ADD CONSTRAINT "barangays_municipality_id_municipalities_id_fk" FOREIGN KEY ("municipality_id") REFERENCES "public"."municipalities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "barangays_municipality_id_idx" ON "barangays" USING btree ("municipality_id");