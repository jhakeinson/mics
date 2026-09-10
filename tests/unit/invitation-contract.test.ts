import { describe, expect, it } from "vitest";

import { ORGANIZATION_ROLES } from "@/lib/auth/scope";
import { inviteUserInput } from "@/modules/users/contract";

/**
 * #60's boundary, as pure schema (PRD §56.1, §21.2, CODING_STANDARDS 2.4, 8.1).
 *
 * The two things this contract has to get right are both about what never
 * leaves the process: a role Clerk does not define, and a second spelling of an
 * address that is already invited.
 */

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
 * The fields absent from the contract, which is where §14 lives on this
 * surface: the organization is the hostname's, and the barangay is assigned
 * later (§56.1). Both are asserted as *stripped* rather than refused, because
 * zod's default is to drop unknown keys — so what matters is that they cannot
 * reach the typed value the route passes inward.
 */
describe("what a caller cannot name", () => {
  it.each(["municipalityId", "clerkOrgId", "organizationId", "barangayId", "status"])(
    "drops %s",
    (key) => {
      expect(inviteUserInput.parse({ ...VALID, [key]: "01a08433-afb9-708e-84b1-eb74a6311c28" })).toEqual(
        { emailAddress: VALID.emailAddress, role: VALID.role },
      );
    },
  );
});
