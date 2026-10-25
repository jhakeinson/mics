-- PRD §87, tickets #12 and #137: the domain onboarding lifecycle's own column,
-- and the retry bookkeeping the scheduled re-check needs.
--
-- `status` is added beside `is_verified` and `is_active` and does NOT join
-- them: `findTenantByHostname` still filters on exactly those two booleans, and
-- Phase 11 deliberately leaves that predicate alone (#12's further notes). This
-- column says the same thing in the vocabulary a screen and an operator use.
CREATE TYPE "public"."domain_status" AS ENUM('PENDING_VERIFICATION', 'VERIFIED', 'ACTIVE');--> statement-breakpoint

-- Nullable first, because the column carries no default: an existing row's
-- status is derived from what the row already says, not chosen by the schema.
ALTER TABLE "municipality_domains" ADD COLUMN "status" "domain_status";--> statement-breakpoint

-- The backfill, and it reads the booleans rather than writing them. Nothing
-- here touches `is_verified`, `is_active` or `verified_at` (#137's third
-- acceptance criterion): every seeded platform subdomain is already verified
-- and active with a NULL `verified_at` — verified by construction, because the
-- platform answers for its own root domain (§8.2, §11) — and a backfill that
-- read that NULL as "never verified" would clear the flag and stop every
-- existing tenant resolving. So the timestamp takes no part in the CASE.
UPDATE "municipality_domains" SET "status" = CASE
  WHEN "is_verified" AND "is_active" THEN 'ACTIVE'
  WHEN "is_verified" THEN 'VERIFIED'
  ELSE 'PENDING_VERIFICATION'
END::"public"."domain_status";--> statement-breakpoint

-- Only now, with every row carrying one. Still no default: an insert has to
-- name the state it is writing (`DOMAIN_STATUS_BOOLEANS` is the agreement).
ALTER TABLE "municipality_domains" ALTER COLUMN "status" SET NOT NULL;--> statement-breakpoint

-- Every column below applies to `CUSTOM_DOMAIN` rows only. A
-- `PLATFORM_SUBDOMAIN` has nothing to prove — the platform owns the zone — so
-- it holds no token and is never re-checked, and these stay at their defaults
-- for its whole life.
--
-- The token a custom domain's owner publishes in DNS (§8.3, #12).
ALTER TABLE "municipality_domains" ADD COLUMN "verification_token" text;--> statement-breakpoint
-- When the DNS check last ran, for the operator diagnosing a stuck onboarding.
ALTER TABLE "municipality_domains" ADD COLUMN "verification_checked_at" timestamp with time zone;--> statement-breakpoint
-- Why the last check did not prove the domain — the reason story 3 shows.
ALTER TABLE "municipality_domains" ADD COLUMN "verification_failure_reason" text;--> statement-breakpoint
-- How many checks have run, which is what bounds the backoff (story 5).
ALTER TABLE "municipality_domains" ADD COLUMN "verification_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- When the schedule stopped trying, so a dead onboarding surfaces rather than
-- retrying forever (story 5).
ALTER TABLE "municipality_domains" ADD COLUMN "verification_given_up_at" timestamp with time zone;
