import { and, asc, desc, eq, isNotNull, isNull, ne, sql } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import {
  type DomainStatus,
  type DomainType,
  domainStatusFor,
  municipalityDomains,
} from "@/db/schema";
import { isUniqueViolation, uniqueViolationConstraint } from "@/db/unique-violation";
import { AppError } from "@/lib/errors/app-error";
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
  /**
   * When the municipality retired this address, or null while it is still in
   * the lifecycle (#141).
   *
   * On the record rather than derived from the booleans, because it is the one
   * thing they cannot say: a removed domain and a domain the host refused are
   * the same `(verified, not serving)` pair, and only this column distinguishes
   * "taken down on purpose" from "waiting to be retried".
   */
  removedAt: Date | null;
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
  removedAt: municipalityDomains.removedAt,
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
 *
 * **It is also where #141's removal becomes a dead end, which is a known
 * limitation (#143).** A removal retains the row (criterion 10) and
 * `UNIQUE(hostname)` is table-wide, so a municipality re-claiming an address
 * they retired by mistake meets this refusal — holder-less, like every other,
 * so it reads identically to another tenant holding the name. That is
 * deliberate as far as *this* function goes: branching the message on who holds
 * the hostname is precisely the disclosure it exists to prevent, so the repair
 * belongs in a revival path rather than here. #143 designs one;
 * `removeDomain`'s docblock argues why #141 did not.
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
 *
 * **`removed_at IS NULL` is in it for the same reason, and it has to be here
 * rather than on the writes** (#141). Guarding only the `UPDATE`s looked
 * sufficient and is not: `verifyDomain` starts from this read, and a removed
 * *verified* domain is `(verified, not serving)` — so it would fall straight
 * through to #139's activator and the hostname would be offered back to the
 * host that `removeDomain` had just detached it from. The write would then
 * match nothing, which makes it worse rather than better:
 * `activation_attempted_at` never advances, so the minimum interval never
 * throttles and *every* press of a stale screen's control issues a fresh round
 * of calls to a third party. A retired address leaves this lifecycle and does
 * not come back.
 *
 * Criterion 10's "the row stays readable" is unaffected: it is
 * `listTenantDomains` and the audit trail's own subject resolution that read a
 * removed row, and neither goes through here.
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
        isNull(municipalityDomains.removedAt),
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
        // A retired address is not re-proved (#141). Removal is final for the
        // row: without this, an administrator who removed a domain and then
        // pressed "check again" on a stale screen would re-verify it, and on a
        // passing check #139's activator would put the hostname back in front
        // of the tenant's data. The guard is in the statement rather than in
        // the caller for the reason the un-verify race's is.
        isNull(municipalityDomains.removedAt),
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
        // And **not removed** (#141). This is the predicate the docblock above
        // was written against: a removed domain keeps its proof, so
        // `is_verified` alone would still match it and #140's sweep — which
        // reads a batch of verified, dark domains without knowing why each is
        // dark — would register a decommissioned hostname with the host and
        // turn it back on. Removal is the one way out of this lifecycle.
        isNull(municipalityDomains.removedAt),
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

/**
 * The refusal a promotion loses a race with (#141, criterion 3).
 *
 * `municipality_domains_one_primary_idx` is the backstop rather than the
 * mechanism — the transaction below demotes before it promotes, so the index is
 * never transiently violated by a promotion running alone — and this is what it
 * backstops: two promotions running at once against one municipality, where
 * both demoted the same incumbent and both then insert themselves into the slot
 * it vacated. One commits, the other trips the index, and the second is told it
 * conflicted rather than handed §85's 500.
 *
 * `CONFLICT` and not a retry, deliberately. The caller nominated a *specific*
 * hostname, and the state that lost the race is one where somebody else just
 * nominated a different one; re-running the promotion would silently overwrite
 * a decision made a millisecond earlier by another administrator. The refusal
 * says the state moved and lets them look again.
 *
 * The constraint name goes to the log and never to the caller
 * (CODING_STANDARDS 7.2): which index a write tripped is an operator's fact.
 */
function primaryConflict(cause: unknown, fields: Record<string, unknown>): AppError {
  return new AppError("CONFLICT", {
    detail: "Another hostname was made primary at the same time. Look again and retry.",
    cause,
    logFields: { ...fields, constraint: uniqueViolationConstraint(cause) },
  });
}

/**
 * Moves the primary flag onto one of this municipality's domains, demoting
 * whichever held it (#141, criteria 2, 3 and 4).
 *
 * **Three statements, in this order, inside the caller's transaction.** The
 * caller opens it — `promoteDomainToPrimary` does, so the write and its audit
 * entry commit together (§84, CODING_STANDARDS 4.2) — and all of this runs
 * inside it, which is what criterion 2 asks for: a failure part-way leaves the
 * previous primary in place, because a rollback takes the demotion with it.
 *
 * **The locked read comes first, and it is not a convenience.** Criterion 4's
 * condition has to be settled *before* anything is demoted: an `UPDATE` whose
 * predicate simply matched nothing would leave the demotion committed and the
 * municipality with no primary at all — a refused promotion that silently took
 * their canonical address away. `FOR UPDATE` is what makes the check and the
 * writes one decision rather than two: the row cannot be un-verified, taken
 * dark or removed between them, so the promotion below cannot match nothing for
 * a reason this read did not already see.
 *
 * Then demote, then promote — never the reverse. The partial unique index is on
 * `(municipality_id) WHERE is_primary`, so promoting before demoting would
 * violate it at the moment both rows carried the flag; inside one transaction,
 * against an index that is not deferrable, that is an error rather than a
 * transient state nobody sees.
 *
 * The demotion excludes the nominee (`ne(id)`) rather than demoting everything
 * and promoting afterwards, so re-promoting the domain that already holds the
 * flag never takes the municipality through a moment with no primary at all —
 * which is what "never briefly nothing" means when the transaction is read by a
 * concurrent one.
 *
 * `null` means the nominee is not one this municipality may nominate, and the
 * caller turns it into the same neutral refusal every other unusable id gets.
 *
 * **Both sides come back, and the `previous` one is the locked read rather than
 * anything the caller took earlier.** The audit entry's before side is what
 * criterion 12 is about, and a row read on the pooled handle before the
 * transaction opened can be stale: another administrator promoting a different
 * hostname in that window would leave the trail recording `isPrimary: false →
 * true` for a nominee that already held the flag, or dropping the change for
 * one that did not. The row would be right and the trail wrong, which is the
 * half nobody notices.
 */
export async function promoteTenantPrimaryDomain(
  context: TenantRequestContext,
  db: SchemaDatabase,
  id: string,
): Promise<{ previous: TenantDomainRecord; promoted: TenantDomainRecord } | null> {
  const [eligible] = await db
    .select(TENANT_RECORD_COLUMNS)
    .from(municipalityDomains)
    .where(
      and(
        eq(municipalityDomains.id, id),
        eq(municipalityDomains.municipalityId, context.municipalityId),
        // Criterion 4: an unverified or inactive domain cannot become the
        // address links are built from. The two columns are tenant
        // resolution's own, so a primary is always a hostname that resolves.
        eq(municipalityDomains.isVerified, true),
        eq(municipalityDomains.isActive, true),
        isNull(municipalityDomains.removedAt),
      ),
    )
    .for("update")
    .limit(1);

  if (eligible === undefined) {
    return null;
  }

  try {
    await db
      .update(municipalityDomains)
      .set({ isPrimary: false })
      .where(
        and(
          eq(municipalityDomains.municipalityId, context.municipalityId),
          eq(municipalityDomains.isPrimary, true),
          ne(municipalityDomains.id, id),
        ),
      );

    const [row] = await db
      .update(municipalityDomains)
      .set({ isPrimary: true })
      .where(
        and(
          eq(municipalityDomains.id, id),
          eq(municipalityDomains.municipalityId, context.municipalityId),
        ),
      )
      .returning(TENANT_RECORD_COLUMNS);

    return row === undefined ? null : { previous: eligible, promoted: row };
  } catch (cause) {
    if (isUniqueViolation(cause)) {
      throw primaryConflict(cause, { municipalityId: context.municipalityId, domainId: id });
    }

    throw cause;
  }
}

/**
 * Takes one of this municipality's custom domains out of service (#141,
 * criteria 8, 10 and 11).
 *
 * **Deactivation, never a delete.** `is_active` going false is what stops the
 * hostname resolving, because it is one of the two columns
 * `findTenantByHostname` filters on — so a request on a removed hostname meets
 * the same neutral 404 an unknown hostname does, with no redirect and no
 * disclosure that the address ever existed (criterion 8). The row stays, and so
 * does its audit history (criterion 10).
 *
 * Three columns move together and each is load-bearing:
 *
 * - `is_active: false` is the removal itself.
 * - `is_primary: false`, because a decommissioned hostname must not keep the
 *   slot `tenantOrigin` composes a municipality's outward links from. Keeping
 *   it would mean every invitation this municipality sent afterwards named an
 *   address they had deliberately taken down — strictly worse than having no
 *   primary, which is a legal state the partial index permits and which
 *   `tenantOrigin` falls back from. Nothing is promoted in its place: choosing
 *   a municipality's canonical address is the administrator's act (story 6),
 *   not a side effect of removing another one.
 * - `removed_at`, which is what distinguishes this row from a domain the host
 *   merely would not serve, and what the two lifecycle writes above exclude.
 *
 * **The locked read, then the write, and `status` derived in between.** The
 * status a removal writes depends on the proof the row already carries — a
 * domain that was verified is returned to `VERIFIED`, proven and deliberately
 * no longer serving, and one that never proved anything stays
 * `PENDING_VERIFICATION` — and `domainStatusFor` is what computes it, so the
 * column a screen reads and the columns the resolver reads cannot disagree
 * (#137's third decision).
 *
 * Deriving it from a row read *before* the transaction would break exactly that
 * agreement. A verification committing in the gap would leave `is_verified`
 * true — this statement does not touch that column — under a status computed
 * from `false`, which is `PENDING_VERIFICATION` on a `(verified, not serving)`
 * row: the one disagreement `DOMAIN_STATUS_BOOLEANS` exists to make impossible.
 * `FOR UPDATE` closes it, and it is why the read is here rather than in the
 * caller. It also gives the audit entry a before side that is certainly the row
 * this write landed on.
 *
 * `removed_at IS NULL` is in both predicates, so a second removal of the same
 * domain matches nothing and answers `null` rather than re-stamping the
 * timestamp and writing a second audit entry for an address that was already
 * gone. Criterion 11 needs nothing here: the municipality's platform subdomain
 * is a different row, which the `id` predicate cannot reach — and `domain_type
 * = 'CUSTOM_DOMAIN'` means its *own* id cannot reach one either, which is what
 * stops a municipality making itself unreachable.
 */
export async function removeTenantDomain(
  context: TenantRequestContext,
  db: SchemaDatabase,
  id: string,
  removal: { removedAt: Date },
): Promise<{ previous: TenantDomainRecord; removed: TenantDomainRecord } | null> {
  const [previous] = await db
    .select(TENANT_RECORD_COLUMNS)
    .from(municipalityDomains)
    .where(
      and(
        eq(municipalityDomains.id, id),
        eq(municipalityDomains.municipalityId, context.municipalityId),
        eq(municipalityDomains.domainType, "CUSTOM_DOMAIN"),
        isNull(municipalityDomains.removedAt),
      ),
    )
    .for("update")
    .limit(1);

  if (previous === undefined) {
    return null;
  }

  const [row] = await db
    .update(municipalityDomains)
    .set({
      // Derived from the locked row, so the status and the booleans beneath it
      // describe one moment rather than two.
      status: domainStatusFor({ isVerified: previous.isVerified, isActive: false }),
      isActive: false,
      isPrimary: false,
      removedAt: removal.removedAt,
    })
    .where(
      and(
        eq(municipalityDomains.id, id),
        eq(municipalityDomains.municipalityId, context.municipalityId),
        eq(municipalityDomains.domainType, "CUSTOM_DOMAIN"),
        isNull(municipalityDomains.removedAt),
      ),
    )
    .returning(TENANT_RECORD_COLUMNS);

  return row === undefined ? null : { previous, removed: row };
}

/**
 * The hostnames a municipality is reachable at, and which of them is its
 * canonical one (#141, criterion 5).
 *
 * This is the database read `tenantOrigin` deliberately does **not** perform.
 * That function is pure and must stay pure — it takes a hostname and `Headers`
 * and touches nothing else (CODING_STANDARDS 8.1), which is what lets every
 * rule it encodes be unit-tested without a request or a database — so "the
 * municipality's primary hostname" is resolved here, at a call site that has a
 * tenant already, and passed in.
 *
 * **`is_verified AND is_active`, the resolver's own two columns**, and nothing
 * else. Both halves of the answer depend on it:
 *
 * - The primary is the address outward links are built from, so it has to be
 *   one that actually resolves. A domain can hold the flag and still be dark —
 *   an activation that failed after the promotion leaves exactly that — and
 *   composing an invitation from it would send somebody to a hostname serving
 *   nothing.
 * - `servingHostnames` is what licenses a request to contribute its scheme and
 *   port, so it must never include a hostname somebody merely *claimed*. A
 *   registered-but-unverified row is a string an administrator typed; it is not
 *   an address this deployment answers on, and it has no standing to say
 *   anything about the deployment.
 *
 * In practice the inbound hostname is already in that set by construction —
 * the request resolved to this tenant through it — so the filter costs nothing
 * and removes the doubt for the next reader.
 *
 * `primaryHostname` is `null` when the municipality has none, which is legal:
 * removing the primary leaves it, and nothing promotes a replacement
 * automatically. `tenantOrigin` composes from the request's own hostname then,
 * which is what it did before this ticket.
 */
export type TenantAddresses = {
  readonly primaryHostname: string | null;
  readonly servingHostnames: readonly string[];
};

export async function resolveTenantAddresses(
  context: TenantRequestContext,
  db: SchemaDatabase,
): Promise<TenantAddresses> {
  const rows = await db
    .select({
      hostname: municipalityDomains.hostname,
      isPrimary: municipalityDomains.isPrimary,
    })
    .from(municipalityDomains)
    .where(
      and(
        eq(municipalityDomains.municipalityId, context.municipalityId),
        eq(municipalityDomains.isVerified, true),
        eq(municipalityDomains.isActive, true),
      ),
    );

  return {
    primaryHostname: rows.find((row) => row.isPrimary)?.hostname ?? null,
    servingHostnames: rows.map((row) => row.hostname),
  };
}
