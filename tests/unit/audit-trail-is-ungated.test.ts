import { describe, expect, it, vi } from "vitest";

import { requireAuditReader } from "@/app/api/audit-logs/authorize";
import type { RequestContext } from "@/lib/auth/request-context";
import { AppError } from "@/lib/errors/app-error";

/**
 * §46's trail answers to `org:audit:read` and the actor's scope, and to
 * nothing else (PRD §33, §46; ADR-0023, #102).
 *
 * Pinned as a unit test because the authorizer is now pure — the gate was the
 * one thing in it that read a row, and with that gone the whole of what it
 * requires is data (CODING_STANDARDS 8.1). The claim is not "the flag happens
 * to be on in the suites that read audit entries"; it is that there is no flag
 * to be on. Phase 4 gated this on `advanced_reports` and the consequence — a
 * municipality unable to read its own change history until somebody bought
 * reporting — is what #102 undid, so the regression worth catching is a later
 * ticket adding a gate back for the convenience of hiding a half-built history
 * view.
 *
 * **What actually catches that, and what does not.** Two things do, and
 * neither is an assertion about the absence of a `FEATURE_DISABLED` refusal —
 * that one would pass the day a flag defaulted on. The first is the
 * synchronous return, asserted below: `requireFeature` and `availableFeature`
 * are both async, so a gate awaited here forces the signature back and the
 * assertion fails. The second is the stubs, which throw rather than evaluate,
 * for the gate that is called and whose rejection is awaited. What neither
 * catches is a gate called and *not* awaited, which would be a floating
 * promise `eslint` refuses on its own.
 */

const gate = vi.hoisted(() => () => ({
  requireFeature: vi.fn(async () => {
    throw new Error("the audit trail must not consult a feature flag (ADR-0023)");
  }),
  availableFeature: vi.fn(async () => {
    throw new Error("the audit trail must not consult a feature flag (ADR-0023)");
  }),
}));

// Both the barrel and the file behind it, because a gate added back through
// either import is the same gate.
vi.mock("@/modules/feature-flags", gate);
vi.mock("@/modules/feature-flags/gate", gate);

const AUDIT_READ = "org:audit:read";

function contextOf(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000001",
    clerkUserId: "user_2admin",
    organizationId: "org_2sanroque",
    actorId: "0192f0e1-4c2a-7f3b-8a11-000000000002",
    actorRole: "org:municipal_admin",
    permissions: [AUDIT_READ],
    scope: { kind: "MUNICIPALITY" },
    correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
    ipAddress: "203.0.113.7",
    userAgent: "vitest",
    ...overrides,
  };
}

/** The code an `AppError` thrown by the authorizer carries, or the throw itself. */
function refusalCode(context: RequestContext): string {
  try {
    requireAuditReader(context);
  } catch (error) {
    if (error instanceof AppError) {
      return error.code;
    }

    throw error;
  }

  return "GRANTED";
}

describe("reading §46's trail requires a tenant, a permission and a scope", () => {
  it("grants the holder with a scope, consulting no capability", () => {
    const scoped = requireAuditReader(contextOf());

    // Synchronously, which is the assertion that a gate cannot be awaited back
    // in without this failing — see the note at the top.
    expect(scoped).not.toBeInstanceOf(Promise);
    expect(scoped.municipalityId).toBe("0192f0e1-4c2a-7f3b-8a11-000000000001");
    expect(scoped.scope).toEqual({ kind: "MUNICIPALITY" });
  });

  it("grants a barangay actor within their own barangay, consulting no capability", () => {
    const scoped = requireAuditReader(
      contextOf({
        actorRole: "org:barangay_admin",
        scope: { kind: "BARANGAY", barangayId: "0192f0e1-4c2a-7f3b-8a11-000000000003" },
      }),
    );

    expect(scoped.scope).toEqual({
      kind: "BARANGAY",
      barangayId: "0192f0e1-4c2a-7f3b-8a11-000000000003",
    });
  });

  it("refuses the actor who does not hold org:audit:read (§21.3)", () => {
    // A barangay employee, which is the role §21.3 withholds the permission
    // from — the requirement the ungating must not have loosened.
    expect(
      refusalCode(contextOf({ actorRole: "org:barangay_employee", permissions: [] })),
    ).toBe("FORBIDDEN");
  });

  it("refuses the holder who reaches no rows (§22.1, CODING_STANDARDS 1.4)", () => {
    expect(refusalCode(contextOf({ scope: null }))).toBe("FORBIDDEN");
  });

  it("refuses a request that names no tenant (§20.2, CODING_STANDARDS 1.1)", () => {
    // The platform's own hostname. §21.4 keeps a platform context free of
    // organization permissions and of a scope; this refuses before either is
    // consulted.
    expect(refusalCode(contextOf({ municipalityId: null }))).toBe("NOT_FOUND");
  });
});
