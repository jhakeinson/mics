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
 * **Five values, and neither #140 nor #141 added a sixth for the same reason.**
 * The first three are one per reachable combination of the two booleans. The
 * last two are #140's give-up states, which share their booleans with the state
 * they were reached from and are told apart by `verification_given_up_at`:
 * giving up is a fact about the *schedule* rather than about the hostname, so it
 * must not move the columns that decide whether a municipality is served.
 *
 * #141's removal adds none either. A removed domain is returned to the status
 * its own booleans describe — `VERIFIED` when its DNS proof stood,
 * `PENDING_VERIFICATION` when it never did — and the fact that it was *retired*
 * rather than merely dark is carried by `removed_at` below.
 *
 * The argument is one argument, made three times now. What
 * `tests/unit/domain-status-agreement.test.ts` holds is that a status and the
 * two booleans never disagree, and what lets `domainStatusFor` be the backfill's
 * rule is that the mapping is a function. A new value sharing an existing pair
 * would make a row's booleans name two states; a new value needing a *new* pair
 * would have to move `is_verified` or `is_active`, which is the one thing this
 * phase does not do outside the operations that mean it. So a distinction that
 * is not about whether the hostname is proven and serving gets a column of its
 * own — `verification_given_up_at` for #140, `removed_at` for #141 — and the
 * enum stays a description of the pair. #139 made the same call for a
 * host-refused domain.
 */
export const domainStatus = pgEnum("domain_status", [
  /** A custom domain registered and not yet proven: a claim, serving nothing. */
  "PENDING_VERIFICATION",
  /** DNS proved the municipality controls the zone; not yet serving. */
  "VERIFIED",
  /** Proven and serving — the one status a hostname resolves a tenant in. */
  "ACTIVE",
  /**
   * The re-check schedule stopped trying to prove this domain's DNS (#140,
   * criterion 6).
   *
   * A claim, exactly as `PENDING_VERIFICATION` is — the same two booleans, and
   * the resolver refuses it on `is_verified` for the same reason. What it adds
   * is the one thing an administrator cannot read off those booleans: nobody is
   * checking any more, so waiting will not change it. That is precisely
   * criterion 6's "distinguishable from pending", and it is why this value
   * exists rather than the give-up being a timestamp nobody's screen reads.
   *
   * `verification_failure_reason` is retained across the transition, so the
   * last thing that went wrong is still the thing they have to fix.
   */
  "VERIFICATION_ABANDONED",
  /**
   * The re-check schedule stopped trying to get the host to serve this domain
   * (#140, and the ticket's first decision).
   *
   * Proven and dark, exactly as `VERIFIED` is. The DNS proof stands and is not
   * revoked — nothing in this phase un-verifies a domain — so the booleans are
   * a verified domain's and `activation_failure_reason` is what says why the
   * host is not serving it.
   *
   * A second give-up value rather than one shared with the DNS half, because
   * the two ask the administrator for different things: one is "your TXT record
   * is still not there" and the other is "your record is fine and the host will
   * not have this hostname". Telling somebody their verification was abandoned
   * when it succeeded is how they spend a day re-reading a record that was
   * never the problem (#139 makes the same argument for its own action name).
   */
  "ACTIVATION_ABANDONED",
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
     * How many provider registrations have been attempted, which is what bounds
     * #140's activation retries. `CUSTOM_DOMAIN` rows only; zero until the
     * first attempt.
     *
     * The counter `verification_attempts` is for the DNS half, added by #140 to
     * complete the symmetry `activation_attempted_at` above already half
     * states. It is needed rather than convenient: the scheduled sweep retries
     * a verified-but-dark domain's provider call *alone* (the ticket's first
     * decision), so `verification_attempts` never moves on that path and a
     * domain the host refuses forever would be retried forever with nothing
     * counting it.
     *
     * Incremented by `recordActivationAttempt` in SQL rather than read and
     * written back, for the reason `verification_attempts` is: two attempts
     * racing must not both write "1", and how many statements have run is a
     * thing the database is better placed to know. Every attempt counts —
     * on-demand and scheduled alike — exactly as #138's counter counts an
     * administrator's own presses.
     */
    activationAttempts: integer("activation_attempts").notNull().default(0),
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
    // #140's sweep, which runs on a schedule against every tenant's rows at
    // once and is the one query here with no `municipality_id` to narrow it.
    // Partial on exactly its own predicate, so the scan is over the domains
    // still in §87's lifecycle rather than over the table: a deployment's
    // platform subdomains are one row per municipality and are excluded by
    // `domain_type`, a serving domain has nothing left to do, and a given-up
    // one is not retried (criterion 7).
    //
    // **`removed_at IS NULL` is the term #140 could not have written**, and it
    // was added when #140 and #141 were merged. The two were built in parallel
    // against #139, so `removed_at` did not exist in #140's tree and a removed
    // domain's booleans are indistinguishable from a domain the host refused:
    // both are verified and not active. Without this term the sweep would pick
    // up every retired hostname on a schedule, re-prove its DNS and ask Vercel
    // to serve it again — which is the resurrection #141's own docblock says
    // removal exists to prevent ("Removal is the one way out of this
    // lifecycle"). #141 guarded the writes it could see; this guards the read
    // that finds them, and `tests/integration/domain-recheck.test.ts` holds it.
    index("municipality_domains_recheck_idx")
      .on(table.verificationCheckedAt)
      .where(
        sql`${table.domainType} = 'CUSTOM_DOMAIN' AND NOT ${table.isActive} AND ${table.verificationGivenUpAt} IS NULL AND ${table.removedAt} IS NULL`,
      ),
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
 *
 * **Five statuses over three pairs, from #140 on, and that is the point rather
 * than a leak in the model.** A give-up changes nothing about where the
 * municipality is served: `VERIFICATION_ABANDONED` is a claim and
 * `ACTIVATION_ABANDONED` is proven-and-dark, which is what the two states they
 * were reached from already were. Giving up is a fact about *the schedule*, not
 * about the hostname, so the columns the resolver reads must not move for it —
 * a give-up that darkened a row would be this job deciding a tenant stops being
 * served. The map stays a total function from status to booleans, which is what
 * every write in the phase spreads; what stops being injective is the inverse,
 * and `domainStatusFor` below takes the give-up column so that it still is.
 */
export const DOMAIN_STATUS_BOOLEANS: Readonly<
  Record<DomainStatus, { readonly isVerified: boolean; readonly isActive: boolean }>
> = {
  PENDING_VERIFICATION: { isVerified: false, isActive: false },
  VERIFIED: { isVerified: true, isActive: false },
  ACTIVE: { isVerified: true, isActive: true },
  // Deliberately identical to the two above them. See the note on the constant.
  VERIFICATION_ABANDONED: { isVerified: false, isActive: false },
  ACTIVATION_ABANDONED: { isVerified: true, isActive: false },
};

/**
 * The status a row's lifecycle columns describe, which is the backfill's rule
 * and the direction a reader of an existing row needs.
 *
 * `(false, true)` — not verified but flagged serving — is unreachable by any
 * write in this phase and is read as `PENDING_VERIFICATION`: an unproven
 * hostname is a claim whatever else the row says, and tenant resolution
 * refuses it on `is_verified` regardless.
 *
 * **`verificationGivenUpAt` is the third input, from #140 on**, and it is what
 * keeps this function the inverse of `DOMAIN_STATUS_BOOLEANS` now that five
 * statuses share three pairs of booleans. It is optional, and absent reads as
 * "the schedule has not given up" — which is the safe direction and the honest
 * one for the only caller that can omit it, 0023's backfill, whose rows
 * predate the column having ever been written.
 *
 * A given-up row that is nevertheless *serving* is unreachable — the sweep
 * clears the marker the moment a domain activates, and it never selects an
 * active row to give up on — and is read as `ACTIVE`, for the same reason
 * `(false, true)` is read as a claim: the two columns the resolver reads are
 * the ones that decide, and a status that disagreed with them would be the
 * screen lying about where the municipality is served.
 */
export function domainStatusFor(row: {
  readonly isVerified: boolean;
  readonly isActive: boolean;
  readonly verificationGivenUpAt?: Date | null;
}): DomainStatus {
  const givenUp = (row.verificationGivenUpAt ?? null) !== null;

  if (!row.isVerified) {
    return givenUp ? "VERIFICATION_ABANDONED" : "PENDING_VERIFICATION";
  }

  if (row.isActive) {
    return "ACTIVE";
  }

  return givenUp ? "ACTIVATION_ABANDONED" : "VERIFIED";
}
