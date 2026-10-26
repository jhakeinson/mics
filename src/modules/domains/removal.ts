import type { SchemaDatabase } from "@/db/client";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { requestLogger } from "@/lib/logging/server";
import { buildAuditDiff, writeAuditLog } from "@/modules/audit";

import { MUNICIPALITY_DOMAIN_ENTITY_TYPE } from "./assignment";
import { domainAuditContext } from "./audit-context";
import type { DomainReleaser } from "./provider";
import { removeTenantDomain, type TenantDomainRecord } from "./tenant-repository";

/**
 * Retiring an address a municipality no longer uses (PRD §12, §87; ticket
 * #141, stories 9–12).
 *
 * **Removal deactivates; it never deletes.** A change of address is a thing an
 * auditor reads afterwards, so the row stays and its audit history stays with
 * it (criterion 10) — and the history stays *legible*, because an entry names
 * its hostname by resolving `entity_id` against the row that would otherwise be
 * gone. There is no delete path in this module and there is not meant to be
 * one; CODING_STANDARDS 4.5 says the same thing about archived residents.
 *
 * **The order is the ticket's second decision and is not an implementation
 * detail.** The row is deactivated and *committed* first, so the hostname stops
 * resolving before the provider is asked anything (criterion 8); only then is
 * the provider asked to release it, and a failure there is logged and leaves
 * the row deactivated (criterion 9). Read the other way round — provider first,
 * row second — a Vercel outage would block a municipality from retiring their
 * own address, and a municipality that wants an address gone is not something a
 * third party gets a vote on. It also means the window in which MICS and the
 * provider disagree is one where MICS is serving *less* than the provider
 * thinks, which is the safe direction: the hostname 404s either way.
 *
 * **A removed hostname cannot be re-registered through MICS, and that is a
 * known limitation rather than a decision (#143).** The row is retained
 * deliberately — criterion 10 — and `municipality_domains.hostname` is `UNIQUE`
 * across the whole table (§12, §60), so a municipality that retires an address
 * by mistake meets `insertTenantDomain`'s conflict when they try to claim it
 * again: the same deliberately holder-less `CONFLICT` they would meet if
 * another tenant held it, because the refusal names nobody and nothing looks
 * (`domainConflict`). There is no tenant-side or platform-side path back, and
 * the repair today is an operator's, in SQL.
 *
 * #141 did not decide this and no criterion asks for it — the ticket's "the
 * hostname is freed for re-registration once the call succeeds" is about the
 * *provider*, in the paragraph about the detach. #143 is where reviving a
 * municipality's own removed row is designed, and
 * `tests/integration/domain-removal.test.ts` pins today's behaviour with a test
 * that says so. Two things that look like fixes are not: loosening
 * `UNIQUE(hostname)` trades the phase's central guarantee for an ergonomics
 * problem, and special-casing the refusal for a self-owned removed row starts
 * the refusal branching on who holds a hostname, which is the disclosure
 * `domainConflict` exists to prevent.
 *
 * What the hostname does after removal is the resolver's existing behaviour and
 * nothing new: `findTenantByHostname` requires `is_active AND is_verified`, so
 * a request on a removed hostname meets the same neutral `UNKNOWN_HOSTNAME` an
 * address belonging to nobody meets — no redirect, no page saying the
 * municipality moved, nothing disclosing that the address ever existed (§15,
 * CODING_STANDARDS 7.2). Criterion 11 falls out of the same place: the
 * municipality's platform subdomain is a different row, untouched by this, and
 * it keeps resolving whether or not the removed domain was the primary.
 */

/** §37's event name for an address a municipality retired. */
export const MUNICIPALITY_DOMAIN_REMOVED = "municipality_domain.removed";

/**
 * The columns an entry in the trail is built from, before and after.
 *
 * The hostname is not among them, for the reason `primary.ts`'s counterpart
 * gives: `entity_id`'s subject resolution names it, on this entry and on every
 * earlier one about the same address.
 *
 * `isPrimary` is carried because a removal can move it — a municipality
 * removing its canonical address is left with none — and that is the part of
 * the change a reader is least likely to expect. `isVerified` is carried to
 * show it did *not* move: the DNS proof stands, and the entry should not read
 * as though the municipality's zone stopped being theirs.
 */
function auditableState(domain: TenantDomainRecord) {
  return {
    status: domain.status,
    isPrimary: domain.isPrimary,
    isVerified: domain.isVerified,
    isActive: domain.isActive,
    removedAt: domain.removedAt,
  };
}

export type DomainRemovalDependencies = {
  /**
   * The provider boundary's release half (`./provider.ts`). Required rather
   * than defaulted, for the reason `DomainActivationDependencies.register` is:
   * a default would let a caller detach a hostname from a real Vercel project
   * by omission, and the route is the layer that decides what talks to the
   * outside world (ADR-0002). It is also what lets a test assert the *ordering*
   * — the releaser it passes in can read the database and find the row already
   * deactivated, which is criterion 8 stated as an executable fact rather than
   * as a comment about statement order.
   */
  readonly release: DomainReleaser;
  /** The clock, so `removed_at` is assertable without reading the wall. */
  readonly now?: () => Date;
};

/**
 * Removes one of this municipality's custom domains.
 *
 * 1. One transaction: read the row under a lock, deactivate it, clear the
 *    primary flag, stamp `removed_at`, and write the audit entry beside it
 *    (§84, CODING_STANDARDS 4.2). The read is inside rather than before, so the
 *    status this writes and the booleans beneath it describe one moment — see
 *    `removeTenantDomain`. **It commits before step 2 runs** — that is
 *    criterion 8.
 * 2. Ask the provider to release the hostname, outside any transaction. A third
 *    party's latency is never the length of a database transaction (§84), and
 *    here it must not even be the length of one that has not committed.
 * 3. Log the outcome. A refusal or an outage is the operator's to reconcile
 *    (story 16) and changes nothing the caller is told: the address is gone
 *    from MICS either way, which is what they asked for.
 *
 * `null` for an id that exists nowhere, one belonging to another municipality,
 * one naming a platform subdomain, and one already removed — the same neutral
 * refusal, all four settled by one predicate in one statement
 * (`missingDomain`, §15, CODING_STANDARDS 7.2). **A platform subdomain cannot
 * be removed through this at all**, which is deliberate rather than an omission
 * of scope: it is the address §21.4 gave the municipality and the one criterion
 * 11 requires still resolving afterwards, so a tenant-side control that could
 * take it down would be a municipality able to make itself unreachable.
 *
 * It does not catch what the releaser throws, because the boundary's contract
 * is that it does not throw (`DomainReleaser`) — and by then the removal has
 * committed, so a throw would report a 500 for an address that is already gone.
 * `selectDomainReleaser` is where that contract is kept: unlike its registering
 * counterpart it has no production refusal, for exactly this reason.
 */
export async function removeDomain(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  id: string,
  dependencies: DomainRemovalDependencies,
): Promise<TenantDomainRecord | null> {
  const { release, now = () => new Date() } = dependencies;

  const removed = await db.transaction(async (tx) => {
    const written = await removeTenantDomain(context, tx, id, { removedAt: now() });

    if (written === null) {
      // Not this municipality's, a platform subdomain, or already removed — and
      // a concurrent removal that committed first lands here too. Nothing is
      // written, nothing is audited twice, and the caller answers the same
      // refusal: the address is gone, which is the state that was asked for.
      return null;
    }

    const { previous, removed: row } = written;

    await writeAuditLog(domainAuditContext(context), tx, {
      entityType: MUNICIPALITY_DOMAIN_ENTITY_TYPE,
      entityId: row.id,
      action: MUNICIPALITY_DOMAIN_REMOVED,
      diff: buildAuditDiff(auditableState(previous), auditableState(row)),
    });

    return row;
  });

  if (removed === null) {
    return null;
  }

  // After the commit, never before. The hostname has stopped resolving by the
  // time this line runs, which is the whole of criterion 8 — and it is why the
  // call below cannot be moved inside the transaction for tidiness.
  await releaseFromProvider(removed, release);

  return removed;
}

/**
 * Story 16's half of a removal: an operator can read out of the log whether the
 * hostname is still attached to the hosting project.
 *
 * **It never throws and never changes what the caller is told.** Criterion 9 is
 * that a provider failure leaves the row deactivated rather than failing the
 * removal, and the row is already deactivated and committed — so the only thing
 * left to do with a failure is record it for the person who can act on it. That
 * person is an operator reconciling MICS against Vercel, not the municipal
 * administrator who asked for the address to go: the detail names our dealings
 * with a third party and stays out of the response (CODING_STANDARDS 7.1).
 *
 * At `error` rather than `warn`, unlike an activation's rejection. A domain
 * left attached to the project is a hostname the provider may still serve from
 * a stale alias and a name no other project can claim, and nothing retries it —
 * there is no sweep for releases the way #140 sweeps activations, because a
 * removal has already given the municipality what they asked for and has no
 * state left to move. A line an operator's filter catches is the only thing
 * standing between that and a hostname nobody remembers holding.
 */
async function releaseFromProvider(
  domain: TenantDomainRecord,
  release: DomainReleaser,
): Promise<void> {
  const outcome = await release(domain.hostname);
  const logger = await requestLogger();
  const fields = {
    hostname: domain.hostname,
    municipalityId: domain.municipalityId,
    domainId: domain.id,
  };

  if (outcome.kind === "RELEASED") {
    logger.info("Domain removed and released by the hosting provider", fields);

    return;
  }

  logger.error("Domain removed, but the hosting provider still holds it", {
    ...fields,
    errorCategory: "provider",
    // Named so the line says what to do rather than only what happened: the
    // row is correct and the reconciliation is at the provider.
    remediation: "Detach the hostname from the hosting project by hand",
  });
}
