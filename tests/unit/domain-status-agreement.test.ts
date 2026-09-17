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
 * **#138 to #141 must add their states to `WRITES` below.** This ticket owns
 * the phase's *first* writes only; a later one that verifies a domain, turns it
 * on, promotes a primary or removes it writes a combination this file has never
 * seen. Adding a row to that list is the whole of the extension — the cases
 * below iterate it, so a new state is checked against the agreement, against
 * the backfill's direction and for reachability without a new case being
 * written.
 */

/**
 * Every combination of `(status, is_verified, is_active)` a write in this phase
 * can produce, and which ticket writes it.
 *
 * #139's two rows are the same two pairs earlier tickets already write, and
 * that is the statement rather than a redundancy: a domain the host refused is
 * *exactly* a verified domain — proven, not serving — and a fourth status for
 * it would have been a second pair of booleans meaning what `VERIFIED` already
 * means. Which of the three ways an activation failed is
 * `activation_failure_reason`'s to say, not `status`'s, and the last case in
 * this file is why: two statuses sharing a pair would stop `domainStatusFor`
 * being the backfill's rule.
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

  it.each(WRITES)("$ticket: $what — reads back the same status from its booleans", ({
    status,
    isVerified,
    isActive,
  }) => {
    // The backfill's direction. The migration derives an existing row's status
    // from exactly these two columns, so a write whose booleans do not read
    // back as its own status would be a row the backfill and the writer
    // disagree about.
    expect(domainStatusFor({ isVerified, isActive })).toBe(status);
  });
});

describe("the agreement itself", () => {
  it("covers every status the column allows and no other key", () => {
    expect(Object.keys(DOMAIN_STATUS_BOOLEANS).sort()).toEqual(
      [...domainStatus.enumValues].sort(),
    );
  });

  it("maps each status to a different pair of booleans", () => {
    // If two statuses shared a pair, `domainStatusFor` could not be the
    // backfill's rule: an existing row's booleans would name two states.
    const pairs = Object.values(DOMAIN_STATUS_BOOLEANS).map(
      (booleans) => `${booleans.isVerified}:${booleans.isActive}`,
    );

    expect(new Set(pairs).size).toBe(pairs.length);
  });

  it("reads an unverified row as pending whatever else it says", () => {
    // `(false, true)` is unreachable by any write above. It is read as a claim
    // rather than as anything serving, which is the safe direction and the one
    // the resolver already takes: it filters on `is_verified` first.
    expect(domainStatusFor({ isVerified: false, isActive: true })).toBe(
      "PENDING_VERIFICATION",
    );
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
