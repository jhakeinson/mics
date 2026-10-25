import type { SchemaDatabase } from "@/db/client";
import { DOMAIN_STATUS_BOOLEANS } from "@/db/schema";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import type { Logger } from "@/lib/logging/logger";
import { requestLogger } from "@/lib/logging/server";
import { buildAuditDiff, writeAuditLog } from "@/modules/audit";

import { activateVerifiedDomain } from "./activation";
import { MUNICIPALITY_DOMAIN_ENTITY_TYPE } from "./assignment";
import { domainAuditContext, scheduledRecheckContext } from "./audit-context";
import type { TxtLookup } from "./dns";
import type { DomainRegistrar } from "./provider";
import { listRecheckCandidates, type RecheckCandidate } from "./recheck-repository";
import {
  findTenantCustomDomain,
  recordGiveUp,
  type TenantDomainRecord,
} from "./tenant-repository";
import {
  verifyDomain,
  DomainActivationThrew,
  MINIMUM_VERIFICATION_INTERVAL_MS,
} from "./verification";

/**
 * The re-check that runs on its own, backs off, and gives up visibly (PRD §87;
 * ticket #140).
 *
 * **A domain whose DNS lands overnight becomes active without anyone
 * watching.** That is the whole of what this file is for: #138 made the check
 * available on demand and #139 made a proven domain start serving, and both
 * need somebody at a keyboard. A municipality's IT team publishes a TXT record
 * at four in the afternoon, their provider's TTL expires at eleven at night,
 * and nobody presses anything — so the platform presses it.
 *
 * **It re-implements nothing.** Criterion 3 asks for "the same code the
 * on-demand path uses" and it is the same two functions: `verifyDomain` for a
 * domain that still has to prove its DNS, and `activateVerifiedDomain` for one
 * that has proved it and is waiting on the host. The second is called
 * *directly*, which is criterion 4 — the provider retry takes no further DNS
 * lookup, and that is a property of the call graph rather than of a flag, since
 * `./activation.ts` has no resolver and no way to acquire one.
 *
 * What is genuinely new here is three things and they are all *scheduling*:
 * which domains are due (`recheckDecision`), how far apart their attempts are
 * (`domainRecheckBackoffMs`), and when to stop (`DOMAIN_RECHECK_MAX_ATTEMPTS`).
 * Every parameter is exported and commented below, because criterion 2 asks for
 * them "where a reader can find them" and `vercel.json` takes no comments —
 * `docs/runbooks/scheduled-domain-rechecks.md` is the prose version and
 * `tests/unit/domain-recheck-schedule.test.ts` holds the two in agreement.
 *
 * **The hazard, and it is the worst in the phase.** A `PLATFORM_SUBDOMAIN`
 * carries `is_verified: true` with a **null `verified_at`** — verified by
 * construction, because the platform answers for its own root domain — so a job
 * that read that null as "never verified" would clear the flag on every
 * platform subdomain in the deployment at once, and every tenant would serve a
 * neutral 404 that reads like a resolver bug. `domain_type = 'CUSTOM_DOMAIN'`
 * is therefore in the predicate of the selection (`./recheck-repository.ts`),
 * of every read (`findTenantCustomDomain`) and of every write
 * (`recordVerificationCheck`, `recordActivationAttempt`, `recordGiveUp`) — so a
 * platform subdomain is not skipped by this job, it is never read by it.
 * `tests/integration/domain-recheck.test.ts` asserts a platform row is
 * byte-identical after a run and still resolves its tenant.
 *
 * **Nothing here has an actor**, which is §46's actor-less entry and the first
 * one in this tree. `scheduledRecheckContext` is where that choice is argued.
 */

/* -------------------------------------------------------------------------
 * The schedule, and the backoff it implies (criterion 2)
 * ---------------------------------------------------------------------- */

/**
 * How often the sweep runs, as the cron expression `vercel.json` declares.
 *
 * Hourly, on the hour, in UTC — Vercel's cron timezone is always UTC and is not
 * configurable
 * (https://vercel.com/docs/cron-jobs#cron-expression-limitations). Hourly
 * because the first backoff step is an hour: a sweep more frequent than the
 * shortest wait would wake up, find nothing due, and cost an invocation, and
 * one less frequent would make the backoff table below a lie in its own first
 * row.
 *
 * **It requires a Pro plan or above.** Vercel's Hobby plan runs a cron job
 * *once per day* and an expression more frequent than that **fails the
 * deployment** rather than being throttled
 * (https://vercel.com/docs/cron-jobs/manage-cron-jobs#cron-jobs-accuracy). On
 * Hobby this has to become a daily expression and the backoff steps below
 * should be widened to match, or every step under a day collapses into "once
 * tomorrow". Stated here because the failure mode is a deployment that will not
 * build, and the reason is in neither the error nor the JSON.
 *
 * Exported so `tests/unit/domain-recheck-schedule.test.ts` can assert that the
 * checked-in `vercel.json` still says this. JSON carries no comment that could
 * point a reader back here, so a test does it instead: the two cannot drift
 * without the gate failing.
 */
export const DOMAIN_RECHECK_SCHEDULE = "0 * * * *";

/** The path `vercel.json` invokes, held beside the expression for the same reason. */
export const DOMAIN_RECHECK_PATH = "/api/cron/domains/recheck";

/**
 * The wall-clock budget one invocation has, in seconds — the route's
 * `maxDuration`, and the number every bound below is derived from.
 *
 * 300, which is Vercel's default for a function on every plan and the most a
 * Hobby project can have; Pro and Enterprise may raise it to 800
 * (https://vercel.com/docs/functions/configuring-functions/duration, read
 * 2026-09-17). Stated here rather than left implicit because Vercel **does not
 * retry a failed invocation**
 * (https://vercel.com/docs/cron-jobs/manage-cron-jobs#cron-job-error-handling):
 * a run killed at the deadline loses its report and never logs its closing
 * line, which for a job nobody is watching reads as a run that did nothing.
 *
 * The route restates it as a literal, because Next's segment config has to be
 * statically analysable; `tests/unit/domain-recheck-schedule.test.ts` holds the
 * two in agreement, the way it holds `vercel.json` and the schedule.
 */
export const DOMAIN_RECHECK_MAX_DURATION_SECONDS = 300;

/**
 * The longest one domain's turn can take, from the two boundaries' own
 * timeouts.
 *
 * A DNS lookup is `RESOLVER_TIMEOUT_MS` (3s) × `RESOLVER_TRIES` (2), and a
 * provider registration is up to three sequential authenticated calls at
 * `REQUEST_TIMEOUT_MS` (8s) each — so six and twenty-four seconds, and a
 * verify that passes pays both. Thirty seconds is that sum.
 *
 * Deliberately the *worst* case rather than a realistic one. The realistic case
 * is a few hundred milliseconds, and sizing a batch by it would mean the run
 * fits comfortably every day except the one where a resolver and a host are
 * both timing out — which is precisely the day the schedule exists for.
 */
export const DOMAIN_RECHECK_WORST_CASE_MS = 30_000;

/**
 * How many domains one run will **act on**.
 *
 * Derived, not chosen: the invocation's budget divided by what one domain can
 * cost at worst, so a run cannot be killed at its deadline halfway through the
 * queue however badly DNS and the host are behaving. Ten, at today's numbers.
 *
 * It bounds *transitions*, not rows read, and the distinction is the point. A
 * backed-off candidate costs a comparison and no I/O, so counting it against
 * this would let a handful of waiting domains fill every run and starve the
 * ones that are actually due — the same starvation the candidate ordering
 * avoids, arriving by the other door. A run therefore reads its whole queue,
 * skips what is not due for free, and stops after ten real attempts.
 *
 * A backlog larger than this drains over successive hours, in the oldest-first
 * order `listRecheckCandidates` returns, and the report says how many were
 * deferred so an operator can see it happening.
 */
export const DOMAIN_RECHECK_ACTION_LIMIT = Math.floor(
  (DOMAIN_RECHECK_MAX_DURATION_SECONDS * 1_000) / DOMAIN_RECHECK_WORST_CASE_MS,
);

/**
 * How many rows the selection returns.
 *
 * Far above the action limit, because reading a candidate is one row from a
 * partial index and deciding it is a subtraction — the cost this bounds is a
 * pathological result set, not the run. It exists so that a deployment whose
 * queue has somehow grown to thousands does not load all of them to act on ten.
 *
 * Five hundred is generous against the real shape of the work: a candidate is a
 * custom domain mid-onboarding, and a municipality publishes one or two
 * addresses in its lifetime.
 */
export const DOMAIN_RECHECK_CANDIDATE_LIMIT = 500;

/**
 * How many attempts a domain gets before the schedule stops (criteria 5, 6).
 *
 * Counted per *half* of the lifecycle and against the column that half owns:
 * `verification_attempts` for the DNS proof, `activation_attempts` for the
 * provider registration. A domain that proves its DNS on the ninth attempt
 * therefore arrives at the host with a full budget rather than one attempt
 * left, which is right — the two failures have nothing to do with each other,
 * and #139 is emphatic that telling an administrator their verification failed
 * when the host refused is how they lose a day.
 *
 * Ten, which with the backoff below is about five and a half days of trying.
 * That is the number because it is the shape of the real problem: a DNS change
 * an institution's IT team has to raise a ticket for lands inside a working
 * week, and a change that has not landed in a working week is not going to land
 * because we asked an eleventh time. It is a deliberately *visible* give-up
 * rather than a long one — the state says so, and one press returns the domain
 * to the loop (criterion 7).
 *
 * **Every attempt counts, including an administrator's own presses.** #138's
 * counter has always counted them and its docblock says #140 reads it, so a
 * municipality that pressed "check again" ten times in ten minutes is given up
 * on by the next sweep. That is the honest reading — the platform has checked
 * ten times and never found the record — and the forced check is the way back.
 */
export const DOMAIN_RECHECK_MAX_ATTEMPTS = 10;

/**
 * The wait after the first failed attempt, and the unit the rest are multiples
 * of.
 *
 * One hour. It is deliberately *far* above
 * `MINIMUM_VERIFICATION_INTERVAL_MS` — #138's sixty-second on-demand floor —
 * because the two guard different things. That floor stops a human holding a
 * button down from driving the resolver; this one stops the platform from
 * driving it on behalf of a municipality that is not watching, which is a cost
 * nobody is choosing to pay. An hour is also the floor of what a DNS change can
 * realistically clear in: a provider's zone TTL is usually longer.
 *
 * Stated as a multiple of #138's constant rather than as a bare number, so the
 * relationship is in the code and not only in this paragraph. #138's decision
 * is that there is one mechanism and one pair of columns; this is that
 * mechanism's scheduled end, not a second one.
 */
export const DOMAIN_RECHECK_BACKOFF_BASE_MS = 60 * MINIMUM_VERIFICATION_INTERVAL_MS;

/**
 * What each successive wait is multiplied by.
 *
 * Two, the ordinary exponential. Its job is that a domain nobody is fixing
 * costs a shrinking amount of attention rather than a constant one: the tenth
 * attempt on a dead onboarding must not cost what the first did, or a
 * deployment's resolver and its host's rate limit are spent on domains that
 * will never verify.
 */
export const DOMAIN_RECHECK_BACKOFF_FACTOR = 2;

/**
 * The longest a wait grows to.
 *
 * A day. Without a ceiling the ninth wait would be eleven days and the tenth
 * twenty-two, so `DOMAIN_RECHECK_MAX_ATTEMPTS` would bound the attempts but not
 * the *calendar*: a domain would sit in `PENDING_VERIFICATION` for two months
 * before anybody was told nothing more was going to happen. Capping at a day
 * makes the give-up land inside a week, which is what makes it a diagnosis
 * rather than a disappearance.
 *
 * The resulting table, which is the one a reader wants:
 *
 * | after attempt | next attempt in | cumulative |
 * | --- | --- | --- |
 * | 1 | 1h | 1h |
 * | 2 | 2h | 3h |
 * | 3 | 4h | 7h |
 * | 4 | 8h | 15h |
 * | 5 | 16h | 31h |
 * | 6 | 24h | 55h |
 * | 7 | 24h | 79h |
 * | 8 | 24h | 103h |
 * | 9 | 24h | 127h |
 * | 10 | — | given up on |
 */
export const DOMAIN_RECHECK_BACKOFF_CEILING_MS = 24 * 60 * 60 * 1_000;

/**
 * How long after its `attempts`-th failure a domain is due again — the pure
 * half of the schedule, and the one unit tests drive directly.
 *
 * Zero for a domain that has never been attempted, which is not a special case
 * but the same formula read honestly: there is nothing to wait *after*. In
 * practice such a row also has a null timestamp, and `recheckDecision` treats
 * that as due on its own.
 */
export function domainRecheckBackoffMs(attempts: number): number {
  if (attempts <= 0) {
    return 0;
  }

  return Math.min(
    DOMAIN_RECHECK_BACKOFF_BASE_MS * DOMAIN_RECHECK_BACKOFF_FACTOR ** (attempts - 1),
    DOMAIN_RECHECK_BACKOFF_CEILING_MS,
  );
}

/* -------------------------------------------------------------------------
 * What a run decides (criterion 5)
 * ---------------------------------------------------------------------- */

/**
 * Which half of §87's lifecycle a candidate is stuck in.
 *
 * The distinction the ticket's first decision rests on, and the reason the two
 * are counted and spaced separately: a `VERIFICATION` domain has not proved its
 * DNS and a lookup is the only thing that can move it, while an `ACTIVATION`
 * domain has proved it and needs the host to agree — so re-proving DNS for the
 * second would be spending a lookup to learn something already stored and still
 * true.
 */
export type RecheckHalf = "VERIFICATION" | "ACTIVATION";

export type RecheckDecision =
  /** Due, and the DNS check is what runs — which may then activate it. */
  | { readonly action: "VERIFY"; readonly half: "VERIFICATION" }
  /** Due, and the provider call runs **alone** — no second DNS lookup. */
  | { readonly action: "ACTIVATE"; readonly half: "ACTIVATION" }
  /** Out of attempts. The give-up is written and the domain leaves the loop. */
  | { readonly action: "GIVE_UP"; readonly half: RecheckHalf }
  /** Backed off: attempted recently enough that this run leaves it alone. */
  | { readonly action: "WAIT"; readonly half: RecheckHalf; readonly dueAt: Date };

/**
 * What a run should do with one candidate, decided from the attempt count and
 * the last-attempt timestamp and from nothing else (criterion 5).
 *
 * Pure, and deliberately so: "is this domain due" is the one piece of
 * scheduling logic that has to be right for the job not to hammer a resolver,
 * and it is testable at every boundary without a database, a clock or a DNS
 * answer.
 *
 * The half is read off `is_verified` rather than off `status`, because the two
 * booleans are what everything else in the phase decides on and `status`
 * describes them (#137's third decision). A candidate is never active — the
 * selection excludes it — so unverified is the DNS half and verified is the
 * provider's.
 *
 * The order is what makes the bound a bound: **exhaustion is checked before the
 * backoff**. A domain out of attempts is given up on *now* rather than at the
 * moment its last wait expires, which matters because the tenth wait is a day
 * long: checking the other way round would leave a dead onboarding reading as
 * merely pending for a further twenty-four hours.
 */
export function recheckDecision(candidate: RecheckCandidate, at: Date): RecheckDecision {
  const half: RecheckHalf = candidate.isVerified ? "ACTIVATION" : "VERIFICATION";
  const attempts = candidate.isVerified
    ? candidate.activationAttempts
    : candidate.verificationAttempts;
  const lastAttemptedAt = candidate.isVerified
    ? candidate.activationAttemptedAt
    : candidate.verificationCheckedAt;

  if (attempts >= DOMAIN_RECHECK_MAX_ATTEMPTS) {
    return { action: "GIVE_UP", half };
  }

  if (lastAttemptedAt !== null) {
    const dueAt = new Date(lastAttemptedAt.getTime() + domainRecheckBackoffMs(attempts));

    if (at < dueAt) {
      return { action: "WAIT", half, dueAt };
    }
  }

  return half === "ACTIVATION"
    ? { action: "ACTIVATE", half }
    : { action: "VERIFY", half };
}

/* -------------------------------------------------------------------------
 * Giving up (criterion 6)
 * ---------------------------------------------------------------------- */

/**
 * §37's event name for the schedule stopping on an unproven domain.
 *
 * On one line, as every other action constant in the tree is, because
 * `tests/unit/audit-presentation-coverage.test.ts` scans the source for an
 * exported constant whose value is a dotted subject-and-verb. A declaration
 * wrapped across two lines is invisible to that scan, and an audited action
 * nobody labelled is one a reader is shown as a raw event name. (The same scan
 * is why this paragraph does not spell the pattern out as code: a literal
 * example in a comment is itself a match, and the failure it produces names a
 * constant called `X`.)
 */
// prettier-ignore
export const MUNICIPALITY_DOMAIN_VERIFICATION_ABANDONED = "municipality_domain.verification_abandoned";

/**
 * §37's event name for the schedule stopping on a proven one the host refused.
 * One line, for the reason above.
 */
// prettier-ignore
export const MUNICIPALITY_DOMAIN_ACTIVATION_ABANDONED = "municipality_domain.activation_abandoned";

/** The columns an entry in the trail is built from, before and after the give-up. */
function auditableState(domain: TenantDomainRecord) {
  return {
    status: domain.status,
    // Both columns the resolver reads, carried so a reader can see that neither
    // moved. That is the *point* of a give-up entry: nothing changed about where
    // this municipality is served, and the platform stopped trying to change it.
    isVerified: domain.isVerified,
    isActive: domain.isActive,
    verificationGivenUpAt: domain.verificationGivenUpAt,
    // The reasons, carried unchanged on both sides — criterion 6's "with its
    // last failure reason retained", stated in the trail rather than only in
    // the row. Whichever half gave up, the other's column is null and reads as
    // such.
    verificationFailureReason: domain.verificationFailureReason,
    verificationAttempts: domain.verificationAttempts,
    activationFailureReason: domain.activationFailureReason,
    activationAttempts: domain.activationAttempts,
  };
}

/**
 * Writes the give-up for one domain, with its audit entry, in one transaction
 * (§84, CODING_STANDARDS 4.2).
 *
 * The status comes from the half that ran out, and its booleans are spread from
 * `DOMAIN_STATUS_BOOLEANS` — which for both give-up statuses are *the booleans
 * the row already has*. That is the safety property rather than a coincidence:
 * giving up is a fact about the schedule and not about the hostname, so this
 * write must not be able to move `is_verified` or `is_active`.
 * `recordGiveUp`'s predicate re-asserts both so that it cannot even if a
 * concurrent request moved the row underneath it.
 *
 * Returns `null` when the write matched nothing — the domain was removed
 * (#141), it started serving, a concurrent check proved it, or another run got
 * there first. None of those is this run's news to report, so nothing is
 * written and the run records the domain as overtaken.
 */
async function giveUp(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  domain: TenantDomainRecord,
  half: RecheckHalf,
  at: Date,
): Promise<TenantDomainRecord | null> {
  const status = half === "ACTIVATION" ? "ACTIVATION_ABANDONED" : "VERIFICATION_ABANDONED";

  return db.transaction(async (tx) => {
    const row = await recordGiveUp(context, tx, domain.id, {
      status,
      ...DOMAIN_STATUS_BOOLEANS[status],
      verificationGivenUpAt: at,
    });

    if (row === null) {
      return null;
    }

    await writeAuditLog(domainAuditContext(context), tx, {
      entityType: MUNICIPALITY_DOMAIN_ENTITY_TYPE,
      entityId: row.id,
      action:
        half === "ACTIVATION"
          ? MUNICIPALITY_DOMAIN_ACTIVATION_ABANDONED
          : MUNICIPALITY_DOMAIN_VERIFICATION_ABANDONED,
      diff: buildAuditDiff(auditableState(domain), auditableState(row)),
    });

    return row;
  });
}

/* -------------------------------------------------------------------------
 * The run
 * ---------------------------------------------------------------------- */

export type DomainRecheckDependencies = {
  /**
   * #138's DNS boundary, resolved at the route for the reason it is there
   * (ADR-0002). Required rather than defaulted: a default would let a caller
   * perform real lookups by omission.
   */
  readonly lookup: TxtLookup;
  /** #139's provider boundary, resolved at the route beside the DNS one. */
  readonly register: DomainRegistrar;
  /**
   * §86's id for the whole run, read from the request by the route and passed
   * in as data rather than reached for here (ADR-0002).
   *
   * One id for the run rather than one per domain, because what an operator
   * asks of the log is "what did the eleven o'clock sweep do" — every audit row
   * it wrote and every line it logged share this, which is what makes the two
   * readable together across tenants.
   */
  readonly correlationId: string;
  /** The clock, so the backoff is drivable without waiting an hour. */
  readonly now?: () => Date;
  /** How many rows the selection returns; defaults to the candidate limit. */
  readonly candidateLimit?: number;
  /** How many transitions this run performs; defaults to the action limit. */
  readonly actionLimit?: number;
  /**
   * ADR-0004's flush, injected rather than called.
   *
   * The job writes rows that change what a tenant's cached reads return — a
   * hostname going live is the most consequential one in the product — so the
   * flush has to happen. It is a dependency because `revalidateTag` is Next's
   * and this module is not the layer that talks to the framework (ADR-0002):
   * the route passes `revalidateTenantCache`, and a test passes a spy and
   * asserts which tenants were invalidated.
   *
   * Called **after** each transition commits, once per domain that actually
   * wrote, and with that domain's own tenant context — so a run across ten
   * municipalities flushes the ones it changed and no others.
   */
  readonly onChange?: (context: ScopedRequestContext) => void;
};

/** What one domain's turn in the run came to. */
export type RecheckTransition = {
  readonly domainId: string;
  readonly municipalityId: string;
  readonly hostname: string;
  readonly action: RecheckDecision["action"];
  readonly outcome:
    /** The hostname is now serving its municipality. */
    | "ACTIVATED"
    /** Still a claim: the DNS proof did not pass. */
    | "PENDING"
    /** Proven and still dark — the host did not take it. */
    | "DARK"
    /** Out of attempts, and the row now says so. */
    | "GAVE_UP"
    /** Another request moved or removed the row; this run wrote nothing. */
    | "OVERTAKEN";
  /** Why this failure failed — criterion 9's second half. Null on a success. */
  readonly reason: string | null;
};

/**
 * What a run did, which is the route's response body and the operator's first
 * look (criterion 9).
 *
 * Returned as data rather than only logged, because the endpoint is also how a
 * human triggers a run — from Vercel's own "Run" button, or with `curl` and the
 * secret — and a run that answered `{}` would send them to the log to find out
 * whether it had done anything.
 */
export type DomainRecheckReport = {
  readonly startedAt: Date;
  /** How many candidates the sweep selected before deciding anything. */
  readonly candidates: number;
  /** How many were backed off, which on a healthy deployment is most of them. */
  readonly waiting: number;
  /**
   * How many were due and left for the next run because this one reached
   * `DOMAIN_RECHECK_ACTION_LIMIT`.
   *
   * Reported rather than merely happening: a backlog draining ten an hour is
   * fine and a backlog that never empties is not, and the difference is
   * invisible unless a run says how much it did not get to.
   */
  readonly deferred: number;
  readonly transitions: readonly RecheckTransition[];
};

/**
 * One scheduled run.
 *
 * The order, and each step is an acceptance criterion:
 *
 * 1. Select the custom domains still in §87's lifecycle, across every tenant
 *    (`listRecheckCandidates`; criterion 8's selection).
 * 2. Decide what each is due for, from its attempt count and its last-attempt
 *    timestamp (`recheckDecision`; criterion 5).
 * 3. For each domain that is due, build **that domain's own** tenant context
 *    and act through the same functions an administrator's press goes through
 *    (criteria 3 and 4).
 * 4. Flush the tenant's cached reads for every domain that wrote (ADR-0004).
 * 5. Log what was checked and why each failure failed (criterion 9).
 *
 * **It does not catch what a transition throws.** The two boundaries do not
 * throw by contract — an unreachable host is `UNAVAILABLE`, a missing record is
 * `NO_DNS_RECORD` — so a throw arriving here is *ours*: the one deliberate case
 * is #139's production deployment with no provider credentials, which is
 * identical for every domain, and the rest are faults like a lost database
 * connection. Swallowing those per domain would turn a systemic failure into a
 * run that answered 200 having done nothing, which is the single worst outcome
 * for a job nobody is watching. So the run aborts, §85 answers the invocation,
 * and the log holds the lines for the domains that had already been done —
 * which the next hourly sweep picks up from, because every transition here is
 * idempotent and reconciliation-based, as Vercel's own guidance for cron
 * delivery requires.
 */
export async function recheckDomains(
  db: SchemaDatabase,
  dependencies: DomainRecheckDependencies,
): Promise<DomainRecheckReport> {
  const {
    lookup,
    register,
    correlationId,
    now = () => new Date(),
    candidateLimit = DOMAIN_RECHECK_CANDIDATE_LIMIT,
    actionLimit = DOMAIN_RECHECK_ACTION_LIMIT,
    onChange,
  } = dependencies;

  const startedAt = now();
  const candidates = await listRecheckCandidates(db, candidateLimit);
  const logger = await requestLogger();
  const transitions: RecheckTransition[] = [];
  let waiting = 0;
  let deferred = 0;

  // The correlation id is not a field here and must not be: `createLogger`
  // stamps it on every line and deliberately lets no field of that name
  // override it, so passing the run's own would look like it did something and
  // be silently discarded. It is the same id either way — the route reads it off
  // the request and hands it to both this logger and the audit rows (§86).
  logger.info("Scheduled domain re-check started", {
    candidates: candidates.length,
    candidateLimit,
    actionLimit,
  });

  for (const candidate of candidates) {
    const decision = recheckDecision(candidate, startedAt);

    if (decision.action === "WAIT") {
      waiting += 1;
      // At `debug` rather than `info`: on a healthy deployment nearly every
      // candidate is backed off, and a line per domain per hour would bury the
      // handful that actually did something. An operator asking why a specific
      // domain was skipped turns the level up and gets the answer, which is
      // what the field is for.
      logger.debug("Domain re-check backed off", {
        hostname: candidate.hostname,
        municipalityId: candidate.municipalityId,
        domainId: candidate.id,
        half: decision.half,
        dueAt: decision.dueAt.toISOString(),
      });

      continue;
    }

    if (transitions.length >= actionLimit) {
      // Due, and this run has spent its budget. Counted rather than skipped
      // silently: the queue is ordered oldest-attempt-first, so the next run
      // starts here, and the number is in the report so that a backlog which is
      // draining and one which never will are told apart.
      deferred += 1;

      continue;
    }

    // Per domain, and never per run: the tenant predicate every read and write
    // below is built from comes from this, so one context reused across
    // municipalities would be a predicate naming the wrong tenant. See
    // `scheduledRecheckContext`.
    const context = scheduledRecheckContext(candidate.municipalityId, correlationId);

    let acted;

    try {
      acted = await act(context, db, candidate, decision, {
        lookup,
        register,
        now: () => startedAt,
      });
    } catch (cause) {
      // The one throw this run is allowed to *handle* rather than merely abort
      // on, and it is handled for one reason: `verifyDomain` raises it when the
      // activator threw **after** the DNS check had already committed, so the
      // row moved and the tenant's cached reads still describe the one before
      // it. Leaving without flushing would abort the run having silently
      // verified a domain that every cached screen still shows as pending
      // (ADR-0004, and the same wrapper the on-demand route unwraps).
      //
      // The narrowness is the point: a throw from the check itself means the
      // transaction rolled back and nothing moved, and flushing for that one
      // would invalidate a tenant for a write that never happened. Only the
      // wrapped case committed. The cause is re-thrown bare, so what reaches
      // §85 is the boundary's own failure rather than this wrapper — which for
      // #139's credentialless production deployment is exactly the loud refusal
      // that must stay loud.
      if (cause instanceof DomainActivationThrew) {
        onChange?.(context);

        throw cause.cause;
      }

      throw cause;
    }

    transitions.push(acted.transition);

    if (acted.wrote) {
      // After the transition committed, never before, and only for a domain
      // that actually moved (ADR-0004). A hostname that just went live changes
      // what every cached read of that tenant should return — and a domain that
      // answered from a stored result changes nothing, so flushing for it would
      // invalidate a tenant hourly for no reason. The three operations each say
      // whether they wrote; see `act`.
      onChange?.(context);
    }

    report(logger, acted.transition);
  }

  logger.info("Scheduled domain re-check finished", {
    candidates: candidates.length,
    waiting,
    deferred,
    acted: transitions.length,
    activated: transitions.filter((one) => one.outcome === "ACTIVATED").length,
    gaveUp: transitions.filter((one) => one.outcome === "GAVE_UP").length,
  });

  return { startedAt, candidates: candidates.length, waiting, deferred, transitions };
}

/** One domain's turn, and whether it actually moved a row. */
type ActedTransition = {
  readonly transition: RecheckTransition;
  /**
   * What ADR-0004's flush is conditioned on, and each operation has its own way
   * of saying it: `verifyDomain` returns `wrote`, `activateVerifiedDomain`
   * signals "wrote nothing" by returning the row it was given (its stated
   * contract), and `recordGiveUp` matches no row. Reported rather than inferred
   * from the outcome, because a run can legitimately reach a domain and write
   * nothing — #138's sixty-second floor is the case — and an invalidation for
   * that would flush a whole tenant every hour for a row nobody touched.
   */
  readonly wrote: boolean;
};

/**
 * Performs one domain's due transition and says what came of it.
 *
 * Every path re-reads the row through `findTenantCustomDomain` under the full
 * tenant-and-`CUSTOM_DOMAIN` predicate rather than acting on the projection the
 * cross-tenant selection returned. The selection is a *queue*: by the time its
 * turn comes an administrator may have pressed the control themselves, #141 may
 * have removed the domain, or a concurrent run may have moved it. Re-reading is
 * also what makes criterion 8 a property of the code rather than of one query —
 * nothing this function acts on was read by a statement without the filter.
 */
async function act(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  candidate: RecheckCandidate,
  decision: Exclude<RecheckDecision, { action: "WAIT" }>,
  boundaries: { lookup: TxtLookup; register: DomainRegistrar; now: () => Date },
): Promise<ActedTransition> {
  const identity = {
    domainId: candidate.id,
    municipalityId: candidate.municipalityId,
    hostname: candidate.hostname,
    action: decision.action,
  } as const;

  if (decision.action === "VERIFY") {
    // The on-demand path exactly: the DNS check, and — when it passes — #139's
    // activation seam in the same call, so a domain whose record landed
    // overnight is serving by the time anybody looks (criterion 3).
    const result = await verifyDomain(context, db, candidate.id, {
      lookup: boundaries.lookup,
      activate: (activationContext, domain) =>
        activateVerifiedDomain(activationContext, db, domain, {
          register: boundaries.register,
          now: boundaries.now,
        }),
      now: boundaries.now,
    });

    return result === null
      ? overtaken(identity)
      : { transition: { ...identity, ...outcomeOf(result.domain) }, wrote: result.wrote };
  }

  const domain = await findTenantCustomDomain(context, db, candidate.id);

  if (domain === null) {
    return overtaken(identity);
  }

  if (decision.action === "GIVE_UP") {
    const given = await giveUp(context, db, domain, decision.half, boundaries.now());

    return given === null
      ? overtaken(identity)
      : { transition: { ...identity, ...outcomeOf(given) }, wrote: true };
  }

  // Criterion 4: the provider call **alone**. `./activation.ts` holds no
  // resolver and cannot acquire one, so "without a further DNS lookup" is a
  // property of what this function can reach rather than a promise about it.
  const activated = await activateVerifiedDomain(context, db, domain, {
    register: boundaries.register,
    now: boundaries.now,
  });

  return {
    transition: { ...identity, ...outcomeOf(activated) },
    // `DomainActivator`'s stated contract: the row it was given back means it
    // wrote nothing, and the row its `RETURNING` produced means it did.
    wrote: activated !== domain,
  };
}

/** The domain moved or vanished under this run, which wrote nothing for it. */
function overtaken(
  identity: Pick<RecheckTransition, "domainId" | "municipalityId" | "hostname" | "action">,
): ActedTransition {
  return { transition: { ...identity, outcome: "OVERTAKEN", reason: null }, wrote: false };
}

/**
 * What a row says about itself after a transition, in the run's vocabulary.
 *
 * Read off the row rather than inferred from what was attempted, for the reason
 * the resolver assertions in #139's suite are asked of `resolveTenant`: the
 * report has to say what is *true* of the domain now, including when a
 * concurrent request is what made it true.
 */
function outcomeOf(
  domain: TenantDomainRecord,
): Pick<RecheckTransition, "outcome" | "reason"> {
  if (domain.isActive) {
    return { outcome: "ACTIVATED", reason: null };
  }

  const reason = domain.isVerified
    ? domain.activationFailureReason
    : domain.verificationFailureReason;

  if (domain.verificationGivenUpAt !== null) {
    return { outcome: "GAVE_UP", reason };
  }

  return { outcome: domain.isVerified ? "DARK" : "PENDING", reason };
}

/**
 * Criterion 9: one line per domain the run acted on, naming the hostname and
 * why the failure failed.
 *
 * Three levels, on the same principle #138 and #139 apply to their own
 * outcomes. `info` for a hostname going live and for a give-up, because both
 * are things an operator diagnosing an onboarding needs to be able to find and
 * neither is a fault. `warn` for a failure the municipality or their host has
 * to act on. And `error` for `LOOKUP_FAILED` and `PROVIDER_UNAVAILABLE`, the
 * two reasons that are **ours** — an operator filtering the log for their own
 * work should find those and not a thousand municipalities' missing records.
 */
function report(logger: Logger, transition: RecheckTransition): void {
  const fields = {
    hostname: transition.hostname,
    municipalityId: transition.municipalityId,
    domainId: transition.domainId,
    action: transition.action,
    outcome: transition.outcome,
    ...(transition.reason === null ? {} : { reason: transition.reason }),
  };

  if (transition.outcome === "ACTIVATED") {
    logger.info("Scheduled re-check activated a domain", fields);

    return;
  }

  if (transition.outcome === "GAVE_UP") {
    logger.info("Scheduled re-check gave up on a domain", fields);

    return;
  }

  if (transition.outcome === "OVERTAKEN") {
    logger.info("Scheduled re-check was overtaken on a domain", fields);

    return;
  }

  if (transition.reason === "LOOKUP_FAILED" || transition.reason === "PROVIDER_UNAVAILABLE") {
    logger.error("Scheduled re-check could not be performed for a domain", fields);

    return;
  }

  logger.warn("Scheduled re-check did not move a domain", fields);
}
