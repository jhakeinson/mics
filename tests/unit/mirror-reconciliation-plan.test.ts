import { describe, expect, it } from "vitest";

import {
  planMirrorReconciliation,
  resolveReconciliationTarget,
  type ClerkMembership,
  type MirroredMembership,
} from "@/modules/users/reconciliation-plan";

/**
 * Ticket #62's plan (PRD §16.2, §16.3, §22.1, §56.2, ADR-0005).
 *
 * Pure, so every question about *which* writes a repair makes is answered here
 * without a database or a Clerk instance (CODING_STANDARDS 8.1). The integration
 * suite then proves the writes land and that a second run makes none.
 */

const ORG = "org_2examplecity";
const OTHER_ORG = "org_2sanroque";

/** Clerk's `updated_at` for the membership, and the mirror's `last_event_at`. */
const EARLIER = new Date("2026-03-01T09:00:00.000Z");
const LATER = new Date("2026-04-01T09:00:00.000Z");
const OBSERVED_AT = new Date("2026-05-01T09:00:00.000Z");

function clerk(clerkUserId: string, role: string, updatedAt = LATER): ClerkMembership {
  return { clerkUserId, role, updatedAt };
}

function mirrored(
  clerkUserId: string,
  role: string,
  overrides: Partial<MirroredMembership> = {},
): MirroredMembership {
  return {
    clerkOrgId: ORG,
    clerkUserId,
    role,
    status: "ACTIVE",
    lastEventAt: EARLIER,
    ...overrides,
  };
}

function plan(
  memberships: readonly ClerkMembership[],
  rows: readonly MirroredMembership[],
) {
  return planMirrorReconciliation({
    clerkOrgId: ORG,
    memberships,
    mirrored: rows,
    observedAt: OBSERVED_AT,
  });
}

describe("a converged mirror", () => {
  it("plans nothing", () => {
    const { steps, notices, convergedCount } = plan(
      [clerk("user_a", "org:municipal_admin"), clerk("user_b", "org:barangay_staff")],
      [mirrored("user_a", "org:municipal_admin"), mirrored("user_b", "org:barangay_staff")],
    );

    expect(steps).toEqual([]);
    expect(notices).toEqual([]);
    expect(convergedCount).toBe(2);
  });

  /**
   * The idempotence the ticket asks for, stated at the level it is actually a
   * property of: the plan. An executor that re-upserted every membership would
   * write the same values again and report writes, which is not the same claim.
   */
  it("plans nothing when the departed are already closed out", () => {
    const { steps, convergedCount } = plan(
      [clerk("user_a", "org:municipal_admin")],
      [
        mirrored("user_a", "org:municipal_admin"),
        mirrored("user_gone", "org:barangay_staff", { status: "INACTIVE" }),
      ],
    );

    expect(steps).toEqual([]);
    expect(convergedCount).toBe(2);
  });
});

describe("a membership the mirror has no row for", () => {
  it("is created, with Clerk's own stamp as the event time", () => {
    const { steps } = plan([clerk("user_new", "org:barangay_staff", LATER)], []);

    expect(steps).toEqual([
      {
        kind: "CREATE",
        clerkUserId: "user_new",
        role: "org:barangay_staff",
        eventAt: LATER,
      },
    ]);
  });
});

describe("a role the mirror has wrong", () => {
  it("is corrected toward Clerk, and the plan says what it was", () => {
    const { steps } = plan(
      [clerk("user_a", "org:municipal_admin", LATER)],
      [mirrored("user_a", "org:barangay_staff")],
    );

    expect(steps).toEqual([
      {
        kind: "CONVERGE_ROLE",
        clerkUserId: "user_a",
        role: "org:municipal_admin",
        from: "org:barangay_staff",
        eventAt: LATER,
      },
    ]);
  });
});

describe("a membership Clerk no longer has", () => {
  it("is closed out rather than deleted, stamped with the observation", () => {
    const { steps } = plan([], [mirrored("user_gone", "org:barangay_staff")]);

    expect(steps).toEqual([
      {
        kind: "CLOSE_OUT",
        clerkUserId: "user_gone",
        role: "org:barangay_staff",
        eventAt: OBSERVED_AT,
      },
    ]);
  });

  it("is planned after the creates and the corrections", () => {
    const { steps } = plan(
      [clerk("user_new", "org:barangay_staff"), clerk("user_a", "org:municipal_admin")],
      [mirrored("user_a", "org:barangay_staff"), mirrored("user_gone", "org:barangay_staff")],
    );

    expect(steps.map((step) => step.kind)).toEqual(["CREATE", "CONVERGE_ROLE", "CLOSE_OUT"]);
  });
});

describe("a user MICS has deactivated", () => {
  /** §56.2, and the failure the ticket names: a repair must not reinstate. */
  it("is not planned back to active when Clerk still has the membership", () => {
    const { steps, notices } = plan(
      [clerk("user_off", "org:barangay_staff")],
      [mirrored("user_off", "org:barangay_staff", { status: "INACTIVE" })],
    );

    expect(steps).toEqual([]);
    expect(notices).toEqual([{ kind: "CLERK_HAS_A_CLOSED_MEMBERSHIP", clerkUserId: "user_off" }]);
  });

  it("still has its role corrected, and is still reported", () => {
    const { steps, notices } = plan(
      [clerk("user_off", "org:municipal_admin")],
      [mirrored("user_off", "org:barangay_staff", { status: "INACTIVE" })],
    );

    expect(steps).toEqual([
      {
        kind: "CONVERGE_ROLE",
        clerkUserId: "user_off",
        role: "org:municipal_admin",
        from: "org:barangay_staff",
        eventAt: LATER,
      },
    ]);
    expect(notices).toEqual([{ kind: "CLERK_HAS_A_CLOSED_MEMBERSHIP", clerkUserId: "user_off" }]);
  });
});

describe("a row under another organization", () => {
  it("is reported and left alone rather than closed out", () => {
    const { steps, notices, convergedCount } = plan(
      [clerk("user_a", "org:municipal_admin")],
      [
        mirrored("user_a", "org:municipal_admin"),
        mirrored("user_elsewhere", "org:barangay_staff", { clerkOrgId: OTHER_ORG }),
      ],
    );

    expect(steps).toEqual([]);
    expect(convergedCount).toBe(1);
    expect(notices).toEqual([{ kind: "ROWS_UNDER_ANOTHER_ORGANIZATION", count: 1 }]);
  });
});

describe("a named municipality", () => {
  it("is ready when it has an organization", () => {
    expect(
      resolveReconciliationTarget("mun-1", { id: "mun-1", name: "Example City", clerkOrgId: ORG }),
    ).toEqual({
      kind: "READY",
      municipality: { id: "mun-1", name: "Example City", clerkOrgId: ORG },
    });
  });

  /** The refusal the ticket asks for, rather than a slug-derived guess. */
  it("is refused when it has no clerk_org_id", () => {
    expect(
      resolveReconciliationTarget("mun-1", {
        id: "mun-1",
        name: "Example City",
        clerkOrgId: null,
      }),
    ).toEqual({ kind: "REFUSED", municipalityId: "mun-1", reason: "NO_CLERK_ORGANIZATION" });
  });

  it("is refused when no row has the id", () => {
    expect(resolveReconciliationTarget("mun-nope", null)).toEqual({
      kind: "REFUSED",
      municipalityId: "mun-nope",
      reason: "NO_SUCH_MUNICIPALITY",
    });
  });
});
