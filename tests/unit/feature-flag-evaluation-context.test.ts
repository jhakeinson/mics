import { describe, expect, expectTypeOf, it } from "vitest";

import type { RequestContext } from "@/lib/auth/request-context";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import {
  flagEvaluationContext,
  municipalityIdOf,
  roleOf,
  type FlagEvaluationContext,
} from "@/lib/feature-flags/evaluation-context";

/**
 * §30's context, and the claim in this ticket's title: a user cannot retarget
 * their own evaluation.
 *
 * The proof is structural rather than a check, and that is what these
 * assertions are about. The builder's only input is a resolved
 * `TenantRequestContext`, so there is no parameter through which a query
 * string, a body or an `x-mics-*` header could name a municipality — a
 * supplied one is not rejected, it has nowhere to arrive (§14,
 * CODING_STANDARDS 1.1). The request-level half of the same claim is
 * `tests/integration/feature-flag-route.test.ts`, which appends one to the URL
 * and gets the hostname's answer.
 */

const SAN_ROQUE = "0192f0e1-4c2a-7f3b-8a11-000000000001";
const EXAMPLE_CITY = "0192f0e1-4c2a-7f3b-8a11-000000000002";

function contextFor(overrides: Partial<RequestContext> = {}): TenantRequestContext {
  return {
    municipalityId: SAN_ROQUE,
    clerkUserId: "user_2admin",
    organizationId: "org_2sanroque",
    actorId: null,
    actorRole: "org:municipal_admin",
    permissions: ["org:audit:read"],
    scope: { kind: "MUNICIPALITY" },
    correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
    ipAddress: "203.0.113.7",
    userAgent: "vitest",
    ...overrides,
  } satisfies RequestContext as TenantRequestContext;
}

describe("the evaluation context", () => {
  it("takes each of §30's four values from its one trustworthy origin", () => {
    expect(flagEvaluationContext(contextFor(), "production")).toEqual({
      targetingKey: "user_2admin",
      municipalityId: SAN_ROQUE,
      role: "org:municipal_admin",
      environment: "production",
    });
  });

  it("carries nothing else about the actor", () => {
    const built = flagEvaluationContext(contextFor(), "test");

    // Not the permissions, and not the scope. A flag decides whether a
    // capability exists, never whether this user may invoke it (§33,
    // CODING_STANDARDS 1.5), so targeting on either would build the confusion
    // the rule forbids.
    expect(Object.keys(built).sort()).toEqual([
      "environment",
      "municipalityId",
      "role",
      "targetingKey",
    ]);
  });

  it("has no parameter a municipality could arrive through", () => {
    expectTypeOf(flagEvaluationContext).parameter(0).toEqualTypeOf<TenantRequestContext>();
    expectTypeOf<FlagEvaluationContext["municipalityId"]>().toEqualTypeOf<string>();

    // A context whose tenant may be absent cannot build one either: the
    // platform hostname has no tenant to target (§20.2), and `requireTenant`
    // deals with that at the route boundary.
    const withPlatformContext = () =>
      // @ts-expect-error — that is the compile error, not a check at runtime.
      flagEvaluationContext({ municipalityId: null } as RequestContext, "test");

    expect(withPlatformContext).toBeTypeOf("function");
  });

  it("names the tenant the request resolved to, whatever else is in play", () => {
    // The same signed-in actor, two hostnames. Nothing but the resolved
    // context decides which tenant is targeted.
    expect(flagEvaluationContext(contextFor(), "test").municipalityId).toBe(SAN_ROQUE);
    expect(
      flagEvaluationContext(contextFor({ municipalityId: EXAMPLE_CITY }), "test")
        .municipalityId,
    ).toBe(EXAMPLE_CITY);
  });

  it("carries a null role for a session reconciled to no organization (§20.1)", () => {
    expect(flagEvaluationContext(contextFor({ actorRole: null }), "test").role).toBeNull();
  });
});

describe("reading a merged context back", () => {
  it("reads what the builder wrote", () => {
    const built = flagEvaluationContext(contextFor(), "test");

    expect(municipalityIdOf(built)).toBe(SAN_ROQUE);
    expect(roleOf(built)).toBe("org:municipal_admin");
  });

  it.each([
    ["an empty context", {}],
    ["a municipality that is not a string", { municipalityId: 7 }],
    ["an explicit null", { municipalityId: null }],
  ])("reads %s as naming no municipality (CODING_STANDARDS 2.1)", (_case, context) => {
    expect(municipalityIdOf(context)).toBeNull();
  });

  it.each([
    ["an empty context", {}],
    ["a role that is not a string", { role: ["org:municipal_admin"] }],
  ])("reads %s as carrying no role, which denies targeting", (_case, context) => {
    expect(roleOf(context)).toBeNull();
  });
});
