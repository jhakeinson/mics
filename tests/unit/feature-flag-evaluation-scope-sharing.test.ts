import { describe, expect, it, vi } from "vitest";

import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";

/**
 * One evaluation scope per process, not per module instance (#73, PRD §31,
 * §33, §35).
 *
 * Next gives a server component and a route handler separate module graphs, so
 * `@/modules/feature-flags` is instantiated more than once in one server —
 * while the OpenFeature provider is registered into the SDK's single global
 * registry, so the last instance to register answers every evaluation
 * thereafter. With an `AsyncLocalStorage` per module instance that combination
 * fails closed and says nothing: the page enters its instance's scope, the
 * provider reads the other instance's empty one, finds no tenant it can prove
 * and resolves §35's safe default. Every capability then reads as off on that
 * page — a 404 indistinguishable from a municipality that does not have the
 * module.
 *
 * It is invisible to every other test in the suite, because a suite that loads
 * the module once has only one instance of it. `vi.resetModules()` is what
 * produces the second one, which is why this file exists at all rather than an
 * assertion inside `feature-flag-observability.test.ts`.
 */

const CONTEXT = {
  municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000001",
  clerkUserId: "user_2clerk",
  organizationId: "org_2sanroque",
  actorId: null,
  actorRole: "org:barangay_employee",
  permissions: [],
  scope: { kind: "BARANGAY", barangayId: "0192f0e1-4c2a-7f3b-8a11-0000000000b1" },
  correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
  ipAddress: null,
  userAgent: null,
} as const satisfies TenantRequestContext;

/** A second, independent instantiation of the module — Next's second graph. */
async function freshInstance() {
  vi.resetModules();

  return import("@/modules/feature-flags/evaluation-scope");
}

describe("the feature flag evaluation scope", () => {
  it("is visible to a second instance of the module that did not enter it", async () => {
    const writer = await freshInstance();
    const reader = await freshInstance();

    // Two genuinely different module instances, or this test proves nothing.
    expect(reader).not.toBe(writer);

    // Nobody is inside a scope yet, from either instance's point of view.
    expect(writer.currentFeatureFlagEvaluationScope()).toBeNull();
    expect(reader.currentFeatureFlagEvaluationScope()).toBeNull();

    const seen = await writer.withFeatureFlagEvaluationScope(
      CONTEXT,
      "development",
      // The provider is the reader here: it belongs to whichever instance
      // registered last, and it has to see the scope the *page's* instance
      // entered.
      async () => reader.currentFeatureFlagEvaluationScope(),
    );

    expect(seen?.context).toBe(CONTEXT);
    expect(seen?.environment).toBe("development");
  });

  it("leaves nothing behind for either instance once the scope closes", async () => {
    const writer = await freshInstance();
    const reader = await freshInstance();

    await writer.withFeatureFlagEvaluationScope(CONTEXT, "development", async () => {
      expect(reader.currentFeatureFlagEvaluationScope()).not.toBeNull();
    });

    // The storage being shared must not make it outlive the call: a tenant
    // parked where another request could read it is the worst version of the
    // leak §15 is about.
    expect(writer.currentFeatureFlagEvaluationScope()).toBeNull();
    expect(reader.currentFeatureFlagEvaluationScope()).toBeNull();
  });
});
