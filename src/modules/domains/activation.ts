import type { SchemaDatabase } from "@/db/client";
import { DOMAIN_STATUS_BOOLEANS } from "@/db/schema";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { requestLogger } from "@/lib/logging/server";
import { buildAuditDiff, writeAuditLog } from "@/modules/audit";

import { domainAuditContext } from "./audit-context";
import { MUNICIPALITY_DOMAIN_ENTITY_TYPE } from "./assignment";
import type { DomainRegistrar, ProviderRegistration } from "./provider";
import {
  findTenantCustomDomain,
  recordActivationAttempt,
  type TenantDomainRecord,
} from "./tenant-repository";
import { MINIMUM_VERIFICATION_INTERVAL_MS, type DomainActivator } from "./verification";

/**
 * Registering a proven hostname with the host, and turning it on (PRD §8.3,
 * §12, §87; ticket #139).
 *
 * **This is where the phase's central rule becomes true.** Before this file a
 * verified domain is verified and dark — `findTenantByHostname` requires
 * `is_verified AND is_active` and #138 writes only the first — and after it the
 * hostname *is* the tenant: the same branding, the same sign-in and the same
 * rows the platform subdomain already serves, reached at the government
 * address. Nothing in between makes it so, which is why the resolver
 * assertions in `tests/integration/domain-activation.test.ts` are the point of
 * the work rather than coverage of it.
 *
 * The provider is one injected boundary (`./provider.ts`), exactly as the DNS
 * lookup is, and this module cannot reach it: the import below is type-only, so
 * the code that decides what an answer *means* has no way to obtain one.
 * `tests/unit/domain-provider-boundary.test.ts` holds that.
 *
 * **Only `CUSTOM_DOMAIN` rows take part** (criterion 9), and the filter is in
 * the predicate of every statement rather than checked here:
 * `findTenantCustomDomain` reads under it and `recordActivationAttempt` writes
 * under it, so no platform subdomain row is read, written or re-registered by
 * this path — not even to be skipped.
 */

/** §37's event name for a hostname that started serving its municipality. */
export const MUNICIPALITY_DOMAIN_ACTIVATED = "municipality_domain.activated";

/**
 * §37's event name for a proven domain the host is not serving yet.
 *
 * A second action rather than one `municipality_domain.activation_attempted`
 * carrying the outcome, for the reason #138 gives for its own pair: a reader of
 * the trail is asking what happened, and "the domain started serving" and "the
 * host would not serve it" are two answers. It is also deliberately *not*
 * `verification_failed` — a domain here is proven, its DNS is right, and
 * telling an administrator their verification failed is how they spend a day
 * re-reading a TXT record that was never the problem.
 */
export const MUNICIPALITY_DOMAIN_ACTIVATION_FAILED = "municipality_domain.activation_failed";

/**
 * The shortest gap between two provider calls for one domain.
 *
 * **#138's number, not a second one.** `MINIMUM_VERIFICATION_INTERVAL_MS` is
 * exported precisely so the rest of the phase can state its relationship to the
 * on-demand floor rather than inventing its own, and the argument transfers
 * unchanged: "check again" is the expected way to use this feature, so the
 * control must not be the thing that drives a third party's API. If anything
 * the case is stronger here — a DNS lookup costs a UDP packet and an activation
 * costs up to three authenticated calls to Vercel against a rate limit shared
 * by every tenant on this deployment.
 *
 * Inside the window the stored result is returned and **no provider call is
 * made at all**, which the integration suite proves by asserting the registrar
 * was not called rather than by reading a column. Criterion 6's retry is
 * unaffected: it activates the domain without a second DNS lookup, which is
 * what that criterion is about, and a caller arriving inside the minute gets
 * the answer the last one recorded.
 */
export const MINIMUM_ACTIVATION_INTERVAL_MS = MINIMUM_VERIFICATION_INTERVAL_MS;

export type DomainActivationDependencies = {
  /**
   * The one provider boundary (`./provider.ts`). Required rather than defaulted
   * to the production registrar, for the reason `TxtLookup` is: a default would
   * let a caller register a hostname with a real host by omission, and the
   * route is the layer that decides what talks to the outside world (ADR-0002).
   */
  readonly register: DomainRegistrar;
  /** The clock, so the interval is drivable without waiting a minute. */
  readonly now?: () => Date;
};


/** The columns an entry in the trail is built from, before and after the attempt. */
function auditableState(domain: TenantDomainRecord) {
  return {
    status: domain.status,
    // The two columns tenant resolution reads, together. `isVerified` is
    // carried so a reader can see it did *not* move: an activation that failed
    // leaves the proof standing, which is the difference between this entry and
    // a verification failure.
    isVerified: domain.isVerified,
    isActive: domain.isActive,
    activationFailureReason: domain.activationFailureReason,
    // Carried for the reason #138's `auditableState` carries it: a forced
    // attempt on a given-up domain *clears* this column, and that is the one
    // transition here made by an administrator overriding a decision of the
    // platform's. An entry that did not show it would read as an ordinary
    // retry (#140, criterion 7).
    verificationGivenUpAt: domain.verificationGivenUpAt,
  };
}

/**
 * Whether the last attempt is recent enough to still be the answer.
 *
 * **One exception, and it is #140's**, exactly as on the verification side and
 * for the same reason: an administrator may always force one fresh attempt on a
 * domain the schedule has given up on (the ticket's second decision). It is
 * self-limiting — the exception exists only while `verification_given_up_at` is
 * set, and the attempt that takes it clears the column
 * (`ActivationAttempt.resumesFromGiveUp`) — so a held-down control gets one
 * provider call and then the ordinary floor.
 *
 * It matters here as well as there because a domain can be given up on in
 * *either* half: `ACTIVATION_ABANDONED` is a proven domain the host would not
 * serve, and a press on one of those reaches this function without a DNS lookup
 * having happened at all (`verifyDomain` hands an already-verified row straight
 * to the activator). Without the exception that press would answer from a
 * stored result and the domain could never re-enter the loop.
 */
function withinMinimumInterval(domain: TenantDomainRecord, at: Date): boolean {
  if (domain.verificationGivenUpAt !== null) {
    return false;
  }

  return (
    domain.activationAttemptedAt !== null &&
    at.getTime() - domain.activationAttemptedAt.getTime() < MINIMUM_ACTIVATION_INTERVAL_MS
  );
}

/**
 * What the row should say, given what the provider answered.
 *
 * Pure, and the whole of #139's three-outcomes decision in one place. The
 * status and the two booleans are spread from `DOMAIN_STATUS_BOOLEANS` rather
 * than stated beside each other, so the column a screen reads and the columns
 * the resolver reads cannot be written out of agreement (#137's third decision,
 * `tests/unit/domain-status-agreement.test.ts`).
 *
 * A success clears the failure columns rather than leaving them: a serving
 * domain still carrying "the host could not be reached" is a screen telling an
 * administrator to act on something already fixed.
 *
 * An outage writes no `detail` and **leaves any record the provider previously
 * demanded standing**. Its detail names *our* failure to reach a third party
 * and belongs in the log, never in a column somebody is shown
 * (CODING_STANDARDS 7.1); a rejection's does the opposite, because it is the
 * provider's own words about the municipality's own hostname and is the
 * instruction they have to act on (criterion 7). The records are carried rather
 * than cleared for the same reason read the other way: not reaching the host
 * says nothing about what it demands, and an instruction is only superseded by
 * an answer.
 */
function attemptFrom(
  previous: TenantDomainRecord,
  outcome: ProviderRegistration,
  at: Date,
) {
  if (outcome.kind === "REGISTERED") {
    return {
      status: "ACTIVE" as const,
      ...DOMAIN_STATUS_BOOLEANS.ACTIVE,
      activationAttemptedAt: at,
      activationFailureReason: null,
      activationFailureDetail: null,
      activationRequiredRecords: null,
    };
  }

  // Proven and not serving, which is what `VERIFIED` means. No fourth status:
  // the enum has one value per reachable pair of the booleans the resolver
  // reads, and a rejected domain's pair is a verified domain's. Which of the
  // three ways it failed is `activation_failure_reason`'s to say.
  const dark = {
    status: "VERIFIED" as const,
    ...DOMAIN_STATUS_BOOLEANS.VERIFIED,
    activationAttemptedAt: at,
  };

  if (outcome.kind === "UNAVAILABLE") {
    return {
      ...dark,
      activationFailureReason: "PROVIDER_UNAVAILABLE" as const,
      // No detail: an outage's names *our* failure to reach a third party and
      // belongs in the log, never in a column somebody is shown
      // (CODING_STANDARDS 7.1). It would also be attached to a reason it does
      // not explain, since the reason below is no longer a refusal.
      activationFailureDetail: null,
      // **Carried over rather than cleared.** An outage is the absence of an
      // answer, so it is not news about what the provider demands: a domain
      // that was last told to publish a `_vercel` challenge still has to
      // publish it, and blanking the list because we could not reach the host
      // this time would retract an instruction the administrator is midway
      // through following — leaving their screen with a failure and nothing to
      // do about it. Only an answer replaces it.
      activationRequiredRecords: previous.activationRequiredRecords,
    };
  }

  return {
    ...dark,
    activationFailureReason: outcome.reason,
    // The provider's own words, which are the caller's to see: this one is a
    // fact about the municipality's own hostname, and a code with no
    // instruction is what leaves an administrator on the phone to us.
    activationFailureDetail: outcome.detail,
    // Copied rather than stored by reference: what goes into the column is
    // ours from here, and `ProviderRegistration.records` is readonly because
    // the boundary's answer is not a caller's to edit.
    //
    // An answer that demands nothing clears the column — the previous demand
    // has been superseded by one that named no record.
    activationRequiredRecords: outcome.records.length > 0 ? [...outcome.records] : null,
  };
}

/**
 * Registers one verified custom domain with the host and records what happened.
 *
 * **#140 calls this directly, and this is the named function its docblock was
 * promised.** The scheduled re-check reaches the provider call *alone*: nothing
 * here looks anything up in DNS, and nothing here can — the module has no
 * resolver and no way to acquire one. That is criterion 6's second half, and it
 * is a property of the call graph rather than of a flag: a domain left verified
 * and dark by a failed provider call is retried without re-proving a zone whose
 * proof is already stored and still true.
 *
 * Takes the domain it is to act on rather than an id, because both callers have
 * already read it — #138's verify reads it to decide whether to look anything
 * up, and #140's sweep reads a batch of them — and a second read would be a
 * second chance for the two to disagree about which row this is.
 *
 * The order:
 *
 * 0. A row that is not a verified custom domain is returned untouched and the
 *    provider is not asked — criterion 9, and the half a repository predicate
 *    cannot enforce. See the comment on the guard.
 * 1. A domain already serving has nothing to register. Return it **unchanged**.
 * 2. Inside the minimum interval, return the stored result — no provider call.
 *    Unless the schedule has given up on this domain, which is #140's one
 *    forced attempt (`withinMinimumInterval`).
 * 3. Ask the provider, outside any transaction: a third party's latency must
 *    never be the length of a database transaction, which on this path would
 *    hold a row lock for up to `REQUEST_TIMEOUT_MS` against every other caller
 *    (§84).
 * 4. Write the outcome and its audit entry in one transaction (§84,
 *    CODING_STANDARDS 4.2).
 *
 * **Returns the row it was given when it wrote nothing, and the row its
 * `RETURNING` produced when it wrote** — `DomainActivator`'s stated contract,
 * which `verifyDomain` reads by reference identity to decide whether the
 * tenant's cached reads need flushing (ADR-0004). An implementation that
 * rebuilt an unchanged record would flush the whole tenant on every press.
 *
 * It does not catch what the registrar throws. The boundary's contract is that
 * it does not throw, and the one case that breaks it deliberately — production
 * with no credentials — is criterion 2's loud failure and must stay loud
 * (`selectDomainRegistrar`). The DNS proof has already committed by then, so
 * nothing is lost but the activation.
 */
export async function activateVerifiedDomain(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  domain: TenantDomainRecord,
  dependencies: DomainActivationDependencies,
): Promise<TenantDomainRecord> {
  const { register, now = () => new Date() } = dependencies;

  // Criterion 9, stated here as well as in the repository's predicate, because
  // the two protect different things. The predicate stops a *write* landing on
  // a platform subdomain; this stops the provider being **asked about one** —
  // which the predicate cannot, since by then the call has been made. Nothing
  // on the verify path can reach this branch (`findTenantCustomDomain` filters
  // the read), but this function is #140's entry point and takes a row it did
  // not read itself, so "no platform subdomain row is re-registered by this
  // path" is a property of the function rather than of its callers.
  //
  // The unverified case is the same argument: a domain whose DNS we have not
  // proved must not be offered to the host under this municipality's name, and
  // a row that arrived unverified is one a concurrent check moved or a caller
  // selected wrongly. Both return the row untouched, which is `DomainActivator`'s
  // "wrote nothing" signal.
  //
  // **And a removed one** (#141). A retired address keeps its proof, so
  // `is_verified` alone still matches it — and this path's whole purpose is to
  // hand a hostname to the host, which is precisely what a removal has just
  // asked the host to stop doing. `recordActivationAttempt` would match nothing
  // and the row would stay removed, which is not the protection it looks like:
  // the call would already have been made, and `activation_attempted_at` would
  // never advance, so nothing would throttle the next one either.
  if (domain.domainType !== "CUSTOM_DOMAIN" || !domain.isVerified || domain.removedAt !== null) {
    return domain;
  }

  if (domain.isActive) {
    return domain;
  }

  const at = now();

  if (withinMinimumInterval(domain, at)) {
    return domain;
  }

  const outcome = await register(domain.hostname);

  const written = await db.transaction(async (tx) => {
    const row = await recordActivationAttempt(
      context,
      tx,
      domain.id,
      {
        ...attemptFrom(domain, outcome, at),
        // #140's forced attempt, and the activation half of what
        // `recordVerificationCheck` does with the same flag: the give-up marker
        // is cleared and the attempt count restarts, so the next sweep sees a
        // domain with attempts left rather than one it has abandoned. A forced
        // attempt that fails therefore lands on `VERIFIED` — back in the queue,
        // not back in the give-up.
        resumesFromGiveUp: domain.verificationGivenUpAt !== null,
      },
    );

    if (row === null) {
      // Matched nothing: the domain was removed (#141), or a concurrent check
      // un-verified it underneath this attempt. Neither is this attempt's news,
      // so nothing is written and the caller re-reads below.
      return null;
    }

    await writeAuditLog(domainAuditContext(context), tx, {
      entityType: MUNICIPALITY_DOMAIN_ENTITY_TYPE,
      entityId: row.id,
      action:
        outcome.kind === "REGISTERED"
          ? MUNICIPALITY_DOMAIN_ACTIVATED
          : MUNICIPALITY_DOMAIN_ACTIVATION_FAILED,
      diff: buildAuditDiff(auditableState(domain), auditableState(row)),
    });

    return row;
  });

  // After the commit, never before: a line saying a hostname went live for a
  // transaction that rolled back is an operator reading story 16's log for a
  // state the row never took (§84).
  await reportOutcome(domain, outcome, written !== null);

  if (written !== null) {
    return written;
  }

  // Re-read under the same predicate. A domain another request just changed is
  // still this municipality's and still answerable; one that was removed
  // answers `null` here too, and the row we were handed is then the most
  // truthful thing left to return — the caller's own read of it.
  return (await findTenantCustomDomain(context, db, domain.id)) ?? domain;
}

/**
 * #138's `DomainActivator` seam, filled (#139).
 *
 * A factory rather than the function itself, because `DomainActivator` is
 * `(context, domain)` — it deliberately carries no database and no
 * collaborators, so that `verifyDomain` cannot reach past it — and the route is
 * where both are resolved (ADR-0002).
 */
export function providerActivation(
  db: SchemaDatabase,
  dependencies: DomainActivationDependencies,
): DomainActivator {
  return (context, domain) => activateVerifiedDomain(context, db, domain, dependencies);
}

/**
 * Story 16's half: an operator reads the hostname and the host's answer out of
 * the log.
 *
 * At `error` for an outage, because that one is *ours* — a third party we
 * cannot reach, with the detail that names why, which reaches the log and never
 * the caller (CODING_STANDARDS 7.1). At `warn` for a rejection, which is the
 * municipality's zone or account to fix and which an operator filtering for
 * their own work should not have to read past. And at `info` for a success,
 * because "when did this hostname start serving" is the other half of
 * diagnosing an onboarding, and a log that records only failures cannot answer
 * it.
 */
async function reportOutcome(
  domain: TenantDomainRecord,
  outcome: ProviderRegistration,
  landed: boolean,
): Promise<void> {
  const logger = await requestLogger();
  const fields = {
    hostname: domain.hostname,
    municipalityId: domain.municipalityId,
    domainId: domain.id,
  };

  if (!landed) {
    logger.info("Domain activation was overtaken and not recorded", {
      ...fields,
      outcome: outcome.kind,
    });

    return;
  }

  if (outcome.kind === "REGISTERED") {
    logger.info("Domain activated and now serving its municipality", fields);

    return;
  }

  if (outcome.kind === "UNAVAILABLE") {
    logger.error("Domain activation could not be performed", {
      ...fields,
      reason: "PROVIDER_UNAVAILABLE",
      errorCategory: "provider",
    });

    return;
  }

  logger.warn("The hosting provider refused to serve a verified domain", {
    ...fields,
    reason: outcome.reason,
    errorCategory: "provider",
  });
}
