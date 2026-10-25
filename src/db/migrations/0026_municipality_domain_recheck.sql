-- PRD §87, tickets #12 and #140: the scheduled re-check's give-up states, its
-- activation counter, and the one index its cross-tenant sweep reads.
--
-- `is_verified` and `is_active` are untouched here, as they were in 0023 and
-- 0024, and stay the only two columns tenant resolution reads (#12's further
-- notes). Both statuses added below share their booleans with the state they
-- are reached from, deliberately: giving up is a fact about the *schedule* and
-- not about the hostname, so it must not move the columns that decide whether a
-- municipality is served. `DOMAIN_STATUS_BOOLEANS` is that agreement and
-- `tests/unit/domain-status-agreement.test.ts` holds it.
--
-- No backfill, and none would be honest: `verification_given_up_at` has never
-- been written, so no existing row is in either new state, and every one of
-- them already carries a status 0023's backfill derived from its booleans.
--
-- Neither new enum value is used anywhere below it. PostgreSQL permits
-- `ADD VALUE` inside a transaction block from 12 on but not *using* the value
-- in the same transaction, so the rows that will carry these statuses are
-- written by the application on a later connection and by nothing in this file.
--
-- `activation_attempts` is the half of `verification_attempts` #139 left
-- unbuilt, because nothing retried a provider call on its own yet. The
-- scheduled sweep retries a verified-but-dark domain's registration *alone*
-- (the ticket's first decision), so `verification_attempts` never moves on that
-- path and without this column a domain the host refuses forever would be
-- retried forever with nothing counting it. Defaulted to 0 rather than left
-- nullable, unlike every column 0024 added: a count has an honest zero and "no
-- attempt has been made" is it, which is true of every existing row.
--
-- The index is the sweep's own, and the sweep is the one query on this table
-- with no `municipality_id` to narrow it — it runs against every tenant's rows
-- at once, on a schedule. Partial on exactly the sweep's predicate, so the scan
-- is over the domains still in §87's lifecycle rather than over the table: a
-- platform subdomain is excluded by `domain_type` (criterion 8), a serving
-- domain has nothing left to do, and a given-up one is not retried
-- (criterion 7).
--
-- **The index carries `removed_at IS NULL`, which #140 could not have written.**
-- #140 and #141 were built in parallel against #139, so `removed_at` did not
-- exist in this ticket's tree. #141 added it, and a removed domain's booleans
-- are a host-refused domain's booleans — verified and not serving — so without
-- that term this index, and the sweep that reads it, would pick up every
-- retired hostname on a schedule and ask the provider to serve it again. The
-- term was added when the two branches were merged; the schema's own index
-- declaration carries the same predicate, and they must stay in step.

ALTER TYPE "public"."domain_status" ADD VALUE 'VERIFICATION_ABANDONED';--> statement-breakpoint
ALTER TYPE "public"."domain_status" ADD VALUE 'ACTIVATION_ABANDONED';--> statement-breakpoint
ALTER TABLE "municipality_domains" ADD COLUMN "activation_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "municipality_domains_recheck_idx" ON "municipality_domains" USING btree ("verification_checked_at") WHERE "municipality_domains"."domain_type" = 'CUSTOM_DOMAIN' AND NOT "municipality_domains"."is_active" AND "municipality_domains"."verification_given_up_at" IS NULL AND "municipality_domains"."removed_at" IS NULL;