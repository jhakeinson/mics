import { describe, expect, it } from "vitest";

import {
  PLATFORM_INVITE_FIELDS,
  platformInviteFieldErrors,
} from "@/app/platform/municipalities/invite-form";
import {
  EMPTY_INVITE_VALUES,
  INVITE_ROLE_OPTIONS,
  inviteSubmission,
} from "@/app/settings/users/invite-form";
import { INVITE_USER_FIELDS } from "@/modules/users/contract";
import type { ApiErrorPayload } from "@/lib/errors/contract";

/**
 * §21.4's invitation form without the form (PRD §56.1, §85; #68).
 *
 * What it decides is the municipal form's decisions plus one input that form
 * does not have — and the point of the file is that the first half is *reused*
 * rather than restated, so the two surfaces cannot come to disagree about what
 * they send.
 */

const refusal = (fieldErrors: Record<string, string>): ApiErrorPayload => ({
  code: "VALIDATION_FAILED",
  message: "Some of the details you entered need correcting.",
  correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
  fieldErrors,
});

describe("what the platform form sends", () => {
  /**
   * The same contract §56's form parses, so the address is trimmed and
   * lowercased identically — which is what makes the table-side duplicate check
   * compare two spellings of one mailbox as one string.
   */
  it("is the municipal form's submission, unchanged", () => {
    const submission = inviteSubmission({
      emailAddress: "  Ana.Reyes@SanRoque.GOV.PH ",
      role: "org:barangay_admin",
      barangayId: "01a08433-afb9-708e-84b1-eb74a6311c28",
    });

    expect(submission).toEqual({
      ok: true,
      data: {
        emailAddress: "ana.reyes@sanroque.gov.ph",
        role: "org:barangay_admin",
        barangayId: "01a08433-afb9-708e-84b1-eb74a6311c28",
      },
    });
  });

  /** No field for a municipality: it is in the path, and naming it twice would
   * be two authorities for one fact (§14). */
  it("names no municipality", () => {
    const submission = inviteSubmission({
      emailAddress: "ana@sanroque.gov.ph",
      role: "org:municipal_admin",
      barangayId: "none",
    });

    expect(submission.ok).toBe(true);
    expect(submission.ok && submission.data).not.toHaveProperty("municipalityId");
  });

  /** §21.2's closed set, and `super_admin` is not in it — it is a platform role
   * held in Clerk user metadata, not an organization role (§21.1). */
  it("offers only organization roles", () => {
    expect(INVITE_ROLE_OPTIONS.map((option) => option.value)).toEqual([
      "org:municipal_admin",
      "org:municipal_employee",
      "org:barangay_admin",
      "org:barangay_employee",
    ]);
  });

  /** A pre-selected barangay would be this form choosing somebody's scope for
   * them; unchosen stays legal and means no access (CODING_STANDARDS 1.4). */
  it("starts with nothing chosen", () => {
    expect(EMPTY_INVITE_VALUES).toEqual({
      emailAddress: "",
      role: "",
      barangayId: "none",
    });
  });
});

describe("where a refusal is shown (§85, ADR-0015)", () => {
  it("owns every input the municipal form owns, and the municipality besides", () => {
    for (const field of INVITE_USER_FIELDS) {
      expect(PLATFORM_INVITE_FIELDS as readonly string[]).toContain(field);
    }

    expect(PLATFORM_INVITE_FIELDS as readonly string[]).toContain("municipalityId");
  });

  /**
   * The refusals only this surface can meet: a municipality that is archived,
   * has no organization, or has no hostname. Each names the operator action
   * that fixes it, so flattening them into §85's toast — which shows the
   * contract's generic sentence — would lose the one thing they are for.
   */
  it("keeps a message about the municipality rather than dropping it", () => {
    expect(
      platformInviteFieldErrors(
        refusal({ municipalityId: "San Roque has no hostname yet." }),
      ),
    ).toEqual({ municipalityId: "San Roque has no hostname yet." });
  });

  it("keeps the address and the barangay messages too", () => {
    expect(
      platformInviteFieldErrors(
        refusal({
          emailAddress: "already invited",
          barangayId: "not this municipality's",
        }),
      ),
    ).toEqual({
      emailAddress: "already invited",
      barangayId: "not this municipality's",
    });
  });

  /**
   * A key from a newer deployment arrived over HTTP like any other body, and
   * has no input here to attach to (CODING_STANDARDS 2.1).
   */
  it("drops a field this form does not own, and says so by answering null", () => {
    expect(platformInviteFieldErrors(refusal({ clerkOrgId: "nonsense" }))).toBeNull();
  });
});
