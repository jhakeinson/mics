import { transactionalDb } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { cronRoute } from "@/lib/api/cron-route";
import { revalidateTenantCache } from "@/lib/api/tenant-cache";
import { correlationId } from "@/lib/logging/server";
import { resolveTxtRecords, recheckDomains, type RecheckTransition } from "@/modules/domains";

import { domainRegistrar } from "../../../domains/provider";

/**
 * The scheduled re-check (PRD §87; ticket #140).
 *
 * `vercel.json` invokes this hourly and `DOMAIN_RECHECK_SCHEDULE` is where that
 * expression and every backoff parameter are declared and argued;
 * `docs/runbooks/scheduled-domain-rechecks.md` is the prose, and
 * `tests/unit/domain-recheck-schedule.test.ts` holds the JSON and the constants
 * in agreement. Nothing about the schedule is decided here — this file resolves
 * the two boundaries and hands them to the run.
 *
 * **`GET`, and not because a sweep is a read.** Vercel triggers a cron job with
 * an HTTP `GET` to the production deployment URL
 * (https://vercel.com/docs/cron-jobs#how-cron-jobs-work, read 2026-09-17), so
 * the method is the scheduler's to choose and this is it. It is the one
 * mutating `GET` in the tree, which is worth naming rather than leaving to be
 * discovered: it is not cacheable and cannot be — `cronRoute` reads a request
 * header before the handler runs, which makes the route dynamic — and it is not
 * repeatable-by-accident either, because every transition inside it is bounded
 * by the backoff and the attempt count. That is also Vercel's own requirement
 * of a cron endpoint: delivery is best effort, a run can be missed *or*
 * duplicated, and the work has to be idempotent and reconciliation-based
 * (https://vercel.com/docs/cron-jobs/manage-cron-jobs#cron-job-delivery-and-idempotency).
 * A duplicated run finds every domain it just touched backed off and does
 * nothing.
 *
 * **It is written with `cronRoute`, not `apiRoute`**, and is listed in
 * `tests/unit/api-route-context.test.ts`'s `UNAUTHENTICATED_ROUTES`: there is
 * no session and no tenant hostname to resolve one from. Its authorization is
 * the `CRON_SECRET` Vercel sends on the `Authorization` header, compared in
 * constant time, and that check is in the wrapper rather than here so a handler
 * cannot be written that forgets it.
 *
 * **Both boundaries are resolved here**, at the layer that decides what talks
 * to the outside world (ADR-0002), and handed in — the same two the on-demand
 * verify route resolves, and `domainRegistrar` was put in its own file by #139
 * precisely so this route could share it. Two spellings of "which provider is
 * this deployment's" is how a cron job ends up activating domains a request
 * would have refused to.
 *
 * `transactionalDb()` rather than the pooled client: every write in the run
 * commits with its audit entry (§84, CODING_STANDARDS 4.2, 4.3), which the
 * default `neon-http` driver cannot do at all.
 */

/**
 * How long Vercel lets this invocation run, in seconds.
 *
 * A literal because Next's segment config has to be statically analysable — it
 * cannot be an imported constant — so `DOMAIN_RECHECK_MAX_DURATION_SECONDS` is
 * the authority and `tests/unit/domain-recheck-schedule.test.ts` holds this
 * equal to it, the way it holds `vercel.json` equal to the schedule.
 *
 * 300 is Vercel's default on every plan and the most a Hobby project may have;
 * Pro and Enterprise can raise it to 800
 * (https://vercel.com/docs/functions/configuring-functions/duration, read
 * 2026-09-17). Declared rather than left to the default because the run's
 * action limit is *derived from it*: an invocation killed at the deadline loses
 * its report and never logs its closing line, and Vercel does not retry one —
 * so the number that bounds the work and the number that bounds the clock have
 * to be the same number, stated somewhere.
 */
export const maxDuration = 300;

/** What a run tells its caller, which is Vercel's log and occasionally a human. */
type RecheckPayload = {
  /** ISO 8601, because a payload carries strings and not `Date`s. */
  startedAt: string;
  candidates: number;
  waiting: number;
  /** Due, and left for the next run — see `DOMAIN_RECHECK_ACTION_LIMIT`. */
  deferred: number;
  transitions: RecheckTransition[];
};

export const GET = cronRoute(async () => {
  const db = transactionalDb();

  const report = await recheckDomains(db, {
    lookup: resolveTxtRecords,
    register: await domainRegistrar(),
    // §86's id, read here and passed in — the proxy's, never minted, exactly as
    // the Clerk webhook route passes its own into the users module. (Named that
    // way round deliberately: `tests/unit/invitation-boundary.test.ts` asserts
    // that the mirror's writers are *mentioned* nowhere but that route, so a
    // comment here naming one of them fails the gate — which is the tripwire
    // working.) The proxy's matcher covers `/api/(.*)`, so a real cron
    // invocation arrives with an id already set and an inbound copy deleted
    // (CODING_STANDARDS 2.2): the scheduler cannot choose the id our trail
    // records.
    //
    // One id for the whole run, which is what an operator needs of a sweep —
    // "what did the eleven o'clock run do" spans several tenants — and taking
    // it from the request is what makes the audit rows this writes and the log
    // lines beside them join, since `requestLogger` stamps every line with the
    // same value and deliberately lets no field override it.
    correlationId: await correlationId(),
    // ADR-0004's flush, passed rather than called from inside the module: the
    // job does not talk to Next (ADR-0002). Tenant-wide, as the registration
    // and the on-demand verify are — a hostname names no section, it is where
    // the whole tenant is served.
    onChange: revalidateTenantCache,
  });

  return apiSuccess<RecheckPayload>({
    startedAt: report.startedAt.toISOString(),
    candidates: report.candidates,
    waiting: report.waiting,
    deferred: report.deferred,
    // Spread into a mutable array because the payload type says so: what a
    // response body is, is ours from here, and the report's own arrays are
    // readonly because a run's record is not a caller's to edit.
    transitions: [...report.transitions],
  });
});
