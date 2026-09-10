import { describe, expect, it } from "vitest";

import {
  EMPTY_INVITE_VALUES,
  INVITE_ROLE_OPTIONS,
  inviteFieldErrors,
  inviteSubmission,
} from "@/app/settings/users/invite-form";
import { ORGANIZATION_ROLES } from "@/lib/auth/scope";

/**
 * Ticket #65 (PRD §56.1, §21.2, §85, CODING_STANDARDS 1.6, 2.1): the
 * invitation form's own decisions, without the form.
 *
 * Two of them, and they are the whole of what a form decides: what the route is
 * sent, and where a refusal is shown. The messages themselves are not restated
 * here — they belong to `inviteUserInput`, which
 * `tests/unit/invitation-contract.test.ts` pins, and to the module that raises
 * the duplicate refusal. What is asserted is that the parse is the contract's
 * and that a server message lands against the field it came from.
 *
 * Nothing here is about enforcement. The route refuses the same bodies
 * independently, and `tests/integration/user-invitation.test.ts` is where that
 * is proved; duplicating those denials at this seam would only give them a
 * second place to be changed.
 */

const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3341";

describe("the roles the form offers", () => {
  it("is §21.2's closed set and nothing else", () => {
    // The acceptance criterion, at the seam that can be asserted without
    // opening a dialog: an option the contract refuses would be a choice the
    // route rejects, and a missing one would hide a role §21.3 says this
    // administrator may invite.
    expect(INVITE_ROLE_OPTIONS.map((option) => option.value)).toEqual([...ORGANIZATION_ROLES]);
  });

  it("names each of them the way the staff list does", () => {
    // The table's own words (`./labels`), so a role does not read as one thing
    // in the list and another in the form that set it (§91).
    expect(INVITE_ROLE_OPTIONS).toContainEqual({
      value: "org:barangay_admin",
      label: "Barangay Admin",
    });
    expect(INVITE_ROLE_OPTIONS.every((option) => option.label !== option.value)).toBe(true);
  });

  it("offers no barangay, because a member arrives without one (§56.1)", () => {
    // The absence that is the point of the ticket. The submission carries a
    // role and an address; a barangay is assigned afterwards, and inviting
    // somebody into a scope would invent an assignment nobody made.
    const submission = inviteSubmission({
      emailAddress: "ana@sanroque.gov.ph",
      role: "org:barangay_admin",
    });

    expect(submission.ok && "barangayId" in submission.data).toBe(false);
  });
});

describe("what the form sends", () => {
  it("normalizes the address the way the duplicate refusal compares it", () => {
    // The refusal of an already-invited address compares against Clerk's
    // normalized value, so a form that sent "  Ana@Example.COM " would sail
    // past it and issue a second invitation (§56.1).
    const submission = inviteSubmission({
      emailAddress: "  Ana.Reyes@SanRoque.GOV.PH  ",
      role: "org:barangay_admin",
    });

    expect(submission).toEqual({
      ok: true,
      data: { emailAddress: "ana.reyes@sanroque.gov.ph", role: "org:barangay_admin" },
    });
  });

  it("carries no municipality, organization or barangay", () => {
    // §14 in this surface: the organization is the hostname's tenant's, and a
    // barangay is assigned after the membership exists (§56.1). Neither has a
    // field, so neither can be smuggled through one.
    const submission = inviteSubmission({
      emailAddress: "ana@sanroque.gov.ph",
      role: "org:municipal_employee",
    });

    expect(submission.ok).toBe(true);
    expect(Object.keys(submission.ok ? submission.data : {}).sort()).toEqual([
      "emailAddress",
      "role",
    ]);
  });

  it("refuses a role §21.2 does not declare, against the role control", () => {
    const submission = inviteSubmission({
      emailAddress: "ana@sanroque.gov.ph",
      role: "org:super_admin",
    });

    expect(submission.ok).toBe(false);
    expect(submission.ok ? {} : submission.errors).toMatchObject({ role: expect.any(String) });
    expect(submission.ok ? {} : submission.errors).not.toHaveProperty("emailAddress");
  });

  it("asks for both before it sends anything", () => {
    // The empty form starts with no role chosen, so submitting it blames both
    // inputs rather than defaulting somebody into a role nobody picked.
    const submission = inviteSubmission(EMPTY_INVITE_VALUES);

    expect(submission.ok).toBe(false);
    expect(Object.keys(submission.ok ? {} : submission.errors).sort()).toEqual([
      "emailAddress",
      "role",
    ]);
  });

  it("refuses an address that is not one", () => {
    const submission = inviteSubmission({ emailAddress: "ana", role: "org:barangay_admin" });

    expect(submission.ok).toBe(false);
    expect(submission.ok ? {} : submission.errors).toMatchObject({
      emailAddress: expect.any(String),
    });
  });
});

describe("where a refusal is shown", () => {
  /**
   * The one thing the browser cannot decide for itself. Both of §56.1's
   * conflicts — already a member, already invited — are about the address that
   * was typed, so both belong on that input rather than in a toast the
   * administrator cannot act on (§85, ADR-0015).
   */
  it.each([
    "This municipality already has a member with this address.",
    "This address already has an invitation waiting. Revoke it before sending another.",
  ])("puts %o on the email input", (message) => {
    expect(
      inviteFieldErrors({
        code: "VALIDATION_FAILED",
        message: "The information provided is not valid.",
        correlationId: CORRELATION_ID,
        fieldErrors: { emailAddress: message },
      }),
    ).toEqual({ emailAddress: message });
  });

  it("drops a field name this build has no input for", () => {
    // It arrived over HTTP like any other body: a key from a newer deployment
    // is untrusted input and must not become a control with nowhere to go
    // (CODING_STANDARDS 2.1).
    expect(
      inviteFieldErrors({
        code: "VALIDATION_FAILED",
        message: "The information provided is not valid.",
        correlationId: CORRELATION_ID,
        fieldErrors: { barangayId: "Choose a barangay.", municipalityId: "No." },
      }),
    ).toBeNull();
  });

  it("leaves a refusal that blamed no input to §85's toast", () => {
    // A failure with nowhere to sit on the form has to be reported with its
    // correlation id rather than swallowed.
    expect(
      inviteFieldErrors({
        code: "FORBIDDEN",
        message: "You do not have permission to perform this action.",
        correlationId: CORRELATION_ID,
      }),
    ).toBeNull();
  });
});
