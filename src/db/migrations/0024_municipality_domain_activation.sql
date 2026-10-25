-- PRD §8.3, §12, §87; ticket #139: what the hosting provider said about
-- serving a verified domain, and when it was asked.
--
-- Four nullable columns and nothing else. `is_verified` and `is_active` are
-- untouched here and stay the only two columns tenant resolution reads (#12's
-- further notes): activation moves `is_active`, but it moves it from the
-- application in the same transaction as its audit entry, not from a backfill.
--
-- No backfill at all, deliberately. Every existing row is either a platform
-- subdomain — already ACTIVE by construction, and one this path never reads —
-- or a custom domain that has not reached a provider, and NULL is the honest
-- answer for both: "nothing has been attempted". A default would have made it
-- "attempted and fine", which is the one reading that could put a hostname in
-- front of a tenant's data without anybody having asked the host.
--
-- `activation_failure_reason` is a code from DOMAIN_ACTIVATION_FAILURE_VALUES
-- rather than a pgEnum, for the reason `verification_failure_reason` is: #140
-- may add a reason, and the audit vocabulary is where a reason is refused
-- without a label for a reader — not an ALTER TYPE.

ALTER TABLE "municipality_domains" ADD COLUMN "activation_attempted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "municipality_domains" ADD COLUMN "activation_failure_reason" text;--> statement-breakpoint
ALTER TABLE "municipality_domains" ADD COLUMN "activation_failure_detail" text;--> statement-breakpoint
ALTER TABLE "municipality_domains" ADD COLUMN "activation_required_records" jsonb;
