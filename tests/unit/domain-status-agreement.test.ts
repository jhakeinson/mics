import { describe, expect, it } from "vitest";

import {
  domainStatus,
  domainStatusFor,
  DOMAIN_STATUS_BOOLEANS,
  type DomainStatus,
} from "@/db/schema";

/**
 * Ticket #137's third decision: `status` and the two booleans can never
 * disagree (PRD §12, §87).
 *
 * `is_verified` and `is_active` are what `findTenantByHostname` filters on and
 * are the only thing standing between a claimed hostname and a tenant's data
 * (#12's further notes). `status` is the same fact in the vocabulary a screen
 * and an operator use — so the moment the two can differ, the screen is lying
 * about where a municipality is served, or the resolver is.
 *
 * **#138 to #141 must add their states to `WRITES` below.** #137 owns
 * the phase's *first* writes only; a later one that verifies a domain, turns it
 * on, promotes a primary or removes it writes a combination this file has never
 * seen. Adding a row to that list is the whole of the extension — the cases
 * below iterate it, so a new state is checked against the agreement, against
 * the backfill's direction and for reachability without a new case being
 * written.
 */

/**
 * Every combination of `(status, is_verified, is_active, given up)` a write in
 * this phase can produce, and which ticket writes it.
 *
 * #139's two rows are the same two pairs earlier tickets already write, and
 * that is the statement rather than a redundancy: a domain the host refused is
 * *exactly* a verified domain — proven, not serving — and a fourth status for it
 * would have been a second pair of booleans meaning what `VERIFIED` already
 * means. Which of the three ways an activation failed is
 * `activation_failure_reason`'s to say, not `status`'s.
 *
 * #140 then adds two statuses that *do* reuse a pair, which is why the fourth
 * column exists. It is the same rule read one level down rather than an
 * exception to it: what `domainStatusFor` must be able to invert is a row's
 * lifecycle columns, and until #140 the two booleans were all of them. A
 * give-up deliberately leaves the booleans alone — they are what tenant
 * resolution reads — so `verification_given_up_at` became the third, and "each
 * status has its own combination" is asserted over all four below.
 *
 * `registerDomain` builds its rows by spreading `DOMAIN_STATUS_BOOLEANS`, so it
 * cannot state a combination that is not here; this list is the independent
 * statement of what those rows should be, written out rather than derived from
 * the same constant — a test that read the constant would assert only that it
 * equals itself (the shape `tests/unit/role-matrix.test.ts` uses for the same
 * reason).
 */
const WRITES: readonly {
  readonly ticket: string;
  readonly what: string;
  readonly status: DomainStatus;
  readonly isVerified: boolean;
  readonly isActive: boolean;
  /**
   * Whether `verification_given_up_at` is set — #140's third dimension, and
   * absent means null. It is here because that ticket's two statuses share
   * their booleans with the states they are reached from, so the booleans alone
   * no longer name a row's status and `domainStatusFor` takes this too.
   */
  readonly givenUp?: boolean;
}[] = [
  {
    ticket: "#137",
    what: "a custom domain registered as a claim: proven by nobody, serving nothing",
    status: "PENDING_VERIFICATION",
    isVerified: false,
    isActive: false,
  },
  {
    ticket: "#137",
    what: "a platform subdomain the municipality self-served: verified by construction, serving at once",
    status: "ACTIVE",
    isVerified: true,
    isActive: true,
  },
  {
    ticket: "#137",
    what: "the migration's backfill of an existing seeded platform subdomain",
    status: "ACTIVE",
    isVerified: true,
    isActive: true,
  },
  {
    ticket: "#138",
    what: "a custom domain whose TXT record was found: proven by DNS, not yet serving",
    status: "VERIFIED",
    isVerified: true,
    isActive: false,
  },
  {
    ticket: "#138",
    what: "a custom domain whose check did not pass: still a claim, and still serving nothing",
    status: "PENDING_VERIFICATION",
    isVerified: false,
    isActive: false,
  },
  {
    ticket: "#139",
    what: "a custom domain the host accepted: proven and serving, which is the phase's central rule",
    status: "ACTIVE",
    isVerified: true,
    isActive: true,
  },
  {
    ticket: "#139",
    what: "a custom domain the host would not serve, or could not be asked: proven, still dark",
    status: "VERIFIED",
    isVerified: true,
    isActive: false,
  },
  {
    ticket: "#141",
    what: "a removed domain whose DNS proof stood: proven, deliberately no longer serving",
    status: "VERIFIED",
    isVerified: true,
    isActive: false,
  },
  {
    ticket: "#141",
    what: "a removed domain that never proved anything: still a claim, and still serving nothing",
    status: "PENDING_VERIFICATION",
    isVerified: false,
    isActive: false,
  },
  /**
   * #140's two, and the pairs are deliberately *not* new.
   *
   * Giving up is a fact about the schedule and not about the hostname: nothing
   * changes about where the municipality is served, so the two columns tenant
   * resolution reads must not move — a give-up that darkened a row would be a
   * background job deciding a tenant stops being served. What tells these two
   * apart from the states above them is `verification_given_up_at`, which is
   * why it is the third column of this table and the third argument of
   * `domainStatusFor`.
   */
  {
    ticket: "#140",
    what: "a custom domain the schedule stopped trying to prove: still a claim, and nobody is checking",
    status: "VERIFICATION_ABANDONED",
    isVerified: false,
    isActive: false,
    givenUp: true,
  },
  {
    ticket: "#140",
    what: "a proven domain the schedule stopped offering to the host: proof intact, still dark",
    status: "ACTIVATION_ABANDONED",
    isVerified: true,
    isActive: false,
    givenUp: true,
  },
  // #141 — a removed domain, which is where the phase decides whether
  //   `VERIFIED` covers "proven, no longer serving" or a further value is added.
];

/**
 * #141 answered the question the comment here used to hold open: **`VERIFIED`
 * covers it, and no fourth value is added.**
 *
 * The last case in this file is the reason. A removed domain is not serving and
 * its proof did not change, so its pair of booleans is a verified domain's pair
 * — and two statuses sharing a pair would stop `domainStatusFor` being the
 * backfill's rule, which is the invariant "maps each status to a different pair
 * of booleans" states. It is #139's argument about a host-refused domain, read
 * one ticket further on.
 *
 * What a status therefore cannot say is that the municipality *decided* this,
 * as against the host having refused. `municipality_domains.removed_at` says
 * it, and it is in the predicate of both lifecycle writes — so a removed domain
 * is never re-verified by a stale screen and never re-activated by #140's
 * sweep. `tests/unit/domain-primary-invariants.test.ts` holds that the two
 * pairs above are the only ones a removal can produce.
 */

describe("every row a write in this phase can produce", () => {
  it.each(WRITES)("$ticket: $what", ({ status, isVerified, isActive }) => {
    expect(DOMAIN_STATUS_BOOLEANS[status]).toEqual({ isVerified, isActive });
  });

  it.each(WRITES)("$ticket: $what — reads back the same status from its columns", ({
    status,
    isVerified,
    isActive,
    givenUp = false,
  }) => {
    // The backfill's direction. The migration derives an existing row's status
    // from exactly these columns, so a write whose columns do not read back as
    // its own status would be a row the backfill and the writer disagree about.
    expect(
      domainStatusFor({
        isVerified,
        isActive,
        verificationGivenUpAt: givenUp ? new Date("2026-09-17T00:00:00.000Z") : null,
      }),
    ).toBe(status);
  });
});

describe("the agreement itself", () => {
  it("covers every status the column allows and no other key", () => {
    expect(Object.keys(DOMAIN_STATUS_BOOLEANS).sort()).toEqual(
      [...domainStatus.enumValues].sort(),
    );
  });

  it("maps each status to a different set of lifecycle columns", () => {
    // `domainStatusFor` has to stay the backfill's rule — an existing row's
    // columns must name exactly one state — so no two statuses may be
    // indistinguishable to it.
    //
    // Until #140 that was a property of the booleans alone. It is now a
    // property of the booleans **and** the give-up marker, because a give-up
    // deliberately leaves the booleans where they were: they are what tenant
    // resolution reads, and a status change that moved them would be the
    // schedule deciding whether a municipality is served. So the triple is what
    // must be unique, and `WRITES` above is where each status declares its own.
    const keys = WRITES.map(
      ({ isVerified, isActive, givenUp = false }) => `${isVerified}:${isActive}:${givenUp}`,
    );
    const statuses = WRITES.map(({ status }) => status);

    // One key per distinct status, and no key shared between two of them.
    expect(new Set(keys).size).toBe(new Set(statuses).size);
    expect(
      new Set(WRITES.map(({ status, isVerified, isActive, givenUp = false }) =>
        `${status}@${isVerified}:${isActive}:${givenUp}`,
      )).size,
    ).toBe(new Set(keys).size);
  });

  it("reads an unverified row as pending whatever else it says", () => {
    // `(false, true)` is unreachable by any write above. It is read as a claim
    // rather than as anything serving, which is the safe direction and the one
    // the resolver already takes: it filters on `is_verified` first.
    expect(domainStatusFor({ isVerified: false, isActive: true })).toBe(
      "PENDING_VERIFICATION",
    );
  });

  it("reads a serving row as active even if a give-up marker somehow survived", () => {
    // Unreachable: the sweep never selects an active row to give up on, and a
    // forced check clears the marker. Read as `ACTIVE` for the same reason
    // `(false, true)` is read as a claim — the two columns the resolver reads
    // decide, and a status disagreeing with them would be the screen lying
    // about where the municipality is served.
    expect(
      domainStatusFor({
        isVerified: true,
        isActive: true,
        verificationGivenUpAt: new Date("2026-09-17T00:00:00.000Z"),
      }),
    ).toBe("ACTIVE");
  });

  it("omitting the give-up marker reads as not given up", () => {
    // 0023's backfill is the caller that omits it, and its rows predate the
    // column ever having been written. Absent must therefore mean "nobody has
    // given up", which is also the safe direction: it never invents a give-up.
    expect(domainStatusFor({ isVerified: false, isActive: false })).toBe(
      "PENDING_VERIFICATION",
    );
    expect(domainStatusFor({ isVerified: true, isActive: false })).toBe("VERIFIED");
  });

  it("has exactly one status in which a hostname resolves a tenant", () => {
    // `findTenantByHostname`'s predicate is `is_active AND is_verified`. Stated
    // here as a property of the agreement, so a status added later that also
    // satisfies both has to be a deliberate answer to this test.
    const resolving = Object.entries(DOMAIN_STATUS_BOOLEANS).filter(
      ([, booleans]) => booleans.isVerified && booleans.isActive,
    );

    expect(resolving.map(([status]) => status)).toEqual(["ACTIVE"]);
  });
});
