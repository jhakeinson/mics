import type { SchemaDatabase } from "@/db/client";
import { DOMAIN_STATUS_BOOLEANS } from "@/db/schema";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { AppError } from "@/lib/errors/app-error";
import { requestLogger } from "@/lib/logging/server";
import {
  buildAuditDiff,
  writeAuditLog,
  DOMAIN_VERIFICATION_FAILURE_VALUES,
} from "@/modules/audit";

import { domainAuditContext } from "./audit-context";
import { MUNICIPALITY_DOMAIN_ENTITY_TYPE } from "./assignment";
import type { TxtAnswer, TxtLookup } from "./dns";
import { verificationRecordName } from "./dns-instructions";
import {
  findTenantCustomDomain,
  recordVerificationCheck,
  type TenantDomainRecord,
} from "./tenant-repository";
import { verificationTokenMatches } from "./verification-token";

/**
 * Proving a municipality controls the zone its hostname sits in (PRD §8.3,
 * §12, §87; ticket #138, story 4).
 *
 * **The TXT record is the only proof.** A hostname is never accepted because a
 * request reached it, because it points at us, or because the administrator
 * asked twice: the platform looks up `_vercel.<hostname>` and compares what is
 * published there with the token this domain was minted at registration. That
 * is the one claim DNS can settle — whoever can publish a record under a name
 * controls it — and it is the whole of what stands between a claimed hostname
 * and another tenant's traffic (#12's further notes).
 *
 * Nothing here decides what a *failure* means to the schedule: bounded retries
 * and a give-up state are #140's, and read the same two columns this writes.
 * The one place that ticket reaches into this file is the minimum interval's
 * single exception — a forced check on a domain the schedule has given up on,
 * which is #140's own decision and is argued on `withinMinimumInterval`.
 */

/** §37's event name for a check that proved the domain (story 15). */
export const MUNICIPALITY_DOMAIN_VERIFIED = "municipality_domain.verified";

/**
 * §37's event name for one that did not.
 *
 * A second action rather than one `municipality_domain.checked` carrying the
 * outcome in its diff, for the reason `registered` is not `assigned`: a reader
 * of the trail is asking what happened, and "the domain was verified" and "a
 * check failed" are two answers. It also makes §46's action filter able to show
 * an auditor every failed attempt on its own, which is the shape story 16's
 * operator wants and the count #140's give-up is bounded by.
 */
export const MUNICIPALITY_DOMAIN_VERIFICATION_FAILED = "municipality_domain.verification_failed";

/**
 * The shortest gap between two DNS lookups for one domain (#138's decision).
 *
 * An administrator pressing "check again" is the expected way to use this
 * feature — their IT team says the record is in, and they want the answer now —
 * so the control must not be the thing that drives the resolver. Inside the
 * window the stored result is returned and **no lookup is performed at all**,
 * which `tests/integration/domain-verification.test.ts` proves by asserting the
 * boundary was not called rather than by reading a column.
 *
 * A minute, because that is roughly the floor of what a DNS answer can change
 * in: a record that was missing a minute ago is usually still missing, and a
 * provider's own TTLs are longer. It is short enough that an administrator who
 * genuinely just created the record is not left waiting.
 *
 * **Exported because #140 shares the column, not the number.** Its backoff
 * reads `verification_checked_at` and `verification_attempts` — the same two
 * columns this writes, which is #138's decision that there is no second
 * mechanism — and spaces *scheduled* attempts out much further than this. The
 * constant is here so the scheduled job can state its relationship to the
 * on-demand floor rather than inventing a second one, and so the one exception
 * #140 owns — a forced check for a given-up domain — is written against a
 * number it can name. **Nothing in #138 bypasses it.**
 */
export const MINIMUM_VERIFICATION_INTERVAL_MS = 60_000;

/**
 * Why a check did not prove the domain — stored in
 * `verification_failure_reason`, logged for the operator (story 16) and shown
 * to the administrator (story 3).
 *
 * Unlike `ClaimRefusal`, this **is** the caller's to see. A claim refusal is a
 * rule of ours and says nothing an administrator can act on; a verification
 * failure is a fact about *their own* zone, and telling them which of these
 * four it was is the difference between chasing their IT team and waiting
 * (§12, story 3). It discloses nothing about another tenant
 * (CODING_STANDARDS 7.2): every one of them is an answer about a hostname the
 * caller's own municipality registered.
 *
 * The four members, each of which the trail labels:
 *
 * - `NO_DNS_RECORD` — NXDOMAIN: nothing is published at `_vercel.<hostname>` yet.
 * - `NO_TXT_RECORD` — the name resolves but carries no TXT record, usually one
 *   created at the wrong name.
 * - `TOKEN_MISMATCH` — TXT records are published and none is this domain's token.
 * - `LOOKUP_FAILED` — our resolver could not answer. Not the municipality's
 *   fault, and the one an operator acts on.
 *
 * Derived from the audit vocabulary rather than declared beside it, so a fifth
 * reason cannot be added here without a label for a reader (#140). See
 * `DOMAIN_VERIFICATION_FAILURE_VALUES` for why the dependency runs this way.
 */
export type VerificationFailureReason = keyof typeof DOMAIN_VERIFICATION_FAILURE_VALUES;

export type VerificationOutcome =
  | { readonly kind: "VERIFIED" }
  | { readonly kind: "FAILED"; readonly reason: VerificationFailureReason };

/**
 * What a lookup's answer means for this domain's token — the pure half of the
 * check, and the one #138 asks for unit tests of.
 *
 * Every published value is compared, not only the first: a zone legitimately
 * carries several TXT records at one name, and Vercel's own challenge lands at
 * this very name (`VERIFICATION_RECORD_PREFIX`), so "the first record is not
 * ours" is never a reason to refuse. Each is compared through
 * `verificationTokenMatches`, which is length-then-constant-time — a DNS answer
 * is attacker-chosen input, and `===` on a secret is a timing oracle.
 *
 * An empty expected token verifies nothing, whatever is published. See the
 * comment on the `RECORDS` case.
 *
 * Values are trimmed first. A resolver strips a TXT string's quoting, but a
 * provider's console will happily store the whitespace an administrator pasted
 * around the value, and a token that differs only by a trailing newline is one
 * a municipality would never be able to correct from the error alone.
 */
export function evaluateTxtAnswer(
  answer: TxtAnswer,
  expectedToken: string,
): VerificationOutcome {
  switch (answer.kind) {
    case "NO_DOMAIN":
      return { kind: "FAILED", reason: "NO_DNS_RECORD" };
    case "NO_RECORDS":
      return { kind: "FAILED", reason: "NO_TXT_RECORD" };
    case "LOOKUP_FAILED":
      return { kind: "FAILED", reason: "LOOKUP_FAILED" };
    case "RECORDS":
      // An empty expectation matches an empty published value under the
      // constant-time comparison's own rules, so a tokenless row reaching this
      // function would verify against a zone that published nothing but a blank
      // record. `verifyDomain` refuses such a row before it gets here, and this
      // is the second lock on the same door: the whole proof this phase rests
      // on must not have a state in which nothing proves it.
      return expectedToken !== "" &&
        answer.values.some((value) => verificationTokenMatches(value.trim(), expectedToken))
        ? { kind: "VERIFIED" }
        : { kind: "FAILED", reason: "TOKEN_MISMATCH" };
  }
}

/**
 * The activator threw *after* the verification committed.
 *
 * A wrapper rather than a new failure: the `cause` is the original and is what
 * the caller re-throws, so §85's answer and the operator's log are the ones
 * `selectDomainRegistrar` intended. What it adds is the one fact the route
 * cannot recover from an exception — that the row moved before this happened —
 * which is what decides whether the tenant's cached reads have to be flushed
 * (ADR-0004).
 *
 * Only the activation is wrapped. A throw from the check above it means the
 * transaction rolled back and nothing moved, and that one travels untouched so
 * a caller keeps invalidating nothing for it.
 */
export class DomainActivationThrew extends Error {
  constructor(cause: unknown) {
    super("The domain activation failed after the verification was committed", { cause });
    this.name = "DomainActivationThrew";
  }
}

/**
 * **This is where #139 plugs in.**
 *
 * A verify that passes hands straight to provider registration in the same
 * request — #138's own decision says activation is not its to perform, and #12
 * wants the two landing together so that the moment a domain is proven it
 * starts serving. The seam is a collaborator rather than a call into a module
 * that does not exist yet, so the boundary is injected exactly as the DNS
 * lookup is: mocked in a test, real in production.
 *
 * `verifyDomain` calls it **after** the verification transaction has committed,
 * with the freshly-verified row, and returns whatever it returns. Two
 * consequences #139 depends on:
 *
 * - The DNS proof is durable before any provider call is made, so a Vercel
 *   outage leaves `is_verified` true and `is_active` false with the reason
 *   recorded — #139's own decision, and the state #140 retries without
 *   re-proving DNS.
 * - It is called for a row that is verified and not yet serving **whether or
 *   not this request is the one that proved it**, so #139's retry path is the
 *   same call site: a domain left verified-but-dark by a failed provider call
 *   reaches it on the next on-demand verify with no second lookup.
 *
 * **Return the row you were given when you wrote nothing**, and the row your
 * `RETURNING` produced when you wrote. `verifyDomain` reads that identity to
 * decide whether the tenant's cached reads need flushing (ADR-0004), so an
 * activator that rebuilt an unchanged record would flush on every press.
 *
 * **#139 has filled it**: `providerActivation` in `./activation.ts` registers
 * the hostname with the provider, writes `is_active` with
 * `DOMAIN_STATUS_BOOLEANS.ACTIVE` and its own audit entry in one transaction,
 * and returns the updated row. It replaced this default and nothing else —
 * every word above still describes the seam, which is why #140 plugs its
 * scheduled retry into the same one.
 */
export type DomainActivator = (
  context: ScopedRequestContext,
  domain: TenantDomainRecord,
) => Promise<TenantDomainRecord>;

/**
 * The default: a verified domain stays verified and dark.
 *
 * Not a stub to be deleted — it is the honest behaviour of a deployment with no
 * provider registration, and it is what #138's own tests assert against
 * (criterion 5, and "writes no activation" in criterion 4).
 * `tests/integration/domain-verification.test.ts` holds the route's activator
 * to this one so that every case in it is about the DNS proof alone.
 *
 * **Not #139's no-op provider**, which is a different thing wearing a similar
 * name. `noOpDomainRegistrar` is the choice a deployment with no credentials
 * makes deliberately and it turns the hostname *on* without calling anybody;
 * this one performs no activation at all. One is "there is no provider
 * configured", the other is "there is no provider step".
 */
export const noProviderActivation: DomainActivator = async (_context, domain) => domain;

export type DomainVerificationDependencies = {
  /**
   * The one DNS boundary (`./dns.ts`). Required rather than defaulted to the
   * production resolver: a default would let a caller perform a real lookup by
   * omission, and the route is the layer that decides what talks to the outside
   * world (ADR-0002).
   */
  readonly lookup: TxtLookup;
  /** #139's seam; the default leaves the row verified and not serving. */
  readonly activate?: DomainActivator;
  /** The clock, so the minimum interval is drivable without waiting a minute. */
  readonly now?: () => Date;
};


/**
 * Whether the stored result is still the answer.
 *
 * **Advisory, in the sense `hasTenantPrimaryDomain` is.** Two checks racing can
 * both read a stale `verification_checked_at` and both look up; the window is
 * the width of one DNS query and the cost is one extra lookup, which is all
 * this guard is protecting. What it does rule out is the thing #138 names — a
 * control that drives the resolver every time it is pressed.
 *
 * **One exception, and it is #140's: a domain the schedule has given up on.**
 * The ticket's second decision says an administrator may always force one fresh
 * check on such a domain, and this is that "always" — inside the minute or not.
 * It is self-limiting rather than a hole in the floor, which is why it needs no
 * flag, no body field and no second route: the exception is available only
 * while `verification_given_up_at` is set, and the very check that takes it
 * *clears* that column (`VerificationCheck.resumesFromGiveUp`). So an
 * administrator holding the control down gets one lookup and then the ordinary
 * floor, and the forced check is exactly the one the decision promises.
 */
function withinMinimumInterval(domain: TenantDomainRecord, at: Date): boolean {
  if (domain.verificationGivenUpAt !== null) {
    return false;
  }

  return (
    domain.verificationCheckedAt !== null &&
    at.getTime() - domain.verificationCheckedAt.getTime() < MINIMUM_VERIFICATION_INTERVAL_MS
  );
}

/** The columns an entry in the trail is built from, before and after the check. */
function auditableState(domain: TenantDomainRecord) {
  return {
    status: domain.status,
    isVerified: domain.isVerified,
    // Carried so a reader can see it did **not** move: a verification writes no
    // activation (criterion 4), and the trail says so rather than being silent
    // about the column that decides whether a hostname serves.
    isActive: domain.isActive,
    verifiedAt: domain.verifiedAt,
    verificationFailureReason: domain.verificationFailureReason,
    // The attempt count, which is what makes two identical failures two
    // legible entries rather than one repeated with an empty diff — and is the
    // bound #140's give-up is written against.
    verificationAttempts: domain.verificationAttempts,
    // Carried so that the one transition an administrator makes which *undoes*
    // a decision of the platform's is legible as one: a forced check on a
    // given-up domain clears this column and resets the count, and an entry
    // that showed only the count moving would read as a check that had been
    // running all along (#140, criterion 7).
    verificationGivenUpAt: domain.verificationGivenUpAt,
  };
}

/**
 * Checks one of the municipality's own custom domains against DNS, and records
 * what it found.
 *
 * Returns `null` when the id names nothing this municipality may verify — a
 * domain of another tenant, an id that exists nowhere, or **a platform
 * subdomain**, which is none of this lifecycle's business and whose row is not
 * read, let alone written (criterion 8; `findTenantCustomDomain` holds the
 * predicate). The route turns all three into one `NOT_FOUND`, so they cannot be
 * told apart (§15, §79, CODING_STANDARDS 7.2).
 *
 * The order is what keeps the proof honest:
 *
 * 1. Read the row, and refuse anything that is not a custom domain of this
 *    tenant.
 * 2. A domain that is already serving has nothing to prove and nothing to
 *    register; a domain already verified but dark skips straight to the
 *    activation seam, because DNS it has already proved is not re-proved
 *    (#139, #140).
 * 3. Inside the minimum interval, return the stored result — **no lookup**.
 *    Unless the schedule has given up on this domain, which is the one forced
 *    check #140's second decision promises (`withinMinimumInterval`).
 * 4. Look up, decide, and write the outcome and its audit entry in one
 *    transaction (§84, CODING_STANDARDS 4.2).
 * 5. Hand a verified, dark row to #139's seam, *after* the commit.
 *
 * A failing check deliberately does **not** un-verify anything. Step 2 is the
 * ordinary reason it cannot, and `recordVerificationCheck`'s predicate is the
 * reason it cannot even when two checks race past step 2 together: a write
 * that clears `is_verified` only matches a row where it is already false. A
 * transient resolver failure must never take a municipality's live portal
 * dark, and nothing in this phase asks for verification to be revoked. #141's
 * removal is how a domain stops serving.
 *
 * Returns `wrote` alongside the row so the route knows whether anything
 * actually changed. The two paths that answer from what is already stored —
 * the minimum interval and an already-verified domain — must not flush the
 * tenant's cached reads, or an administrator holding the control down would
 * invalidate the whole municipality at request rate and the interval would be
 * bounding the resolver but nothing else (ADR-0004).
 */
export type VerificationResult = {
  /** The domain as it now stands. */
  readonly domain: TenantDomainRecord;
  /**
   * Whether this call changed the row — false when the answer came from the
   * minimum interval or from a domain that was already verified and nothing
   * was activated. What `revalidateTenantCache` is conditioned on.
   */
  readonly wrote: boolean;
};

export async function verifyDomain(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  id: string,
  dependencies: DomainVerificationDependencies,
): Promise<VerificationResult | null> {
  const { lookup, activate = noProviderActivation, now = () => new Date() } = dependencies;

  const domain = await findTenantCustomDomain(context, db, id);

  if (domain === null) {
    return null;
  }

  if (domain.isVerified) {
    // Verified and serving: there is nothing left for this path to do. Verified
    // but not yet serving means the provider registration is what is missing,
    // not the proof.
    return domain.isActive ? { domain, wrote: false } : activated(context, domain, activate);
  }

  if (domain.verificationToken === null) {
    // Unreachable: registration mints a token for every `CUSTOM_DOMAIN` row and
    // for nothing else (#137). Reported as ours rather than as the caller's,
    // because a custom domain with no token is a row we wrote wrong, and
    // verifying nothing against nothing would otherwise pass silently.
    throw new AppError("INTERNAL_ERROR", {
      detail: "A custom domain reached verification with no token to prove",
      logFields: { municipalityId: context.municipalityId, domainId: domain.id },
    });
  }

  const at = now();

  if (withinMinimumInterval(domain, at)) {
    return { domain, wrote: false };
  }

  const answer = await lookup(verificationRecordName(domain.hostname));
  const outcome = evaluateTxtAnswer(answer, domain.verificationToken);

  const checked = await db.transaction(async (tx) => {
    const row = await recordVerificationCheck(context, tx, domain.id, {
      // Spread from the agreement rather than stated beside the status, so the
      // column a screen reads and the columns the resolver reads cannot
      // disagree (#137's third decision, `tests/unit/domain-status-agreement`).
      ...(outcome.kind === "VERIFIED"
        ? {
            status: "VERIFIED" as const,
            ...DOMAIN_STATUS_BOOLEANS.VERIFIED,
            verifiedAt: at,
            verificationFailureReason: null,
          }
        : {
            status: "PENDING_VERIFICATION" as const,
            ...DOMAIN_STATUS_BOOLEANS.PENDING_VERIFICATION,
            verificationFailureReason: outcome.reason,
          }),
      verificationCheckedAt: at,
      // #140's forced check. True only for a domain the schedule had given up
      // on, and it is what returns that domain to the loop: the marker is
      // cleared and the attempt count restarts, so the next sweep sees a domain
      // with attempts left rather than one it has already abandoned
      // (criterion 7). A failing forced check therefore lands on
      // `PENDING_VERIFICATION` — back in the queue, not back in the give-up.
      resumesFromGiveUp: domain.verificationGivenUpAt !== null,
    });

    if (row === null) {
      // Two ways to match nothing, and both are another request having got here
      // first: the domain was removed (#141), or — on the failure path only — a
      // concurrent check proved it and this one may no longer clear the flag.
      // Neither is this check's news to report, so nothing is written and the
      // caller re-reads below rather than being told the outcome of a check
      // that did not land.
      return null;
    }

    await writeAuditLog(domainAuditContext(context), tx, {
      entityType: MUNICIPALITY_DOMAIN_ENTITY_TYPE,
      entityId: row.id,
      action:
        outcome.kind === "VERIFIED"
          ? MUNICIPALITY_DOMAIN_VERIFIED
          : MUNICIPALITY_DOMAIN_VERIFICATION_FAILED,
      // The token appears on neither side: the trail is readable by every
      // `org:audit:read` holder in the tenant (§46), and a credential does not
      // belong in it (CODING_STANDARDS 7.2).
      diff: buildAuditDiff(auditableState(domain), auditableState(row)),
    });

    return row;
  });

  // After the commit, never before: a log line saying a check passed for a
  // transaction that rolled back is an operator reading story 16's log for an
  // outcome the row never took (§84).
  await reportOutcome(domain, outcome, answer, checked !== null);

  if (checked === null) {
    // Re-read under the same predicate. A domain a concurrent check just
    // verified is still this municipality's and still answerable; only one that
    // was removed is genuinely gone, and that one answers `null` here too.
    const current = await findTenantCustomDomain(context, db, id);

    return current === null ? null : { domain: current, wrote: false };
  }

  // `wrote` is unconditional from here: this call reached the write, so the row
  // moved whatever the outcome was — a failure still advances
  // `verification_checked_at`, `verification_attempts` and the reason, which are
  // what the administrator's screen is showing. Whether #139's seam wrote *on
  // top* of that does not change the answer.
  if (outcome.kind !== "VERIFIED") {
    return { domain: checked, wrote: true };
  }

  try {
    return { domain: await activate(context, checked), wrote: true };
  } catch (cause) {
    // The activator is allowed to throw in exactly one case — #139's production
    // deployment with no provider credentials — and that throw must stay loud.
    // But the check above has already *committed* by the time it travels, so a
    // caller that simply let it past would answer §85's 500 having silently
    // moved the row, and the tenant's cached reads would still describe the one
    // before it. Wrapped rather than swallowed: the caller learns the write
    // landed, and the reason it stopped is unchanged underneath.
    throw new DomainActivationThrew(cause);
  }
}

/**
 * Hands an **already-verified**, dark row to #139's seam and reports whether it
 * changed.
 *
 * Only this path needs to ask. A check that ran wrote by definition; a press on
 * a domain that was proved by some earlier request writes only if the seam
 * does, and in this tree it never does — so without the question every such
 * press would flush the tenant's cached reads for nothing.
 *
 * Reference identity is the signal, and it is part of `DomainActivator`'s
 * stated contract rather than an inference about it: an activator that wrote
 * returns the row its `RETURNING` produced, and one that did not returns the
 * argument it was given — which is exactly what `noProviderActivation` does.
 */
async function activated(
  context: ScopedRequestContext,
  domain: TenantDomainRecord,
  activate: DomainActivator,
): Promise<VerificationResult> {
  const next = await activate(context, domain);

  return { domain: next, wrote: next !== domain };
}

/**
 * Story 16, and #138's tenth criterion: an operator reads the hostname and the
 * reason out of the log.
 *
 * At `warn` for the three answers that are the municipality's DNS to fix, and
 * at `error` for a resolver failure, which is ours: the two need different
 * attention, and an operator filtering their log for what *they* have to act on
 * would otherwise be reading every municipality's missing record too. The
 * resolver's own detail rides along on that one and on no other — it is
 * technical detail for the log and never reaches the caller
 * (CODING_STANDARDS 7.1).
 *
 * A pass is logged too, at `info`: "when did this domain start being
 * verifiable" is the other half of diagnosing a stuck onboarding, and a log
 * that records only failures cannot answer it.
 */
async function reportOutcome(
  domain: TenantDomainRecord,
  outcome: VerificationOutcome,
  answer: TxtAnswer,
  landed: boolean,
): Promise<void> {
  const logger = await requestLogger();
  const fields = {
    hostname: domain.hostname,
    municipalityId: domain.municipalityId,
    domainId: domain.id,
    recordName: verificationRecordName(domain.hostname),
  };

  if (!landed) {
    // The check ran but its write matched no row — removed, or overtaken by a
    // concurrent check. Recorded so the log accounts for the lookup that was
    // performed, and at `info` because nothing is wrong with the domain.
    logger.info("Domain verification was overtaken and not recorded", {
      ...fields,
      outcome: outcome.kind,
    });

    return;
  }

  if (outcome.kind === "VERIFIED") {
    logger.info("Domain verification passed", fields);

    return;
  }

  if (answer.kind === "LOOKUP_FAILED") {
    logger.error("Domain verification could not be performed", {
      ...fields,
      reason: outcome.reason,
      detail: answer.detail,
    });

    return;
  }

  logger.warn("Domain verification did not pass", { ...fields, reason: outcome.reason });
}
