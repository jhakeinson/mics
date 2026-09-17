import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

/**
 * The database client, replaced because it opens its connection from
 * `DATABASE_URL` at import time and the unit project deliberately loads no
 * environment — the shape `tests/unit/domain-verification.test.ts` and four
 * others use. Nothing here touches it: `recheckDecision` and
 * `domainRecheckBackoffMs` are pure functions of a candidate and a clock, and
 * share a file with the run that reads rows.
 */
vi.mock("@/db/client", () => ({ db: {}, transactionalDb: () => ({}) }));

import {
  domainRecheckBackoffMs,
  recheckDecision,
  DOMAIN_RECHECK_BACKOFF_BASE_MS,
  DOMAIN_RECHECK_BACKOFF_CEILING_MS,
  DOMAIN_RECHECK_MAX_ATTEMPTS,
  DOMAIN_RECHECK_PATH,
  DOMAIN_RECHECK_SCHEDULE,
  DOMAIN_RECHECK_ACTION_LIMIT,
  DOMAIN_RECHECK_CANDIDATE_LIMIT,
  DOMAIN_RECHECK_MAX_DURATION_SECONDS,
  DOMAIN_RECHECK_WORST_CASE_MS,
} from "@/modules/domains/recheck";
import { MINIMUM_VERIFICATION_INTERVAL_MS } from "@/modules/domains/verification";

import type { RecheckCandidate } from "@/modules/domains/recheck-repository";

/**
 * Ticket #140, criteria 2 and 5: the schedule is declared in checked-in
 * configuration, and attempts are bounded and backed off rather than retried on
 * every invocation.
 *
 * Two things are asserted here and they need neither a database nor a clock.
 *
 * The first is **agreement between `vercel.json` and the code**. Criterion 2
 * asks for the interval and the backoff parameters "where a reader can find
 * them", and the reader's problem is that JSON takes no comments — there is no
 * way for the schedule to point at the paragraph that argues for it. So the
 * constants are the authority, `docs/runbooks/scheduled-domain-rechecks.md` is
 * the prose, and this file is what stops the three drifting: an expression
 * changed in one place and not the other fails the gate rather than being
 * discovered as a job that runs at the wrong hour.
 *
 * The second is the **backoff and the bound** as pure functions. Whether a
 * domain is due is the one piece of scheduling logic that has to be right for
 * the job not to hammer a resolver on behalf of municipalities who are not
 * watching, and it is exactly the kind of decision CODING_STANDARDS 8.1 wants
 * tested without a request.
 */

type VercelConfiguration = {
  crons?: { path: string; schedule: string }[];
};

const vercelJson = JSON.parse(
  readFileSync(join(process.cwd(), "vercel.json"), "utf8"),
) as VercelConfiguration;

describe("the checked-in schedule (criterion 2)", () => {
  it("declares exactly one cron job, at the path and expression the code names", () => {
    expect(vercelJson.crons).toEqual([
      { path: DOMAIN_RECHECK_PATH, schedule: DOMAIN_RECHECK_SCHEDULE },
    ]);
  });

  it("points at a route that exists", () => {
    // A cron job for a path that does not exist gets a 404 and Vercel runs it
    // anyway, so a typo here is a schedule that reports success hourly and
    // verifies nothing.
    expect(() =>
      readFileSync(join(process.cwd(), "src/app/api", ...pathSegments(), "route.ts")),
    ).not.toThrow();
  });

  it("is a five-field expression Vercel's parser accepts", () => {
    // Vercel supports minute, hour, day-of-month, month, day-of-week and no
    // alternative spellings like MON or JAN. Asserted as a shape rather than by
    // reimplementing a cron parser: what this catches is a six-field
    // expression, which is the mistake a reader of most other cron
    // documentation makes.
    const fields = DOMAIN_RECHECK_SCHEDULE.split(" ");

    expect(fields).toHaveLength(5);
    expect(DOMAIN_RECHECK_SCHEDULE).toMatch(/^[\d*,\-/ ]+$/);
  });

  it("runs no more often than the shortest wait it implies", () => {
    // Hourly, against a first backoff step of an hour. A sweep more frequent
    // than the shortest wait would wake up, find nothing due and cost an
    // invocation; one less frequent would make the first row of the backoff
    // table a fiction.
    expect(DOMAIN_RECHECK_SCHEDULE).toBe("0 * * * *");
    expect(DOMAIN_RECHECK_BACKOFF_BASE_MS).toBe(60 * 60 * 1_000);
  });
});

function pathSegments(): string[] {
  return DOMAIN_RECHECK_PATH.replace(/^\/api\//, "").split("/");
}

describe("the invocation's budget", () => {
  /**
   * The route restates `maxDuration` as a literal because Next's segment config
   * has to be statically analysable, so this is what stops the two drifting —
   * the same job this file does for `vercel.json` and the schedule. A run
   * killed at its deadline loses its report and logs no closing line, and
   * Vercel does not retry it.
   */
  it("declares the same maxDuration the constants are derived from", () => {
    const route = readFileSync(
      join(process.cwd(), "src/app/api", ...pathSegments(), "route.ts"),
      "utf8",
    );

    expect(route).toContain(`export const maxDuration = ${DOMAIN_RECHECK_MAX_DURATION_SECONDS};`);
  });

  it("stays inside what every Vercel plan allows", () => {
    // 300s is the default on every plan and the ceiling on Hobby; Pro and
    // Enterprise may raise it to 800.
    expect(DOMAIN_RECHECK_MAX_DURATION_SECONDS).toBeLessThanOrEqual(300);
  });

  it("cannot act on more domains than the budget pays for", () => {
    // The derivation, asserted rather than trusted: however the numbers move,
    // a run's worst case must fit in its own deadline.
    expect(DOMAIN_RECHECK_ACTION_LIMIT * DOMAIN_RECHECK_WORST_CASE_MS).toBeLessThanOrEqual(
      DOMAIN_RECHECK_MAX_DURATION_SECONDS * 1_000,
    );
    expect(DOMAIN_RECHECK_ACTION_LIMIT).toBeGreaterThan(0);
  });

  it("accounts for both boundaries' own timeouts in the worst case", () => {
    // A DNS lookup is 3s x 2 tries and a provider registration is up to three
    // sequential 8s calls; a verify that passes pays both.
    expect(DOMAIN_RECHECK_WORST_CASE_MS).toBeGreaterThanOrEqual(3_000 * 2 + 8_000 * 3);
  });

  it("reads far more candidates than it will act on", () => {
    // Reading a candidate costs one row from a partial index and deciding it
    // costs a subtraction, so a backed-off domain must not consume an action
    // slot — otherwise a handful of waiting domains starve the due ones.
    expect(DOMAIN_RECHECK_CANDIDATE_LIMIT).toBeGreaterThan(DOMAIN_RECHECK_ACTION_LIMIT);
  });
});

describe("the backoff (criterion 5)", () => {
  it("waits nothing for a domain nothing has been attempted on", () => {
    expect(domainRecheckBackoffMs(0)).toBe(0);
  });

  it("doubles from the base and caps at the ceiling", () => {
    // The table in the constant's own docblock, asserted rather than described.
    expect(domainRecheckBackoffMs(1)).toBe(hours(1));
    expect(domainRecheckBackoffMs(2)).toBe(hours(2));
    expect(domainRecheckBackoffMs(3)).toBe(hours(4));
    expect(domainRecheckBackoffMs(4)).toBe(hours(8));
    expect(domainRecheckBackoffMs(5)).toBe(hours(16));
    expect(domainRecheckBackoffMs(6)).toBe(hours(24));
    expect(domainRecheckBackoffMs(9)).toBe(hours(24));
  });

  it("never waits longer than the ceiling, however many attempts have run", () => {
    // Without a ceiling the ninth wait would be eleven days: the attempt count
    // would bound the attempts but not the calendar, and a dead onboarding
    // would read as merely pending for two months.
    for (let attempts = 1; attempts <= 40; attempts += 1) {
      expect(domainRecheckBackoffMs(attempts)).toBeLessThanOrEqual(
        DOMAIN_RECHECK_BACKOFF_CEILING_MS,
      );
    }
  });

  it("gives up inside a week of the first attempt", () => {
    // What makes the give-up a diagnosis rather than a disappearance: a
    // municipality is told the platform has stopped while the onboarding is
    // still something anybody remembers.
    let total = 0;

    for (let attempts = 1; attempts < DOMAIN_RECHECK_MAX_ATTEMPTS; attempts += 1) {
      total += domainRecheckBackoffMs(attempts);
    }

    expect(total).toBeLessThan(hours(24 * 7));
    // And not so short that a DNS change raised as a ticket cannot land first.
    expect(total).toBeGreaterThan(hours(24 * 4));
  });

  it("is far above #138's on-demand floor, which guards something else", () => {
    // The sixty-second floor stops a *human* holding a control down from
    // driving the resolver. This one stops the *platform* driving it for
    // somebody who is not watching, which is a cost nobody chose to pay.
    expect(DOMAIN_RECHECK_BACKOFF_BASE_MS).toBeGreaterThan(
      MINIMUM_VERIFICATION_INTERVAL_MS * 10,
    );
  });
});

const hours = (count: number) => count * 60 * 60 * 1_000;

const AT = new Date("2026-09-17T12:00:00.000Z");

/** A candidate with nothing attempted, which every case below varies one field of. */
function candidate(overrides: Partial<RecheckCandidate> = {}): RecheckCandidate {
  return {
    id: "0199a0d0-0000-7000-8000-000000000001",
    municipalityId: "0199a0d0-0000-7000-8000-0000000000aa",
    hostname: "mis.sanroque.gov.ph",
    isVerified: false,
    verificationAttempts: 0,
    verificationCheckedAt: null,
    activationAttempts: 0,
    activationAttemptedAt: null,
    ...overrides,
  };
}

describe("what a run decides for one candidate (criterion 5)", () => {
  it("checks a domain that has never been checked", () => {
    expect(recheckDecision(candidate(), AT)).toEqual({
      action: "VERIFY",
      half: "VERIFICATION",
    });
  });

  it("retries the provider alone for a verified domain that is still dark", () => {
    // The ticket's first decision. `ACTIVATE` is the action that reaches
    // `activateVerifiedDomain` directly, which holds no resolver — so "without
    // a further DNS lookup" is decided here and enforced by the call graph.
    expect(recheckDecision(candidate({ isVerified: true }), AT)).toEqual({
      action: "ACTIVATE",
      half: "ACTIVATION",
    });
  });

  it("backs off a domain checked inside its wait, and names when it is due", () => {
    const checkedAt = new Date(AT.getTime() - hours(1) + 1);
    const decision = recheckDecision(
      candidate({ verificationAttempts: 2, verificationCheckedAt: checkedAt }),
      AT,
    );

    // Two attempts, so the wait is two hours and one hour ago is inside it.
    expect(decision).toEqual({
      action: "WAIT",
      half: "VERIFICATION",
      dueAt: new Date(checkedAt.getTime() + hours(2)),
    });
  });

  it("checks a domain whose wait has just expired", () => {
    expect(
      recheckDecision(
        candidate({
          verificationAttempts: 1,
          verificationCheckedAt: new Date(AT.getTime() - hours(1)),
        }),
        AT,
      ),
    ).toEqual({ action: "VERIFY", half: "VERIFICATION" });
  });

  it("counts each half against its own columns", () => {
    // A domain that took nine attempts to prove its DNS arrives at the host
    // with a full budget, which is right: the two failures have nothing to do
    // with each other, and #139 is emphatic that telling an administrator their
    // verification failed when the host refused loses them a day.
    expect(
      recheckDecision(
        candidate({ isVerified: true, verificationAttempts: DOMAIN_RECHECK_MAX_ATTEMPTS }),
        AT,
      ),
    ).toEqual({ action: "ACTIVATE", half: "ACTIVATION" });

    // And the mirror: an unverified domain is not given up on for the host's
    // refusals, which it has never reached.
    expect(
      recheckDecision(
        candidate({ activationAttempts: DOMAIN_RECHECK_MAX_ATTEMPTS }),
        AT,
      ),
    ).toEqual({ action: "VERIFY", half: "VERIFICATION" });
  });

  it("gives up on a domain out of attempts (criterion 6)", () => {
    expect(
      recheckDecision(
        candidate({
          verificationAttempts: DOMAIN_RECHECK_MAX_ATTEMPTS,
          verificationCheckedAt: new Date(AT.getTime() - hours(48)),
        }),
        AT,
      ),
    ).toEqual({ action: "GIVE_UP", half: "VERIFICATION" });

    expect(
      recheckDecision(
        candidate({
          isVerified: true,
          activationAttempts: DOMAIN_RECHECK_MAX_ATTEMPTS,
          activationAttemptedAt: new Date(AT.getTime() - hours(48)),
        }),
        AT,
      ),
    ).toEqual({ action: "GIVE_UP", half: "ACTIVATION" });
  });

  it("gives up rather than waiting out the last backoff first", () => {
    // The order inside `recheckDecision`, and it matters because the last wait
    // is a day long: checking the backoff first would leave a dead onboarding
    // reading as merely pending for a further twenty-four hours after its final
    // attempt.
    expect(
      recheckDecision(
        candidate({
          verificationAttempts: DOMAIN_RECHECK_MAX_ATTEMPTS,
          verificationCheckedAt: new Date(AT.getTime() - 1_000),
        }),
        AT,
      ),
    ).toEqual({ action: "GIVE_UP", half: "VERIFICATION" });
  });

  it("never gives up one attempt early", () => {
    expect(
      recheckDecision(
        candidate({
          verificationAttempts: DOMAIN_RECHECK_MAX_ATTEMPTS - 1,
          verificationCheckedAt: new Date(AT.getTime() - hours(48)),
        }),
        AT,
      ),
    ).toEqual({ action: "VERIFY", half: "VERIFICATION" });
  });
});
