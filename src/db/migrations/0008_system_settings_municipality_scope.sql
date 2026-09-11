-- §40's thresholds become the municipality's own (#75, ADR-0020).
--
-- Two kinds of row now share `system_settings`, exactly as they do in
-- `feature_flags` for §29: a null `municipality_id` is the platform default
-- for the key, and a row carrying one is that tenant's own value. The dropped
-- constraint is what made that impossible — a table-wide unique on `key`
-- allowed exactly one `resident.minor_max_age` on the platform. Its
-- replacement is `NULLS NOT DISTINCT`, so the platform defaults still conflict
-- with themselves and a re-run of `pnpm db:seed` cannot insert a second one.
--
-- Additive for every existing row: the new column is nullable, so every row
-- already in the table becomes the platform default it was already being read
-- as, and no municipality has a value until #76 writes one.

ALTER TABLE "system_settings" DROP CONSTRAINT "system_settings_key_unique";--> statement-breakpoint
ALTER TABLE "system_settings" ADD COLUMN "municipality_id" uuid;--> statement-breakpoint
ALTER TABLE "system_settings" ADD CONSTRAINT "system_settings_municipality_id_municipalities_id_fk" FOREIGN KEY ("municipality_id") REFERENCES "public"."municipalities"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "system_settings" ADD CONSTRAINT "system_settings_municipality_id_key_unique" UNIQUE NULLS NOT DISTINCT("municipality_id","key");