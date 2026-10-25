import type { DomainPayload } from "@/app/api/domains/payload";

/**
 * What a press of "check again" actually did (#142, criterion 3).
 *
 * `POST /api/domains/[id]/verify` answers `200` with the row whether or not it
 * looked anything up: inside the minimum interval it returns the stored result
 * and performs no lookup at all (#138's decision, `withinMinimumInterval`). The
 * route says so the one way it can — the timestamp of the half it would have
 * checked **did not move** — and this reads that, so a refused press is
 * explained rather than looking like a check that found the same thing again.
 *
 * Which timestamp depends on which half the press reached: an unproven domain
 * is checked against DNS (`verificationCheckedAt`), and a proven, dark one goes
 * straight to the hosting provider (`activationAttemptedAt`) without a lookup.
 *
 * A given-up domain is never refused — the forced check is the exception the
 * interval makes for it (#140) — and a status that moved is news whatever the
 * timestamps say.
 */
export type RecheckOutcome =
  | { readonly kind: "CHECKED" }
  | {
      /** The stored result was returned; nothing was checked. */
      readonly kind: "TOO_SOON";
      /**
       * Which half the press reached: DNS for an unproven domain, the hosting
       * provider for a proven, dark one — so the explanation names the right
       * thing.
       */
      readonly half: "VERIFICATION" | "ACTIVATION";
      /** When a press will next perform a check, as an ISO timestamp. */
      readonly retryAt: string;
    };

type RecheckFields = Pick<
  DomainPayload,
  | "status"
  | "isVerified"
  | "verificationCheckedAt"
  | "verificationGivenUpAt"
  | "activationAttemptedAt"
>;

function stampOf(domain: RecheckFields): string | null {
  return domain.isVerified ? domain.activationAttemptedAt : domain.verificationCheckedAt;
}

export function recheckOutcome(
  before: RecheckFields,
  after: RecheckFields,
  /** `MINIMUM_VERIFICATION_INTERVAL_MS`, handed down from the server. */
  minimumIntervalMs: number,
): RecheckOutcome {
  if (before.verificationGivenUpAt !== null || before.status !== after.status) {
    return { kind: "CHECKED" };
  }

  const previous = stampOf(before);

  if (previous === null || stampOf(after) !== previous) {
    return { kind: "CHECKED" };
  }

  return {
    kind: "TOO_SOON",
    half: before.isVerified ? "ACTIVATION" : "VERIFICATION",
    retryAt: new Date(new Date(previous).getTime() + minimumIntervalMs).toISOString(),
  };
}
