-- The extensions the resident registry's schema depends on, declared by the
-- migration that first needs them (#73).
--
-- `docker/postgres/init` installs both into the compose container and
-- `scripts/db-extensions.mjs` installs them into a fresh Neon branch, and both
-- keep working unchanged — but neither is reached by a database built from the
-- committed migrations alone, which is what `tests/integration/migrations.test.ts`
-- does to a scratch database and what a new deployment does to an empty one.
-- The GIN index at the end of this file needs `pg_trgm` to exist, so the schema
-- has to declare it rather than assume it.
--
-- `IF NOT EXISTS`, so this is a no-op wherever one of the bootstrap paths got
-- there first.

-- Trigram similarity for §51's search and §42's duplicate detection (ADR-0007).
CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
-- Accent-insensitive comparison beside it (§59's normalized_name).
CREATE EXTENSION IF NOT EXISTS unaccent;--> statement-breakpoint
CREATE TYPE "public"."civil_status" AS ENUM('SINGLE', 'MARRIED', 'WIDOWED', 'SEPARATED', 'ANNULLED', 'DIVORCED');--> statement-breakpoint
CREATE TYPE "public"."resident_sex" AS ENUM('MALE', 'FEMALE');--> statement-breakpoint
CREATE TYPE "public"."resident_status" AS ENUM('ACTIVE', 'ARCHIVED', 'MERGED');--> statement-breakpoint
CREATE TABLE "resident_code_counters" (
	"municipality_id" uuid PRIMARY KEY NOT NULL,
	"next_value" integer DEFAULT 1 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "residents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"municipality_id" uuid NOT NULL,
	"barangay_id" uuid NOT NULL,
	"resident_code" text NOT NULL,
	"first_name" text NOT NULL,
	"middle_name" text,
	"last_name" text NOT NULL,
	"suffix" text,
	"date_of_birth" date NOT NULL,
	"sex" "resident_sex" NOT NULL,
	"civil_status" "civil_status" NOT NULL,
	"citizenship" text DEFAULT 'Filipino' NOT NULL,
	"purok_sitio" text,
	"house_number" text,
	"street" text,
	"additional_address" text,
	"mobile_number" text,
	"email" text,
	"normalized_name" text NOT NULL,
	"normalized_phone" text,
	"status" "resident_status" DEFAULT 'ACTIVE' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	"deleted_at" timestamp with time zone,
	"deleted_by" uuid,
	"deletion_reason" text,
	CONSTRAINT "residents_municipality_id_resident_code_key" UNIQUE("municipality_id","resident_code")
);
--> statement-breakpoint
ALTER TABLE "resident_code_counters" ADD CONSTRAINT "resident_code_counters_municipality_id_municipalities_id_fk" FOREIGN KEY ("municipality_id") REFERENCES "public"."municipalities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "residents" ADD CONSTRAINT "residents_municipality_id_municipalities_id_fk" FOREIGN KEY ("municipality_id") REFERENCES "public"."municipalities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "residents" ADD CONSTRAINT "residents_barangay_id_barangays_id_fk" FOREIGN KEY ("barangay_id") REFERENCES "public"."barangays"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "residents" ADD CONSTRAINT "residents_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "residents" ADD CONSTRAINT "residents_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "residents" ADD CONSTRAINT "residents_deleted_by_users_id_fk" FOREIGN KEY ("deleted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "residents_municipality_id_barangay_id_idx" ON "residents" USING btree ("municipality_id","barangay_id");--> statement-breakpoint
CREATE INDEX "residents_municipality_id_date_of_birth_idx" ON "residents" USING btree ("municipality_id","date_of_birth");--> statement-breakpoint
CREATE INDEX "residents_municipality_id_status_idx" ON "residents" USING btree ("municipality_id","status");--> statement-breakpoint
CREATE INDEX "residents_last_name_idx" ON "residents" USING btree ("last_name");--> statement-breakpoint
CREATE INDEX "residents_normalized_name_trgm_idx" ON "residents" USING gin ("normalized_name" gin_trgm_ops);