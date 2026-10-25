import { describe, expect, it } from "vitest";

import { recheckOutcome } from "@/app/settings/domains/recheck";
import {
  domainStatePresentation,
  isGivenUp,
  type DomainStateFields,
} from "@/components/domains/domain-state";
import {
  DOMAIN_ACTIVATION_FAILURE_VALUES,
  DOMAIN_VERIFICATION_FAILURE_VALUES,
} from "@/modules/audit/contract";

/**
 * Ticket #142, criteria 1, 3, 4 and 8: what each lifecycle state reads as, and
 * when a re-check press was refused by the minimum interval.
 *
 * Both are pure functions of the payload, so every state is driven here
 * without a database or a browser; `tests/e2e/domain-settings.spec.ts` is
 * where one of each is seen rendered.
 */

function custom(overrides: Partial<DomainStateFields> = {}): DomainStateFields {
  return {
    domainType: "CUSTOM_DOMAIN",
    status: "PENDING_VERIFICATION",
    verificationFailureReason: null,
    verificationGivenUpAt: null,
    activationFailureReason: null,
    activationFailureDetail: null,
    isProviderRejection: false,
    removedAt: null,
    ...overrides,
  };
}

describe("domainStatePresentation", () => {
  it("shows a platform subdomain as what it is, never as an unverified custom domain", () => {
    const state = domainStatePresentation(
      custom({ domainType: "PLATFORM_SUBDOMAIN", status: "ACTIVE" }),
    );

    expect(state.label).toBe("Platform subdomain");
    expect(state.tone).toBe("SERVING");
    expect(state.reasons.join(" ")).toMatch(/nothing to verify/);
  });

  it("shows a pending domain as waiting until a check fails, then with the reason", () => {
    expect(domainStatePresentation(custom())).toEqual({
      label: "Awaiting DNS verification",
      tone: "WAITING",
      reasons: [],
    });

    const failed = domainStatePresentation(
      custom({ verificationFailureReason: "TOKEN_MISMATCH" }),
    );

    expect(failed.tone).toBe("ACTION_NEEDED");
    expect(failed.reasons).toEqual([
      `Last check: ${DOMAIN_VERIFICATION_FAILURE_VALUES.TOKEN_MISMATCH}.`,
    ]);
  });

  it("shows a provider rejection with its reason and the provider's own words", () => {
    const state = domainStatePresentation(
      custom({
        status: "VERIFIED",
        activationFailureReason: "OWNED_ELSEWHERE",
        activationFailureDetail: "The domain is in use by another project.",
        isProviderRejection: true,
      }),
    );

    expect(state.label).toMatch(/rejected by the hosting provider/i);
    expect(state.tone).toBe("ACTION_NEEDED");
    expect(state.reasons).toEqual([
      `Rejected by the hosting provider: ${DOMAIN_ACTIVATION_FAILURE_VALUES.OWNED_ELSEWHERE}.`,
      "The provider said: “The domain is in use by another project.”",
    ]);
  });

  it("does not call a provider outage a rejection, and says there is nothing to do", () => {
    const state = domainStatePresentation(
      custom({ status: "VERIFIED", activationFailureReason: "PROVIDER_UNAVAILABLE" }),
    );

    expect(state.label).toBe("Verified, not yet serving");
    expect(state.tone).toBe("WAITING");
    expect(state.reasons.join(" ")).toMatch(/will be retried/);
    expect(state.reasons.join(" ")).not.toMatch(/Rejected/);
  });

  it.each([
    ["VERIFICATION_ABANDONED", "Verification given up", "NO_DNS_RECORD"],
    ["ACTIVATION_ABANDONED", "Activation given up", null],
  ] as const)("distinguishes %s from pending, with when it stopped", (status, label, reason) => {
    const state = domainStatePresentation(
      custom({
        status,
        verificationGivenUpAt: "2026-10-01T05:00:00.000Z",
        verificationFailureReason: reason,
      }),
    );

    expect(state.label).toBe(label);
    expect(state.tone).toBe("ACTION_NEEDED");
    expect(state.reasons[0]).toMatch(/Automatic checks stopped on 2026-10-01/);
    expect(isGivenUp({ status })).toBe(true);
  });

  it("shows a removed domain as removed, whatever its booleans say", () => {
    expect(
      domainStatePresentation(custom({ status: "VERIFIED", removedAt: "2026-10-01T00:00:00Z" })),
    ).toEqual({ label: "Removed", tone: "RETIRED", reasons: [] });
  });

  it("shows a serving custom domain as serving", () => {
    expect(domainStatePresentation(custom({ status: "ACTIVE" })).tone).toBe("SERVING");
    expect(isGivenUp({ status: "ACTIVE" })).toBe(false);
  });
});

describe("recheckOutcome", () => {
  const INTERVAL = 60_000;
  const CHECKED_AT = "2026-10-26T10:00:00.000Z";

  const pending = {
    status: "PENDING_VERIFICATION" as const,
    isVerified: false,
    verificationCheckedAt: CHECKED_AT,
    verificationGivenUpAt: null,
    activationAttemptedAt: null,
  };

  it("reads an unmoved check timestamp as refused by the interval, and says when to retry", () => {
    expect(recheckOutcome(pending, pending, INTERVAL)).toEqual({
      kind: "TOO_SOON",
      half: "VERIFICATION",
      retryAt: "2026-10-26T10:01:00.000Z",
    });
  });

  it("reads a moved timestamp as a check that ran", () => {
    expect(
      recheckOutcome(
        pending,
        { ...pending, verificationCheckedAt: "2026-10-26T10:05:00.000Z" },
        INTERVAL,
      ),
    ).toEqual({ kind: "CHECKED" });
  });

  it("reads a first check as a check, not a refusal", () => {
    expect(
      recheckOutcome(
        { ...pending, verificationCheckedAt: null },
        pending,
        INTERVAL,
      ),
    ).toEqual({ kind: "CHECKED" });
  });

  it("reads the provider half's timestamp for a verified, dark domain", () => {
    const dark = {
      ...pending,
      status: "VERIFIED" as const,
      isVerified: true,
      activationAttemptedAt: CHECKED_AT,
    };

    expect(recheckOutcome(dark, dark, INTERVAL)).toMatchObject({
      kind: "TOO_SOON",
      half: "ACTIVATION",
    });
    expect(
      recheckOutcome(dark, { ...dark, activationAttemptedAt: "2026-10-26T10:02:00.000Z" }, INTERVAL)
        .kind,
    ).toBe("CHECKED");
  });

  it("never reads a forced check on a given-up domain as refused", () => {
    const givenUp = {
      ...pending,
      status: "VERIFICATION_ABANDONED" as const,
      verificationGivenUpAt: "2026-10-20T00:00:00.000Z",
    };

    expect(recheckOutcome(givenUp, givenUp, INTERVAL).kind).toBe("CHECKED");
  });

  it("reads a status that moved as news, whatever the timestamps say", () => {
    expect(
      recheckOutcome(pending, { ...pending, status: "VERIFIED", isVerified: true }, INTERVAL).kind,
    ).toBe("CHECKED");
  });
});
