import { describe, expect, it } from "vitest";

import { REFUSAL_CODES, sessionRefusalError } from "@/lib/auth/refusal";
import { ERROR_MESSAGES, ERROR_STATUS } from "@/lib/errors/codes";
import { mapErrorToContract } from "@/lib/errors/map";

/**
 * What a refused request is told. The reasons differ; the wire must not
 * distinguish the ones that would name a municipality (PRD §15,
 * CODING_STANDARDS 7.2).
 */

const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";

/** Every reason that is a statement about the hostname's tenant. */
const TENANT_REASONS = [
  "NO_TENANT",
  "NO_ACTIVE_ORGANIZATION",
  "NOT_A_MEMBER",
  // Clerk asserts the membership and the mirror has no row for it yet (§16.3).
  // A statement about our own webhook lag, so it must read on the wire exactly
  // like "no such municipality".
  "NOT_MIRRORED",
  "TENANT_NOT_PROVISIONED",
] as const;

const contract = (reason: Parameters<typeof sessionRefusalError>[0]) =>
  mapErrorToContract(sessionRefusalError(reason), CORRELATION_ID);

describe("a refusal about the tenant", () => {
  it("is byte-identical whichever reason produced it", () => {
    const [first, ...rest] = TENANT_REASONS.map((reason) => contract(reason));

    for (const other of rest) {
      expect(other.status).toEqual(first!.status);
      expect(other.body).toEqual(first!.body);
    }

    // And it is the wording that confirms nothing: §15's non-disclosing
    // refusal, shared with a record that does not exist at all.
    expect(first!.status).toBe(404);
    expect(first!.body.error.message).toBe(ERROR_MESSAGES.NOT_FOUND);
  });

  it("names no municipality anywhere in the response", () => {
    for (const reason of TENANT_REASONS) {
      expect(JSON.stringify(contract(reason).body)).not.toContain(reason);
    }
  });

  it("puts the reason in the log instead, under the request's id (§86)", () => {
    const mapped = contract("NOT_A_MEMBER");

    expect(mapped.log.level).toBe("warn");
    expect(mapped.log.fields).toMatchObject({ refusalReason: "NOT_A_MEMBER" });
    expect(mapped.body.error.correlationId).toBe(CORRELATION_ID);
  });
});

describe("a refusal about the caller's own session", () => {
  it("says so, because it discloses nothing about tenants", () => {
    // Both are checked before the hostname is looked at, so the answer is the
    // same on every hostname and cannot be used to probe for municipalities.
    expect(contract("UNAUTHENTICATED").status).toBe(ERROR_STATUS.UNAUTHENTICATED);
    expect(contract("ACCOUNT_INACTIVE").status).toBe(ERROR_STATUS.FORBIDDEN);
  });
});

describe("the refusal table", () => {
  it("reports every reason as a client failure, never as a server fault", () => {
    for (const code of Object.values(REFUSAL_CODES)) {
      expect(ERROR_STATUS[code as keyof typeof ERROR_STATUS]).toBeLessThan(500);
    }
  });

  it("never reports a refusal as TENANT_NOT_RESOLVED", () => {
    // That code is a 400 that says "we do not serve this name", which would
    // separate an unknown hostname from a municipality the caller does not
    // belong to — the distinction §15 exists to deny them. See the code's own
    // comment in `src/lib/errors/codes.ts`.
    expect(Object.values(REFUSAL_CODES)).not.toContain("TENANT_NOT_RESOLVED");
  });
});
