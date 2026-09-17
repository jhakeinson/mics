import { and, asc, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import {
  type DomainStatus,
  type DomainType,
  municipalityDomains,
} from "@/db/schema";
import { isUniqueViolation } from "@/db/unique-violation";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";

import type { DnsRecord } from "./dns-instructions";
import { DOMAIN_RECORD_COLUMNS, domainConflict, type DomainRecord } from "./repository";

/**
 * `municipality_domains`, from the tenant's side (PRD §12, §87; ticket #137).
 *
 * The counterpart `./repository.ts`'s docblock promised. Every function here
 * takes a `TenantRequestContext` and applies `municipality_id = context
 * .municipalityId` itself (§61, CODING_STANDARDS 1.2) — the tenant comes from
 * the hostname the request arrived on and from nowhere else, so a municipality
 * id in a body, a query string or an `x-mics-*` header takes no part in any
 * read or write below (§14, §80, CODING_STANDARDS 1.1).
 *
 * It does not share the platform functions and must not: those take a
 * `PlatformContext`, which is a §21.4 operation's proof that `platformRoute`
 * ran (ADR-0002, #29), and widening one of them so a tenant route could call it
 * would delete that proof for the platform caller too.
 */

/**
 * A domain as its own municipality sees it: the platform's projection plus the
 * verification bookkeeping (§12, story 3).
 *
 * The token is on it because the tenant is the one party that has to know it —
 * it is what their DNS record carries — and off `DomainRecord` because the
 * platform register has no use for a tenant's secret (CODING_STANDARDS 7.2). Every field below
 * `status` is null or zero on a `PLATFORM_SUBDOMAIN`, which has nothing to
 * prove.
 */
export type TenantDomainRecord = DomainRecord & {
  verificationToken: string | null;
  verificationCheckedAt: Date | null;
  verificationFailureReason: string | null;
  verificationAttempts: number;
  verificationGivenUpAt: Date | null;
  activationAttemptedAt: Date | null;
  /** How many provider registrations have been attempted (#140). */
  activationAttempts: number;
  activationFailureReason: string | null;
  activationFailureDetail: string | null;
  /**
   * The further DNS records the host demands, as the column stores them
   * (#139, criterion 7). Null covers both "nothing was demanded" and "nothing
   * has been attempted", which a reader does not need to tell apart —
   * `activationFailureReason` already says which.
   */
  activationRequiredRecords: DnsRecord[] | null;
};

const TENANT_RECORD_COLUMNS = {
  ...DOMAIN_RECORD_COLUMNS,
  verificationToken: municipalityDomains.verificationToken,
  verificationCheckedAt: municipalityDomains.verificationCheckedAt,
  verificationFailureReason: municipalityDomains.verificationFailureReason,
  verificationAttempts: municipalityDomains.verificationAttempts,
  verificationGivenUpAt: municipalityDomains.verificationGivenUpAt,
  activationAttemptedAt: municipalityDomains.activationAttemptedAt,
  activationAttempts: municipalityDomains.activationAttempts,
  activationFailureReason: municipalityDomains.activationFailureReason,
  activationFailureDetail: municipalityDomains.activationFailureDetail,
  activationRequiredRecords: municipalityDomains.activationRequiredRecords,
};

/**
 * The tenant's own domains, primary first then alphabetical — the same order
 * the platform register uses, so one municipality's rows read identically in
 * both places.
 *
 * Unpaginated, for the reason `listPlatformDomains` is: a municipality has a
 * handful of hostnames, bounded by how many addresses an institution publishes,
 * and the screen renders them together (§82).
 */
export async function listTenantDomains(
  context: TenantRequestContext,
  db: SchemaDatabase,
): Promise<TenantDomainRecord[]> {
  return db
    .select(TENANT_RECORD_COLUMNS)
    .from(municipalityDomains)
    .where(eq(municipalityDomains.municipalityId, context.municipalityId))
    .orderBy(desc(municipalityDomains.isPrimary), asc(municipalityDomains.hostname));
}

/**
 * Whether this municipality already has the one hostname §12 calls its primary.
 *
 * **The answer is advisory, and `municipality_domains_one_primary_idx` is the
 * guard.** Read committed is what this runs under, so two concurrent
 * registrations can both read "no primary yet" and both decide they are the
 * first — reading inside the transaction does not serialize them, and a
 * docblock claiming it does would be describing a lock that is not taken. What
 * actually holds is the partial unique index: the second insert trips it and
 * becomes `domainConflict`, which is why that helper names the primary index as
 * well as `hostname`.
 *
 * It is still read inside the transaction, so the value the insert is built
 * from and the row it writes are one atomic unit and a rollback takes both.
 */
export async function hasTenantPrimaryDomain(
  context: TenantRequestContext,
  db: SchemaDatabase,
): Promise<boolean> {
  const [row] = await db
    .select({ id: municipalityDomains.id })
    .from(municipalityDomains)
    .where(
      and(
        eq(municipalityDomains.municipalityId, context.municipalityId),
        eq(municipalityDomains.isPrimary, true),
      ),
    )
    .limit(1);

  return row !== undefined;
}

/**
 * Records one municipality's claim to one hostname.
 *
 * `municipalityId` is taken from the context and is not a parameter: the row
 * this writes is what a later request's hostname will resolve *through*, so
 * letting a caller name the tenant would be letting a caller choose whose
 * traffic a hostname carries (CODING_STANDARDS 1.1, 1.2).
 *
 * `hostname` must already be normalized — `resolveHostnameClaim` is what
 * normalizes it — and this is the write `UNIQUE(hostname)` (§12) guards.
 *
 * **The conflict names nobody, and nothing here looks.** A hostname already
 * registered gets `CONFLICT` and its plain-language message whether the holder
 * is another municipality or this one, so the refusal cannot be used to ask
 * which municipality owns a hostname (CODING_STANDARDS 7.2, §15, §79, story 12). That is also
 * why "already registered" is absent from the pure claim verdict: answering it
 * needs the table, and the table answers it by refusing rather than by
 * reporting.
 */
export async function insertTenantDomain(
  context: TenantRequestContext,
  db: SchemaDatabase,
  domain: {
    hostname: string;
    domainType: DomainType;
    isPrimary: boolean;
    isVerified: boolean;
    isActive: boolean;
    status: DomainStatus;
    verifiedAt: Date | null;
    verificationToken: string | null;
  },
): Promise<TenantDomainRecord> {
  try {
    const [row] = await db
      .insert(municipalityDomains)
      .values({ ...domain, municipalityId: context.municipalityId })
      .returning(TENANT_RECORD_COLUMNS);

    // A returning insert of one row returns one row; the assertion narrows the
    // array type rather than assuming anything about the database.
    return row!;
  } catch (cause) {
    if (isUniqueViolation(cause)) {
      // `domainConflict` is shared with the platform insert, so the two
      // refusals are the same refusal — see its docblock for why that is the
      // one thing these two repositories may share.
      throw domainConflict(cause, {
        municipalityId: context.municipalityId,
        hostname: domain.hostname,
      });
    }

    throw cause;
  }
}

/**
 * One of this municipality's custom domains, by id — the read every #138
 * transition starts from.
 *
 * **`domain_type = 'CUSTOM_DOMAIN'` is in the predicate, not checked
 * afterwards**, and it is the same hazard #12's comment names. A platform
 * subdomain is `is_verified: true` with a **null `verified_at`**, verified by
 * construction because the platform owns the zone; it never entered §87's
 * lifecycle and has no token to prove. A lifecycle read that could return one
 * is a lifecycle write that could touch one, and the failure mode of touching
 * them is a neutral 404 for every tenant at once. So the filter is here, where
 * a caller cannot forget it, and the id of a platform subdomain is as absent
 * from this municipality as an id belonging to nobody (§15,
 * CODING_STANDARDS 7.2).
 */
export async function findTenantCustomDomain(
  context: TenantRequestContext,
  db: SchemaDatabase,
  id: string,
): Promise<TenantDomainRecord | null> {
  const [row] = await db
    .select(TENANT_RECORD_COLUMNS)
    .from(municipalityDomains)
    .where(
      and(
        eq(municipalityDomains.id, id),
        eq(municipalityDomains.municipalityId, context.municipalityId),
        eq(municipalityDomains.domainType, "CUSTOM_DOMAIN"),
      ),
    )
    .limit(1);

  return row ?? null;
}

/**
 * What one verification check leaves behind (§12, §87; #138).
 *
 * The three booleans-and-status fields arrive together from
 * `DOMAIN_STATUS_BOOLEANS`, so the column a screen reads and the columns the
 * resolver reads cannot be written out of agreement (#137's third decision).
 * `verifiedAt` is absent on a failure rather than null: a check that did not
 * pass has nothing to say about when one did, and passing null would make a
 * failing re-check able to erase a verification.
 */
export type VerificationCheck = {
  status: DomainStatus;
  isVerified: boolean;
  isActive: boolean;
  verifiedAt?: Date;
  verificationCheckedAt: Date;
  /** The failure's reason code, or null when the check passed. */
  verificationFailureReason: string | null;
  /**
   * Set only when this check is the forced one that returns a **given-up**
   * domain to the schedule (#140, criterion 7).
   *
   * Not a column: it selects what the statement below does to two of them. The
   * give-up marker is cleared and `verification_attempts` is *set to one* rather
   * than incremented, because the count is what bounds the loop and a domain
   * re-entering it on eleven would be given up on again by the very next sweep
   * — which would make the administrator's forced check a refusal wearing a
   * success. One, not zero, because this check is itself an attempt and has
   * just run.
   */
  resumesFromGiveUp?: boolean;
};

/**
 * Records the outcome of one check against one custom domain.
 *
 * The same three-part predicate `findTenantCustomDomain` reads under, restated
 * on the update rather than trusted from the read: the row was read in an
 * earlier statement, and an `UPDATE ... WHERE id = ?` alone would be a
 * lifecycle write with nothing stopping it landing on a platform subdomain if
 * the read above ever widened.
 *
 * `verification_attempts` is incremented in SQL rather than read and written
 * back, so two checks racing cannot both write "1" — and because "how many
 * checks have run" is a count of statements, which is a thing the database is
 * better placed to know than this process is. **#140 reads it**: its backoff is
 * bounded by this column and by `verification_checked_at`, which is the same
 * column #138's minimum interval reads (see `MINIMUM_VERIFICATION_INTERVAL_MS`)
 * — one mechanism, as #138's decision requires.
 *
 * **A check that did not pass may only land on a row that is not yet
 * verified**, which the predicate enforces rather than the caller. Without it
 * two checks racing can un-verify a proven domain: an administrator
 * double-clicks, both requests read the row as pending and both clear the
 * minimum interval because neither has written `verification_checked_at` yet,
 * one finds the record and commits `VERIFIED`, and the other — whose resolver
 * merely timed out — commits `PENDING_VERIFICATION` over the top of it. The
 * losing check then matches no row and is reported as such, which is truthful:
 * the domain is verified, and this check is not the news. From #139 on the
 * same overwrite would take a *serving* hostname dark, so the guard belongs in
 * the statement and not in a comment asking callers not to do it.
 */
export async function recordVerificationCheck(
  context: TenantRequestContext,
  db: SchemaDatabase,
  id: string,
  check: VerificationCheck,
): Promise<TenantDomainRecord | null> {
  // Destructured rather than spread, because it is not a column: it decides
  // what the two statements below it do. See the field's own docblock.
  const { resumesFromGiveUp = false, ...columns } = check;
  const [row] = await db
    .update(municipalityDomains)
    .set({
      ...columns,
      verificationAttempts: resumesFromGiveUp
        ? 1
        : sql`${municipalityDomains.verificationAttempts} + 1`,
      // Only on the forced path, and only ever *to* null: a check never marks a
      // domain given up on — that is the schedule's own decision and
      // `recordGiveUp` below is the one statement that makes it.
      ...(resumesFromGiveUp ? { verificationGivenUpAt: null } : {}),
    })
    .where(
      and(
        eq(municipalityDomains.id, id),
        eq(municipalityDomains.municipalityId, context.municipalityId),
        eq(municipalityDomains.domainType, "CUSTOM_DOMAIN"),
        // Only on the failure path: a passing check is idempotent over an
        // already-verified row, and re-proving one is not a state this guards.
        ...(check.isVerified ? [] : [eq(municipalityDomains.isVerified, false)]),
        // **Never over a serving domain**, on either path (#140).
        //
        // The failure path is already covered by `is_verified = false` above —
        // `ACTIVE` is verified by definition — but the *passing* path
        // deliberately carries no boolean guard, and it writes
        // `DOMAIN_STATUS_BOOLEANS.VERIFIED`, whose `is_active` is **false**.
        // Two checks racing past `verifyDomain`'s early return can therefore
        // have the winner verify *and* activate the domain while the loser is
        // still in its DNS lookup, and the loser then commits `VERIFIED` over
        // the now-`ACTIVE` row and the municipality's live portal goes dark
        // until something activates it again — which, if the provider is having
        // an outage, is the next scheduled sweep an hour later.
        //
        // #138 could not reach that state: nothing else wrote `is_active`, and
        // it had one writer. #140 adds the second — a sweep running beside an
        // administrator's press, and Vercel's own docs say to expect a
        // duplicated cron delivery too — so the guard belongs in the statement.
        // A check that would demote a serving domain matches no row, and
        // `verifyDomain` re-reads and reports what is actually true of it.
        eq(municipalityDomains.isActive, false),
        // The row's give-up marker must still be what the caller read it as.
        //
        // `resumesFromGiveUp` is computed from a row read *before* the DNS
        // lookup, so without this the two writes disagree with the row they
        // land on. The case that matters: an administrator forces a check on a
        // domain with its attempts spent, the sweep gives up on it while the
        // lookup is in flight, and the check then commits
        // `PENDING_VERIFICATION` with the marker left standing — a row whose
        // status says "awaiting verification" and which `listRecheckCandidates`
        // will never select again, so nobody is checking it and nobody can tell.
        // Asserting the marker instead means that write matches nothing, the
        // caller re-reads, and the administrator is shown the give-up they can
        // press through.
        resumesFromGiveUp
          ? isNotNull(municipalityDomains.verificationGivenUpAt)
          : isNull(municipalityDomains.verificationGivenUpAt),
      ),
    )
    .returning(TENANT_RECORD_COLUMNS);

  return row ?? null;
}

/**
 * What one activation attempt leaves behind (#139, criteria 4, 6 and 7).
 *
 * The three status-and-boolean fields arrive together from
 * `DOMAIN_STATUS_BOOLEANS` for the reason `VerificationCheck`'s do: the column
 * a screen reads and the two columns the resolver reads cannot be written out
 * of agreement (#137's third decision).
 *
 * The failure fields are always named, never conditionally omitted. A success
 * must *clear* a reason a previous attempt recorded — a domain that is serving
 * while still carrying "the host could not be reached" would have the screen
 * telling an administrator to act on something that is already fixed.
 */
export type ActivationAttempt = {
  status: DomainStatus;
  isVerified: boolean;
  isActive: boolean;
  activationAttemptedAt: Date;
  activationFailureReason: string | null;
  activationFailureDetail: string | null;
  activationRequiredRecords: DnsRecord[] | null;
  /**
   * Set only when this attempt is the forced one that returns a **given-up**
   * domain to the schedule (#140, criterion 7) — the activation half of
   * `VerificationCheck.resumesFromGiveUp`, and read exactly the same way.
   */
  resumesFromGiveUp?: boolean;
};

/**
 * Records the outcome of one provider registration against one custom domain.
 *
 * The same three-part predicate `findTenantCustomDomain` reads under, restated
 * on the update rather than trusted from the read above it, and here the
 * `domain_type` half is criterion 9 itself: **no platform subdomain row is
 * read, written or re-registered by this path**. A platform subdomain is
 * already `ACTIVE` by construction and has no provider to register with, so an
 * `UPDATE ... WHERE id = ?` that ever reached one would be this lifecycle
 * writing over a row that never entered it.
 *
 * **`is_verified` is in the predicate too**, and that one is #139's own. Every
 * write here is about a domain the DNS proof already passed for; matching a row
 * where it has not would let a provider answer arriving late activate a
 * hostname whose proof a concurrent check had meanwhile found wanting. The
 * resolver reads both columns, so writing `is_active` onto an unverified row
 * would be writing half of an access path. It also makes the statement
 * idempotent in the useful direction: a retry that races another retry writes
 * the same row twice rather than resurrecting a stale one.
 *
 * Returns `null` when it matched nothing — removed (#141), or un-verified
 * underneath this attempt — and the caller re-reads rather than reporting the
 * outcome of a write that did not land.
 */
export async function recordActivationAttempt(
  context: TenantRequestContext,
  db: SchemaDatabase,
  id: string,
  attempt: ActivationAttempt,
): Promise<TenantDomainRecord | null> {
  const { resumesFromGiveUp = false, ...columns } = attempt;
  const [row] = await db
    .update(municipalityDomains)
    .set({
      ...columns,
      // Incremented in SQL for the reason `verification_attempts` is: two
      // attempts racing must not both write "1", and how many statements have
      // run is a thing the database is better placed to know than this process.
      // **Every** attempt counts, an administrator's press as much as the
      // schedule's own, exactly as #138's counter counts a press.
      activationAttempts: resumesFromGiveUp
        ? 1
        : sql`${municipalityDomains.activationAttempts} + 1`,
      ...(resumesFromGiveUp ? { verificationGivenUpAt: null } : {}),
    })
    .where(
      and(
        eq(municipalityDomains.id, id),
        eq(municipalityDomains.municipalityId, context.municipalityId),
        eq(municipalityDomains.domainType, "CUSTOM_DOMAIN"),
        eq(municipalityDomains.isVerified, true),
        // The give-up marker must still be what the caller read it as, for the
        // reason spelled out on `recordVerificationCheck`'s own copy of this:
        // `resumesFromGiveUp` was decided before the provider was called, and a
        // sweep that gave up in the meantime would otherwise be overwritten by
        // an attempt that left the marker standing under a `VERIFIED` status —
        // a row no later run will ever select and whose screen says nothing is
        // wrong. Matching nothing instead makes the caller re-read.
        resumesFromGiveUp
          ? isNotNull(municipalityDomains.verificationGivenUpAt)
          : isNull(municipalityDomains.verificationGivenUpAt),
      ),
    )
    .returning(TENANT_RECORD_COLUMNS);

  return row ?? null;
}

/**
 * What one give-up leaves behind (#140, criterion 6).
 *
 * The two booleans are named alongside the status for the reason
 * `VerificationCheck`'s are — they arrive together from
 * `DOMAIN_STATUS_BOOLEANS`, so the column a screen reads and the columns the
 * resolver reads cannot be written out of agreement (#137's third decision) —
 * and here they are also a **no-op by construction**: each give-up status
 * carries exactly the booleans of the state it is reached from. That is the
 * whole safety property of this write. Giving up is a fact about the schedule,
 * not about the hostname, so it must not move `is_verified` or `is_active`; the
 * statement below re-asserts both in its predicate so that it cannot, even if
 * a concurrent request moved the row underneath it.
 *
 * No failure reason is carried, deliberately. The reason already on the row is
 * the last one a real attempt recorded, and criterion 6 asks for it to be
 * *retained* — so this write names neither column and neither is touched.
 */
export type DomainGiveUp = {
  status: DomainStatus;
  isVerified: boolean;
  isActive: boolean;
  verificationGivenUpAt: Date;
};

/**
 * Records that the schedule has stopped trying on one custom domain.
 *
 * The same three-part predicate `findTenantCustomDomain` reads under — tenant,
 * id and `domain_type = 'CUSTOM_DOMAIN'` — plus three guards this write needs
 * of its own, and every one of them is about *not* being the statement that
 * takes a municipality's portal off the air, and each of them matters:
 *
 * - `is_active = false`. A domain that started serving between the sweep's
 *   selection and this write has nothing to give up on, and a give-up status
 *   spreads `is_active: false` from the agreement — so without this guard the
 *   one row the job must never touch is the one it would darken. It matches
 *   nothing instead, and the caller reports an overtaken transition.
 * - `is_verified` equal to what the give-up status says it is. A concurrent
 *   check that just proved the domain has moved it to a state whose give-up is
 *   the *other* one, and writing `VERIFICATION_ABANDONED` over a verified row
 *   would be a status disagreeing with the booleans beneath it.
 * - `verification_given_up_at IS NULL`. Two runs racing — which Vercel's own
 *   docs say to expect, since cron delivery can invoke the same scheduled run
 *   more than once — then write it once, and the second matches nothing rather
 *   than moving the timestamp forward and writing a second audit entry for one
 *   decision.
 *
 * Returns `null` when it matched nothing, which is any of the three above or a
 * removed row (#141), and the caller reports it rather than claiming a
 * transition that did not land.
 */
export async function recordGiveUp(
  context: TenantRequestContext,
  db: SchemaDatabase,
  id: string,
  giveUp: DomainGiveUp,
): Promise<TenantDomainRecord | null> {
  const [row] = await db
    .update(municipalityDomains)
    .set(giveUp)
    .where(
      and(
        eq(municipalityDomains.id, id),
        eq(municipalityDomains.municipalityId, context.municipalityId),
        eq(municipalityDomains.domainType, "CUSTOM_DOMAIN"),
        eq(municipalityDomains.isVerified, giveUp.isVerified),
        eq(municipalityDomains.isActive, false),
        isNull(municipalityDomains.verificationGivenUpAt),
      ),
    )
    .returning(TENANT_RECORD_COLUMNS);

  return row ?? null;
}
