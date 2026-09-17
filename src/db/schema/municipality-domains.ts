import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import type { DnsRecord } from "@/modules/domains/dns-instructions";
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
 * Three values, one per reachable combination of the two booleans, and #141
 * answered the question this docblock left open: **removal adds no fourth
 * value.** A removed domain is returned to the status its own booleans describe
 * — `VERIFIED` when its DNS proof stood, `PENDING_VERIFICATION` when it never
 * did — and the fact that it was *retired* rather than merely dark is carried
 * by `removed_at` below.
 *
 * The reason is the invariant `tests/unit/domain-status-agreement.test.ts`
 * holds: each status names a different pair of the two booleans, which is what
 * lets `domainStatusFor` be the backfill's rule. A removed domain is not
 * serving and its proof did not change, so its pair is a verified domain's
 * pair, and a fourth status sharing it would have made an existing row's
 * booleans name two states. It is the same argument #139 made for not giving a
 * host-refused domain a status of its own, read one ticket further on.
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
    /**
     * When the hosting provider was last asked to register this hostname
     * (#139). `CUSTOM_DOMAIN` rows only; null until a verified domain first
     * reaches the provider.
     *
     * The activation half of what `verification_checked_at` is for the DNS
     * half, and read the same way: it is what bounds how often an administrator
     * holding "check again" down can drive a third party's API, and it is the
     * column #140's scheduled retry spaces its own attempts out from. Written
     * on every attempt, whatever the outcome — an outage that recorded nothing
     * would be an attempt the next request cannot see.
     */
    activationAttemptedAt: timestamp("activation_attempted_at", { withTimezone: true }),
    /**
     * Why the last activation attempt did not leave the domain serving (#139),
     * as one of `DOMAIN_ACTIVATION_FAILURE_VALUES`' codes; null once it is
     * serving, and null before the first attempt. `CUSTOM_DOMAIN` rows only.
     *
     * **Three outcomes, not two**, which is why this is a code rather than a
     * boolean: an API outage is retryable and carries no opinion of the
     * provider's, a rejection is the provider having answered and said no, and
     * both are distinct from #138's "your DNS is wrong" — which lives in
     * `verification_failure_reason` and is never written here. A row can carry
     * one of each, and they mean different things to the administrator reading
     * them.
     */
    activationFailureReason: text("activation_failure_reason"),
    /**
     * The provider's own words for a rejection, for the administrator who has
     * to act on it (#139, criterion 7). `CUSTOM_DOMAIN` rows only.
     *
     * **Rejections only.** An outage's detail — a socket error, a 502 — is
     * ours and goes to the log rather than into a column somebody is shown
     * (CODING_STANDARDS 7.1). A rejection's reason is a fact about the
     * municipality's *own* hostname that we cannot restate better than the host
     * did, and withholding it would leave them with a code and no instruction.
     */
    activationFailureDetail: text("activation_failure_detail"),
    /**
     * Any further DNS record the provider demands before it will serve this
     * hostname — Vercel's `_vercel` TXT challenge when another account already
     * holds the domain, or the `A`/`CNAME` it recommends when the hostname does
     * not resolve to it (#139, criterion 7). `CUSTOM_DOMAIN` rows only.
     *
     * `jsonb` holding a `DnsRecord[]`, the same shape `GET /api/domains`
     * already hands the municipality's IT team for the verification record, so
     * a screen renders the further record with the component it already has.
     * The **type-only** import that names it is the one reach from this layer
     * into a module in the whole schema, and it erases: `dns-instructions.ts`
     * is a pure leaf that imports nothing, so there is no runtime dependency
     * and no cycle — only a statement of what this column holds, made once
     * rather than restated here and contradicted later.
     * A column rather than a re-derivation because it is the *provider's*
     * demand and nothing of ours can reconstruct it: the challenge value is
     * minted by Vercel, per domain, and is gone from our side the moment the
     * response is discarded.
     */
    activationRequiredRecords: jsonb("activation_required_records").$type<DnsRecord[]>(),
    /**
     * When the municipality retired this address (#141, criteria 8 and 10).
     * `CUSTOM_DOMAIN` rows only; null for every domain still in the lifecycle.
     *
     * **Removal deactivates rather than deletes**, because a change of address
     * is a thing an auditor reads afterwards: the row stays, its audit history
     * stays, and what stops the hostname resolving is `is_active` going false —
     * the same column that already decides it, so a removed hostname is the
     * same neutral 404 an unknown one is (criterion 8).
     *
     * This column exists because that leaves two different rows looking
     * identical. `(is_verified, is_active) = (true, false)` is both "proven,
     * and the host would not serve it" (#139) and "proven, and the municipality
     * took it down" — the first is retried, by the next press and by #140's
     * sweep, and the second must never be. So the writes that could bring a
     * hostname back carry `removed_at IS NULL` in their predicates
     * (`recordVerificationCheck`, `recordActivationAttempt`), and a removal is
     * final for the row rather than a state it is nudged out of.
     *
     * It is also what `is_primary` cannot be read from. Removal clears the
     * primary flag — see `municipality_domains_one_primary_idx` — so a
     * decommissioned hostname can never be the address `tenantOrigin` composes
     * a municipality's outward links from.
     */
    removedAt: timestamp("removed_at", { withTimezone: true }),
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
    //
    // **The backstop for a race, not the mechanism** (#141). A promotion
    // demotes the incumbent and promotes the nominee in one transaction,
    // ordered so this index is never transiently violated; what the index does
    // is decide which of two concurrent promotions survives, by making the
    // loser a unique violation the caller reports as a conflict rather than a
    // 500. Zero primaries is legal and is what removing the primary leaves —
    // partial indexes do not constrain the absent row, and nothing promotes a
    // replacement on a municipality's behalf.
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
