import { describe, expect, it } from "vitest";

import {
  EMPTY_INVITE_VALUES,
  INVITE_ROLE_OPTIONS,
  inviteFieldErrors,
  inviteSubmission,
} from "@/app/settings/users/invite-form";
import { ORGANIZATION_ROLES } from "@/lib/auth/scope";
import { UNASSIGNED_BARANGAY } from "@/modules/users/contract";

/**
 * Tickets #65 and #66 (PRD §56.1, §21.2, §22.1, §85,
 * CODING_STANDARDS 1.6, 2.1): the invitation form's own decisions, without the
 * form.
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

const BARANGAY = "01a08433-afb9-708e-84b1-eb74a6311c28";

/** The form as an administrator who has typed nothing else would leave it. */
const values = (overrides: Record<string, string> = {}) => ({
  ...EMPTY_INVITE_VALUES,
  emailAddress: "ana@sanroque.gov.ph",
  role: "org:barangay_admin",
  ...overrides,
});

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
});

/**
 * §56.1's scope, chosen in the same action (#66, ADR-0017). This form used to
 * assert that it offered *no* barangay; the decision is reversed, and what has
 * to stay true is that an unchosen one is unchosen rather than defaulted.
 */
describe("the barangay the form sends", () => {
  it("starts unchosen, so nothing defaults somebody into a scope", () => {
    expect(EMPTY_INVITE_VALUES.barangayId).toBe(UNASSIGNED_BARANGAY);
    expect(inviteSubmission(values())).toMatchObject({ ok: true, data: { barangayId: null } });
  });

  it("sends the one that was picked for a barangay-level role", () => {
    expect(inviteSubmission(values({ barangayId: BARANGAY }))).toMatchObject({
      ok: true,
      data: { barangayId: BARANGAY, role: "org:barangay_admin" },
    });
  });

  /**
   * The stale-choice case, and the reason the clearing is here rather than only
   * in the dialog's `disabled`: an administrator who picked a barangay and then
   * changed the role to a municipality-wide one can no longer see the value, and
   * the route refuses a barangay beside such a role (§22.1).
   */
  it.each(["org:municipal_admin", "org:municipal_employee"])(
    "clears a barangay picked before the role became %s",
    (role) => {
      expect(inviteSubmission(values({ role, barangayId: BARANGAY }))).toMatchObject({
        ok: true,
        data: { barangayId: null, role },
      });
    },
  );
});

describe("what the form sends", () => {
  it("normalizes the address the way the duplicate refusal compares it", () => {
    // The refusal of an already-invited address compares against Clerk's
    // normalized value, so a form that sent "  Ana@Example.COM " would sail
    // past it and issue a second invitation (§56.1).
    const submission = inviteSubmission(
      values({ emailAddress: "  Ana.Reyes@SanRoque.GOV.PH  " }),
    );

    expect(submission).toEqual({
      ok: true,
      data: {
        emailAddress: "ana.reyes@sanroque.gov.ph",
        role: "org:barangay_admin",
        barangayId: null,
      },
    });
  });

  it("carries no municipality and no organization", () => {
    // §14 in this surface: the organization is the hostname's tenant's, and
    // there is no field for it or for a municipality — so neither can be
    // smuggled through one. The barangay *is* a field now (#66), and it is the
    // only scope this form can name.
    const submission = inviteSubmission(values({ role: "org:municipal_employee" }));

    expect(submission.ok).toBe(true);
    expect(Object.keys(submission.ok ? submission.data : {}).sort()).toEqual([
      "barangayId",
      "emailAddress",
      "role",
    ]);
  });

  it("refuses a role §21.2 does not declare, against the role control", () => {
    const submission = inviteSubmission(values({ role: "org:super_admin" }));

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
    const submission = inviteSubmission(values({ emailAddress: "ana" }));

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

  /**
   * The three refusals about a barangay that the browser cannot produce for
   * itself: one outside the resolved tenant, one that has been deactivated, and
   * one beside a municipality-wide role (#66). Each belongs on the picker.
   */
  it.each([
    "Choose one of this municipality's barangays.",
    "This barangay is deactivated and no longer accepts records, so nobody can be assigned to it.",
    "A municipality-wide role already covers every barangay, so it cannot be assigned one.",
  ])("puts %o on the barangay picker", (message) => {
    expect(
      inviteFieldErrors({
        code: "VALIDATION_FAILED",
        message: "The information provided is not valid.",
        correlationId: CORRELATION_ID,
        fieldErrors: { barangayId: message },
      }),
    ).toEqual({ barangayId: message });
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
        fieldErrors: { municipalityId: "No.", clerkOrgId: "No." },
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
