import { describe, expect, it } from "vitest";

import {
  BARANGAY_SCOPED_ROLES,
  MUNICIPALITY_WIDE_ROLES,
  ORGANIZATION_ROLES,
} from "@/lib/auth/scope";
import { inviteUserInput } from "@/modules/users/contract";

/**
 * #60's and #66's boundary, as pure schema (PRD §56.1, §21.2, §22.1,
 * CODING_STANDARDS 2.4, 8.1).
 *
 * Three things this contract has to get right, and all three are about what
 * never leaves the process: a role Clerk does not define, a second spelling of
 * an address that is already invited, and a barangay beside a role it means
 * nothing to.
 */

const BARANGAY = "01a08433-afb9-708e-84b1-eb74a6311c28";

const VALID = { emailAddress: "ana.reyes@sanroque.gov.ph", role: "org:barangay_admin" };

describe("the role an invitee joins with", () => {
  it.each(ORGANIZATION_ROLES)("accepts §21.2's %s", (role) => {
    expect(inviteUserInput.parse({ ...VALID, role })).toMatchObject({ role });
  });

  /**
   * The closed list is the whole point: §21.2's roles are Clerk's own custom
   * roles, so a role this build has never heard of is one Clerk cannot resolve
   * — it would come back as a missing resource and read to an administrator as
   * our fault rather than as their typo.
   */
  it.each([
    "org:super_admin",
    "org:municipal_administrator",
    "admin",
    "org:barangay_admin ",
    "",
  ])("refuses %o, which Clerk does not define", (role) => {
    expect(inviteUserInput.safeParse({ ...VALID, role }).success).toBe(false);
  });

  /**
   * The permission that reaches this route is `org:municipal_admin`'s alone
   * (§21.3), so inviting a second municipality-wide colleague is the
   * administrator's to do and is not narrowed here.
   */
  it("does not narrow the list to the barangay-scoped roles", () => {
    expect(inviteUserInput.safeParse({ ...VALID, role: "org:municipal_admin" }).success).toBe(
      true,
    );
  });
});

describe("the address an invitation is sent to", () => {
  /**
   * The normalization the duplicate refusal rests on: two spellings of one
   * mailbox have to arrive as one string, or the pending-invitation comparison
   * misses and a second invitation goes out (§56.1, §85).
   */
  it.each([
    ["Ana.Reyes@SanRoque.GOV.PH", "ana.reyes@sanroque.gov.ph"],
    ["  ana@sanroque.gov.ph  ", "ana@sanroque.gov.ph"],
    ["ANA@SANROQUE.GOV.PH", "ana@sanroque.gov.ph"],
  ])("normalizes %o to %o", (given, expected) => {
    expect(inviteUserInput.parse({ ...VALID, emailAddress: given })).toMatchObject({
      emailAddress: expected,
    });
  });

  it.each(["", "   ", "ana", "ana@", "@sanroque.gov.ph", "ana@sanroque", "ana reyes@x.ph"])(
    "refuses %o",
    (emailAddress) => {
      expect(inviteUserInput.safeParse({ ...VALID, emailAddress }).success).toBe(false);
    },
  );

  it("refuses an address longer than a mailbox can be", () => {
    const tooLong = `${"a".repeat(320)}@sanroque.gov.ph`;

    expect(inviteUserInput.safeParse({ ...VALID, emailAddress: tooLong }).success).toBe(false);
  });
});

/**
 * §56.1's scope, chosen in the same action as the role (#66, ADR-0017).
 *
 * The reversal of #60's decision, and the half of it that is enforced here: the
 * *combination* is a property of the two fields and needs no rows, so it is a
 * boundary check. That the id names one of this municipality's own active
 * barangays is a row, and `requireScopableBarangay` is where that is refused —
 * `tests/integration/user-invitation.test.ts` covers it at the route seam.
 */
describe("the barangay an invitee arrives in", () => {
  it.each(BARANGAY_SCOPED_ROLES)("accepts one for %s", (role) => {
    expect(inviteUserInput.parse({ ...VALID, role, barangayId: BARANGAY })).toMatchObject({
      role,
      barangayId: BARANGAY,
    });
  });

  /**
   * The criterion that keeps §56.1's guarantee: leaving it unchosen is legal,
   * and it resolves to null rather than to anything (CODING_STANDARDS 1.4).
   */
  it("defaults to none when it is not sent at all", () => {
    expect(inviteUserInput.parse(VALID)).toEqual({ ...VALID, barangayId: null });
  });

  it("accepts an explicit none", () => {
    expect(inviteUserInput.parse({ ...VALID, barangayId: null })).toMatchObject({
      barangayId: null,
    });
  });

  /**
   * A municipality-wide role reaches every barangay already, so a barangay
   * beside one narrows nothing and describes nothing. Refused rather than
   * dropped: dropping it would let a form send a choice and be told nothing
   * happened to it.
   */
  it.each(MUNICIPALITY_WIDE_ROLES)("refuses one for %s", (role) => {
    const parsed = inviteUserInput.safeParse({ ...VALID, role, barangayId: BARANGAY });

    expect(parsed.success).toBe(false);
    // Blamed on the control the administrator picked from (§85, ADR-0015).
    expect(parsed.error!.issues[0]!.path).toEqual(["barangayId"]);
  });

  it.each(MUNICIPALITY_WIDE_ROLES)("accepts %s with no barangay", (role) => {
    expect(inviteUserInput.safeParse({ ...VALID, role }).success).toBe(true);
  });

  it.each(["", "not-a-uuid", 7, {}])("refuses %o, which is not an id", (barangayId) => {
    expect(inviteUserInput.safeParse({ ...VALID, barangayId }).success).toBe(false);
  });
});

/**
 * The fields absent from the contract, which is where §14 lives on this
 * surface: the organization is the hostname's, and so is the municipality.
 * Asserted as *stripped* rather than refused, because zod's default is to drop
 * unknown keys — so what matters is that they cannot reach the typed value the
 * route passes inward.
 *
 * `barangayId` used to be on this list and deliberately is not any more (#66):
 * the barangay is now a field an administrator chooses. The municipality never
 * will be.
 */
describe("what a caller cannot name", () => {
  it.each(["municipalityId", "clerkOrgId", "organizationId", "status"])(
    "drops %s",
    (key) => {
      expect(inviteUserInput.parse({ ...VALID, [key]: BARANGAY })).toEqual({
        emailAddress: VALID.emailAddress,
        role: VALID.role,
        barangayId: null,
      });
    },
  );
});
