import { describe, expect, expectTypeOf, it } from "vitest";

import {
  hasPermission,
  isTenantRequestContext,
  type RequestContext,
  type TenantRequestContext,
} from "@/lib/auth/request-context";
import type { AuditRequestContext } from "@/modules/audit";

/**
 * The context type itself (ADR-0002): what it guarantees a caller, and what it
 * guarantees the audit writer.
 */

const MUNICIPALITY = "0192f0e1-4c2a-7f3b-8a11-000000000001";

function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    municipalityId: MUNICIPALITY,
    clerkUserId: "user_2abc",
    organizationId: "org_sanroque",
    actorId: null,
    actorRole: "org:municipal_employee",
    permissions: ["org:resident:read"],
    scope: { kind: "MUNICIPALITY" },
    correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3301",
    ipAddress: "203.0.113.7",
    userAgent: "vitest",
    ...overrides,
  };
}

describe("hasPermission", () => {
  it("answers from the permissions Clerk granted, and infers none from the role", () => {
    const employee = context({ permissions: ["org:resident:read"] });

    expect(hasPermission(employee, "org:resident:read")).toBe(true);
    // The role is `municipal_employee`; the permission is not in the token, so
    // it is not held, whatever the role's name suggests (§16.4, §21.3).
    expect(hasPermission(employee, "org:resident:update")).toBe(false);
  });

  it("holds nothing when the session carried no permissions", () => {
    expect(hasPermission(context({ permissions: [] }), "org:resident:read")).toBe(false);
  });
});

describe("isTenantRequestContext", () => {
  it("narrows a tenant request so a repository's predicate cannot be null", () => {
    const resolved = context();

    expect(isTenantRequestContext(resolved)).toBe(true);

    if (isTenantRequestContext(resolved)) {
      expectTypeOf(resolved.municipalityId).toEqualTypeOf<string>();
    }
  });

  it("rejects the platform's own hostname, which has no tenant (§20.2)", () => {
    expect(isTenantRequestContext(context({ municipalityId: null }))).toBe(false);
  });
});

describe("the audit writer's context", () => {
  it("is a view of this type, so a route hands its context straight in (#24, #26)", () => {
    // The reconciliation ticket #26 asked for: the writer's parameter is
    // derived from `RequestContext`, so the two cannot drift and no adapter
    // sits between a route and its audit row.
    expectTypeOf<RequestContext>().toExtend<AuditRequestContext>();
    expectTypeOf<TenantRequestContext>().toExtend<AuditRequestContext>();
  });
});
