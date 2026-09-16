import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import { uuidV7 } from "@/lib/utils/uuid";

import { municipalities } from "./municipalities";

/** PRD §12's domain types, and the two tenant-bearing cases of `resolveHostname`. */
export const domainType = pgEnum("domain_type", ["PLATFORM_SUBDOMAIN", "CUSTOM_DOMAIN"]);

/**
 * Where a hostname is in §87's onboarding lifecycle — registered, proven,
 * serving (#12, #137).
 *
 * **It is not what tenant resolution reads.** `findTenantByHostname` filters on
 * `is_verified AND is_active` and Phase 11 deliberately leaves it that way: the
 * two booleans have been the only gate since Phase 2, and a third column in
 * that predicate would be a third thing that has to be right for a claimed
 * hostname not to become an access path. This column *describes* the same
 * fact in the vocabulary a screen and an operator use, and is written in the
 * same transaction as the booleans it describes — `DOMAIN_STATUS_BOOLEANS`
 * below is the agreement, and `tests/unit/domain-status-agreement.test.ts`
 * holds every write in this phase to it.
 *
 * Three values, one per reachable combination of the two booleans. A fourth
 * for #141's removal is that ticket's call — either it returns a row to
 * `VERIFIED` (proven, no longer serving), which needs no migration, or it adds
 * a value with its own `ALTER TYPE ... ADD VALUE`.
 */
export const domainStatus = pgEnum("domain_status", [
  /** A custom domain registered and not yet proven: a claim, serving nothing. */
  "PENDING_VERIFICATION",
  /** DNS proved the municipality controls the zone; not yet serving. */
  "VERIFIED",
  /** Proven and serving — the one status a hostname resolves a tenant in. */
  "ACTIVE",
]);

/**
 * The hostname-to-tenant map every request is resolved through (PRD §12, §13).
 *
 * `hostname` is unique across the whole table, not per municipality (§60): the
 * hostname is the only thing tenant resolution has to go on, so two
 * municipalities claiming one hostname would make the tenant ambiguous.
 * Hostnames are stored normalized — lowercased and portless, as
 * `normalizeHostname` returns them — because the lookup compares on equality.
 */
export const municipalityDomains = pgTable(
  "municipality_domains",
  {
    id: uuid("id").primaryKey().$defaultFn(uuidV7),
    municipalityId: uuid("municipality_id")
      .notNull()
      // A domain has no meaning without its tenant, so it goes with it. Audit
      // rows do not (see `audit_logs`).
      .references(() => municipalities.id, { onDelete: "cascade" }),
    hostname: text("hostname").notNull().unique(),
    domainType: domainType("domain_type").notNull(),
    isPrimary: boolean("is_primary").notNull().default(false),
    /** A custom domain is unverified until its DNS is proven (§8.3). */
    isVerified: boolean("is_verified").notNull().default(false),
    isActive: boolean("is_active").notNull().default(true),
    /**
     * The lifecycle position the two booleans above describe (§87, #137).
     *
     * No column default, deliberately: every insert names it, so a row cannot
     * be written whose status was chosen by the schema rather than by the
     * operation that knows which state it is in. The migration that added it
     * backfilled the existing rows from their booleans and only then made it
     * `NOT NULL`.
     */
    status: domainStatus("status").notNull(),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    /**
     * The token a `CUSTOM_DOMAIN`'s owner publishes in DNS to prove the zone is
     * theirs (§8.3, #12), minted once per domain at registration.
     *
     * **`CUSTOM_DOMAIN` rows only**, as is every column below it. A
     * `PLATFORM_SUBDOMAIN` is null here and stays null: the platform answers
     * for its own root domain, so there is nothing for its municipality to
     * prove and no token to leak (#137's second decision).
     */
    verificationToken: text("verification_token"),
    /**
     * When the DNS check last ran, for the operator diagnosing a stuck
     * onboarding (story 16). `CUSTOM_DOMAIN` rows only.
     */
    verificationCheckedAt: timestamp("verification_checked_at", { withTimezone: true }),
    /**
     * Why the last check did not prove the domain — a missing record, a wrong
     * value, a lookup that failed (story 3). `CUSTOM_DOMAIN` rows only.
     */
    verificationFailureReason: text("verification_failure_reason"),
    /**
     * How many checks have run, which is what bounds the backoff (story 5).
     * `CUSTOM_DOMAIN` rows only; zero until the first check.
     */
    verificationAttempts: integer("verification_attempts").notNull().default(0),
    /**
     * When the re-check schedule stopped trying, so a dead onboarding surfaces
     * rather than retrying forever (story 5). `CUSTOM_DOMAIN` rows only; null
     * while the domain is still being re-checked.
     */
    verificationGivenUpAt: timestamp("verification_given_up_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    // §83: the tenant's own domains are listed and revoked together.
    index("municipality_domains_municipality_id_idx").on(table.municipalityId),
    // One primary hostname per tenant, for the same reason `hostname` is
    // unique: two would make "the tenant's canonical URL" ambiguous. Partial,
    // because the non-primary domains are unconstrained.
    uniqueIndex("municipality_domains_one_primary_idx")
      .on(table.municipalityId)
      .where(sql`${table.isPrimary}`),
  ],
);

export type MunicipalityDomain = typeof municipalityDomains.$inferSelect;
export type NewMunicipalityDomain = typeof municipalityDomains.$inferInsert;
export type DomainType = (typeof domainType.enumValues)[number];
export type DomainStatus = (typeof domainStatus.enumValues)[number];

/**
 * What each status says about `is_verified` and `is_active` — the agreement
 * #137's third decision asks for, written once so a write and its test cannot
 * hold two opinions of it.
 *
 * Here rather than in the domains module because it is a statement about the
 * columns, and the migration's backfill, the writes and the test that checks
 * them are three readers of it that do not otherwise share a file.
 */
export const DOMAIN_STATUS_BOOLEANS: Readonly<
  Record<DomainStatus, { readonly isVerified: boolean; readonly isActive: boolean }>
> = {
  PENDING_VERIFICATION: { isVerified: false, isActive: false },
  VERIFIED: { isVerified: true, isActive: false },
  ACTIVE: { isVerified: true, isActive: true },
};

/**
 * The status a row's two booleans describe, which is the backfill's rule and
 * the direction a reader of an existing row needs.
 *
 * `(false, true)` — not verified but flagged serving — is unreachable by any
 * write in this phase and is read as `PENDING_VERIFICATION`: an unproven
 * hostname is a claim whatever else the row says, and tenant resolution
 * refuses it on `is_verified` regardless.
 */
export function domainStatusFor(booleans: {
  readonly isVerified: boolean;
  readonly isActive: boolean;
}): DomainStatus {
  if (!booleans.isVerified) {
    return "PENDING_VERIFICATION";
  }

  return booleans.isActive ? "ACTIVE" : "VERIFIED";
}
