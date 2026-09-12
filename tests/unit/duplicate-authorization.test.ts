import { describe, expect, it } from "vitest";

import { ORGANIZATION_ROLES } from "@/lib/auth/scope";
import { permissionsForRole, rolesHolding } from "@/lib/authorization/role-matrix";
import { FEATURE_FLAGS } from "@/lib/feature-flags/registry";
import { DUPLICATE_DETECTION_FLAG } from "@/modules/duplicates/capability";

/**
 * The two authorization facts #92's create path rests on, pinned where they
 * are pure data (PRD §21.3, §33, §36; CODING_STANDARDS 1.5, 8.1, 8.5).
 *
 * Neither is a rule this ticket writes — both are properties of
 * `src/lib/authorization/role-matrix.ts` and of the flag registry that the
 * registration route *relies* on. That is exactly why they are pinned: a
 * change to either would otherwise show up as a clerk quietly seeing records
 * they may not read, or as a flag that grants something.
 */

describe("detection on the create path needs no permission of its own", () => {
  /**
   * The registration route runs §42's matching for whoever holds
   * `org:resident:create`, and the candidates it answers with are resident
   * records — so the claim that no separate check is needed is the claim that
   * §21.3 already pairs the two grants.
   *
   * If a later matrix change breaks the pairing, this fails and the decision
   * gets taken again deliberately: either the route gains an
   * `org:duplicate:read` check, or the matrix keeps the pairing. What must not
   * happen is the pairing lapsing silently.
   */
  it("because every role that may register also holds org:duplicate:read (§21.3)", () => {
    const registrars = rolesHolding("org:resident:create");

    expect(registrars.length).toBeGreaterThan(0);

    for (const role of registrars) {
      expect(permissionsForRole(role), role).toContain("org:duplicate:read");
    }
  });

  /**
   * §42's barangay is a signal and not a filter, so a candidate can be a
   * record the clerk has no scope over — and the municipal employee who reads
   * across barangays is deliberately not the one who decides such a pair. The
   * route's `PENDING` outcome is written against this shape of the matrix.
   */
  it("and reading a candidate is not deciding one (§44, §7's story 18)", () => {
    expect(permissionsForRole("org:municipal_employee")).toContain("org:duplicate:read");
    expect(permissionsForRole("org:municipal_employee")).not.toContain(
      "org:duplicate:review",
    );
  });
});

/**
 * #94's edit path records §44's decisions the same way, which makes the same
 * claim about a wider set of roles — and one more, because an edit can meet a
 * pair the queue is already holding.
 */
describe("detection on the edit path needs no permission of its own either", () => {
  it("because every role that may edit also holds org:duplicate:read (§21.3)", () => {
    const editors = rolesHolding("org:resident:update");

    expect(editors.length).toBeGreaterThan(0);

    for (const role of editors) {
      expect(permissionsForRole(role), role).toContain("org:duplicate:read");
    }
  });

  /**
   * A correction can meet a pair somebody already filed `PENDING`, and an actor
   * whose scope holds both records settles it — `recordDuplicateDecisions`
   * writes the transition that §44's queue would otherwise have taken. That is
   * only *the same* authority if the matrix pairs the two grants, so it is
   * pinned rather than assumed: if it ever stops holding, this fails and the
   * decision gets taken again deliberately — either the edit route gains an
   * `org:duplicate:review` check, or the matrix keeps the pairing.
   */
  it("and settling a queued pair is an authority every editor already has", () => {
    for (const role of rolesHolding("org:resident:update")) {
      expect(permissionsForRole(role), role).toContain("org:duplicate:review");
    }
  });
});

describe("the duplicate_detection flag", () => {
  it("grants nothing: no role's permissions mention it (§33, CODING_STANDARDS 1.5)", () => {
    for (const role of ORGANIZATION_ROLES) {
      for (const permission of permissionsForRole(role)) {
        expect(permission).not.toContain(DUPLICATE_DETECTION_FLAG);
      }
    }
  });

  it("defaults off and is a municipality's own choice to make (§36, 5.2)", () => {
    expect(FEATURE_FLAGS[DUPLICATE_DETECTION_FLAG].defaultEnabled).toBe(false);
    expect(FEATURE_FLAGS[DUPLICATE_DETECTION_FLAG].delegable).toBe(true);
  });
});
