import { and, asc, eq, isNull, sql } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import { municipalityDomains } from "@/db/schema";

/**
 * The scheduled re-check's **selection**, and the one query on
 * `municipality_domains` with no tenant to narrow it (#140, PRD §87).
 *
 * Its own file rather than a function in `./tenant-repository.ts`, because that
 * file's contract is "every function here takes a `TenantRequestContext` and
 * applies `municipality_id` itself" and this one cannot: the schedule runs
 * across every municipality at once, which is the whole point of it. Putting it
 * there would either be a lie about that file or a context invented to satisfy
 * it, and CODING_STANDARDS 1.2's rule is worth more than the tidiness of one
 * fewer module.
 *
 * **It selects, and it writes nothing, and nothing it returns is written.** The
 * sweep takes the identities and the scheduling columns from here, decides what
 * is due, and then re-reads each domain it is going to act on through
 * `findTenantCustomDomain` under the full tenant predicate — so every read the
 * transitions are built from and every write they make is tenant-scoped and
 * `CUSTOM_DOMAIN`-scoped exactly as an administrator's own press is. This query
 * is the one place in the job where a `municipality_id` predicate is absent,
 * and it is absent from a statement that cannot change a row.
 *
 * `domain_type = 'CUSTOM_DOMAIN'` is nevertheless in the predicate here too
 * (criterion 8), and it is the hazard #12's comment names rather than a
 * formality: a `PLATFORM_SUBDOMAIN` carries `is_verified: true` with a **null
 * `verified_at`**, verified by construction because the platform owns its own
 * zone, and a lifecycle job that ever selected one would be one refactor away
 * from clearing that flag on every tenant in the deployment at once. So a
 * platform subdomain is not merely skipped by this job — it is never read by
 * it.
 */

/** What the sweep needs to decide whether a domain is due, and nothing else. */
export type RecheckCandidate = {
  readonly id: string;
  readonly municipalityId: string;
  /** For the log line, so an operator reads a hostname rather than a uuid (§86). */
  readonly hostname: string;
  /**
   * Which half of the lifecycle this domain is stuck in, and therefore which
   * pair of columns bounds it: unverified is the DNS half, verified-and-dark is
   * the provider half (the ticket's first decision).
   */
  readonly isVerified: boolean;
  readonly verificationAttempts: number;
  readonly verificationCheckedAt: Date | null;
  readonly activationAttempts: number;
  readonly activationAttemptedAt: Date | null;
};

/**
 * The custom domains that are still somewhere in §87's lifecycle, across every
 * tenant.
 *
 * Three exclusions, and each is an acceptance criterion:
 *
 * - `domain_type = 'CUSTOM_DOMAIN'` — criterion 8, argued above.
 * - `NOT is_active` — a serving domain has nothing left to verify and nothing
 *   left to register. This is what stops the sweep from having an opinion about
 *   a live hostname at all.
 * - `verification_given_up_at IS NULL` — criterion 7. A domain the schedule has
 *   given up on is not retried by a later run, and it is not read by one
 *   either. A forced on-demand check is what clears the marker and returns it
 *   here (`VerificationCheck.resumesFromGiveUp`).
 *
 * The same predicate as `municipality_domains_recheck_idx`, so this is an index
 * scan over the domains mid-onboarding rather than a scan of a table that also
 * holds one row per municipality that will never be a candidate.
 *
 * Ordered oldest-attempt-first, with nulls first — a domain that has never been
 * attempted is the one an administrator is actually waiting on — and by `id`
 * after it, so a run that hits the limit is deterministic rather than dependent
 * on physical order.
 *
 * **"Oldest attempt" is per half**, which is the whole of the expression below:
 * `verification_checked_at` for a domain still proving its DNS and
 * `activation_attempted_at` for one waiting on the host, exactly the pair
 * `recheckDecision` spaces each half by. Sorting on the verification column
 * alone looks equivalent and is not: a retry on the activation half never
 * advances it, so every verified-but-dark domain keeps a timestamp frozen at
 * the moment it was proved and sorts permanently ahead of pending domains that
 * are being checked. A deployment with more such domains than `limit` would
 * fill every run with `WAIT` decisions for them and never reach a pending
 * domain at all — the queue would stop draining while reporting that it was
 * busy.
 *
 * The index's key is the verification column and this sort is an expression, so
 * the plan is an index scan for the *predicate* and a sort of the candidates it
 * returns. That is the right trade at this shape: the predicate is what makes
 * the scan small — a handful of domains mid-onboarding out of one row per
 * municipality — and sorting a handful costs nothing.
 *
 * `limit` is the caller's, and the caller is the route: a cron invocation is a
 * function invocation with a wall-clock budget (Vercel does not retry a failed
 * one), so the run is bounded here rather than by hoping the work is small.
 */
export async function listRecheckCandidates(
  db: SchemaDatabase,
  limit: number,
): Promise<RecheckCandidate[]> {
  return db
    .select({
      id: municipalityDomains.id,
      municipalityId: municipalityDomains.municipalityId,
      hostname: municipalityDomains.hostname,
      isVerified: municipalityDomains.isVerified,
      verificationAttempts: municipalityDomains.verificationAttempts,
      verificationCheckedAt: municipalityDomains.verificationCheckedAt,
      activationAttempts: municipalityDomains.activationAttempts,
      activationAttemptedAt: municipalityDomains.activationAttemptedAt,
    })
    .from(municipalityDomains)
    .where(
      and(
        eq(municipalityDomains.domainType, "CUSTOM_DOMAIN"),
        eq(municipalityDomains.isActive, false),
        isNull(municipalityDomains.verificationGivenUpAt),
        // Added when #140 and #141 were merged, and it must stay in step with
        // `municipality_domains_recheck_idx`'s own predicate or the sweep stops
        // using the index. #141's removal deactivates rather than deletes, so a
        // retired hostname's booleans are a host-refused domain's booleans —
        // verified and not serving — and the three terms above cannot tell them
        // apart. Without this one the schedule would re-prove a decommissioned
        // domain's DNS and ask the provider to serve it again, hourly, which is
        // exactly what removal exists to stop.
        isNull(municipalityDomains.removedAt),
      ),
    )
    .orderBy(
      sql`case when ${municipalityDomains.isVerified}
            then ${municipalityDomains.activationAttemptedAt}
            else ${municipalityDomains.verificationCheckedAt}
          end asc nulls first`,
      asc(municipalityDomains.id),
    )
    .limit(limit);
}
