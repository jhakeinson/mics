import { OpenFeature } from "@openfeature/server-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RequestContext } from "@/lib/auth/request-context";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import { flagEvaluationContext } from "@/lib/feature-flags/evaluation-context";
import { FEATURE_FLAG_KEYS, type FeatureFlagKey } from "@/lib/feature-flags/registry";
import { ROLE_TARGETING_KEY } from "@/lib/feature-flags/targeting";

/**
 * The provider and the accessor, driven through the real OpenFeature SDK.
 *
 * The one thing replaced is the source — the function that would read
 * `feature_flags` — so §29's layering, §35's failsafes and §31's single
 * registration are exercised by the production classes over rows a test can
 * state. No database and no environment, which is what keeps this in the unit
 * project (CODING_STANDARDS 8.1); the same paths over real rows and a real
 * request are `tests/integration/feature-flag-route.test.ts`.
 */

const SAN_ROQUE = "0192f0e1-4c2a-7f3b-8a11-000000000001";
const EXAMPLE_CITY = "0192f0e1-4c2a-7f3b-8a11-000000000002";

const MUNICIPAL_ADMIN = "org:municipal_admin";
const BARANGAY_EMPLOYEE = "org:barangay_employee";

/**
 * The database client, replaced because it opens its connection from
 * `DATABASE_URL` at import time and the unit project deliberately loads no
 * environment. Nothing reaches it: every test binds a source of its own.
 */
vi.mock("@/db/client", () => ({ db: {} }));

// §30's environment is server configuration, and the unit project has none.
vi.mock("@/lib/env", () => ({
  serverEnv: () => ({ FEATURE_FLAG_ENVIRONMENT: "test", FEATURE_FLAG_FAILSAFE_DEFAULT: false }),
}));

const providerModule = await import("@/modules/feature-flags/provider");
const { evaluateFeatureFlag, evaluateFeatureFlags, registerFeatureFlagProvider } =
  await import("@/modules/feature-flags");
const { withFeatureFlagEvaluationScope } = await import(
  "@/modules/feature-flags/evaluation-scope"
);
// The reset is a test seam and is deliberately not on the module's barrel.
const { FEATURE_FLAG_DOMAIN, resetFeatureFlagProvider } = await import(
  "@/modules/feature-flags/accessor"
);

type FeatureFlagRecord = import("@/modules/feature-flags/repository").FeatureFlagRecord;
type FeatureFlagSource = import("@/modules/feature-flags/provider").FeatureFlagSource;

function row(values: Partial<FeatureFlagRecord> = {}): FeatureFlagRecord {
  return {
    key: "household_registry",
    municipalityId: null,
    environment: "test",
    enabled: false,
    config: null,
    updatedAt: new Date("2026-09-07T20:00:00.000Z"),
    ...values,
  };
}

function contextFor(overrides: Partial<RequestContext> = {}): TenantRequestContext {
  return {
    municipalityId: SAN_ROQUE,
    clerkUserId: "user_2admin",
    organizationId: "org_2sanroque",
    actorId: null,
    actorRole: MUNICIPAL_ADMIN,
    permissions: [],
    scope: { kind: "MUNICIPALITY" },
    correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
    ipAddress: null,
    userAgent: "vitest",
    ...overrides,
  } satisfies RequestContext as TenantRequestContext;
}

/** The rows every tenant reads, plus whatever a case adds. */
function sourceOf(...rows: FeatureFlagRecord[]): FeatureFlagSource {
  return (context) =>
    Promise.resolve(
      rows.filter(
        (candidate) =>
          candidate.municipalityId === null ||
          candidate.municipalityId === context.municipalityId,
      ),
    );
}

beforeEach(async () => {
  await resetFeatureFlagProvider();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await resetFeatureFlagProvider();
});

describe("the accessor", () => {
  it("answers §29's layers for the tenant the context names", async () => {
    registerFeatureFlagProvider(
      sourceOf(
        row({ enabled: false }),
        row({ municipalityId: SAN_ROQUE, enabled: true, config: { defaultView: "table" } }),
      ),
    );

    expect(await evaluateFeatureFlag(contextFor(), "household_registry")).toEqual({
      key: "household_registry",
      enabled: true,
      config: { defaultView: "table" },
    });

    // The same actor, the other tenant: the override is not theirs, so the
    // global default stands.
    expect(
      await evaluateFeatureFlag(contextFor({ municipalityId: EXAMPLE_CITY }), "household_registry"),
    ).toEqual({ key: "household_registry", enabled: false, config: null });
  });

  it("narrows a municipality-on flag by role (§27)", async () => {
    registerFeatureFlagProvider(
      sourceOf(
        row({ enabled: false }),
        row({
          municipalityId: SAN_ROQUE,
          enabled: true,
          config: { [ROLE_TARGETING_KEY]: [MUNICIPAL_ADMIN] },
        }),
      ),
    );

    expect(
      (await evaluateFeatureFlag(contextFor(), "household_registry")).enabled,
    ).toBe(true);
    expect(
      (
        await evaluateFeatureFlag(
          contextFor({ actorRole: BARANGAY_EMPLOYEE }),
          "household_registry",
        )
      ).enabled,
    ).toBe(false);
  });

  it("answers every declared key, so a page can hand the browser its capabilities", async () => {
    registerFeatureFlagProvider(sourceOf(row({ municipalityId: SAN_ROQUE, enabled: true })));

    const evaluated = await evaluateFeatureFlags(contextFor());

    // Derived from the registry rather than a literal: "every declared key" is
    // the claim, so a key added to §88 is covered by being declared (#92).
    expect(evaluated).toHaveLength(FEATURE_FLAG_KEYS.length);
    expect(evaluated.filter((flag) => flag.enabled).map((flag) => flag.key)).toEqual([
      "household_registry",
    ]);
  });
});

describe("§35's failsafe", () => {
  it("resolves an unknown key to the safe default rather than raising", async () => {
    registerFeatureFlagProvider(sourceOf(row({ key: "typo", enabled: true })));

    // Cast, because the registry closes the key set and a typo is a compile
    // error at a call site (#48). It can still arrive from a stale row or an
    // older client, and it must not activate anything.
    const evaluated = await evaluateFeatureFlag(contextFor(), "typo" as FeatureFlagKey);

    expect(evaluated).toEqual({ key: "typo", enabled: false, config: null });
  });

  it("resolves to the safe default when the provider throws", async () => {
    const failing: FeatureFlagSource = () => {
      throw new Error('relation "feature_flags" does not exist');
    };

    registerFeatureFlagProvider(failing);

    expect(await evaluateFeatureFlag(contextFor(), "household_registry")).toEqual({
      key: "household_registry",
      enabled: false,
      config: null,
    });
  });

  it("resolves to the safe default when the store rejects", async () => {
    registerFeatureFlagProvider(() => Promise.reject(new Error("ECONNREFUSED")));

    expect(
      (await evaluateFeatureFlag(contextFor(), "household_registry")).enabled,
    ).toBe(false);
  });

  it("refuses an evaluation made outside a request's scope", async () => {
    const flags = registerFeatureFlagProvider(
      sourceOf(row({ municipalityId: SAN_ROQUE, enabled: true })),
    );

    // Straight at the client, with no accessor to bind the resolved context.
    // There is no tenant to read rows for, and inventing one would be reading
    // some other request's (§15).
    const value = await flags.getBooleanValue(
      "household_registry",
      false,
      flagEvaluationContext(contextFor(), "test"),
    );

    expect(value).toBe(false);
  });

  it("refuses an evaluation context naming a municipality other than the tenant's", async () => {
    const flags = registerFeatureFlagProvider(
      sourceOf(row({ municipalityId: EXAMPLE_CITY, enabled: true })),
    );
    const context = contextFor();

    const value = await withFeatureFlagEvaluationScope(context, "test", () =>
      flags.getBooleanValue("household_registry", false, {
        // The retargeting attempt, made where a client cannot reach: even
        // here it selects no rows. The tenant comes from the resolved
        // context, and a context that disagrees with it is refused to the
        // safe default (§14, CODING_STANDARDS 1.1).
        ...flagEvaluationContext(context, "test"),
        municipalityId: EXAMPLE_CITY,
      }),
    );

    expect(value).toBe(false);
  });

  it("refuses an evaluation context asserting a role other than the actor's", async () => {
    const flags = registerFeatureFlagProvider(
      sourceOf(
        row({
          municipalityId: SAN_ROQUE,
          enabled: true,
          config: { [ROLE_TARGETING_KEY]: [MUNICIPAL_ADMIN] },
        }),
      ),
    );
    // A barangay employee, whom §27's targeting leaves out of the rollout.
    const context = contextFor({ actorRole: BARANGAY_EMPLOYEE });

    const value = await withFeatureFlagEvaluationScope(context, "test", () =>
      flags.getBooleanValue("household_registry", false, {
        ...flagEvaluationContext(context, "test"),
        // Claiming the role that is in the rollout. Targeting only ever
        // narrows (ADR-0009), so this could not switch a flag on — but it
        // could carry an actor into a rollout, which is refused the same way a
        // claimed municipality is.
        role: MUNICIPAL_ADMIN,
      }),
    );

    expect(value).toBe(false);
  });

  it("hands back the caller's default for a type §28 does not store", async () => {
    const flags = registerFeatureFlagProvider(
      sourceOf(row({ municipalityId: SAN_ROQUE, enabled: true, config: { view: "table" } })),
    );
    const context = contextFor();

    const details = await withFeatureFlagEvaluationScope(context, "test", () =>
      flags.getStringDetails("household_registry", "off", flagEvaluationContext(context, "test")),
    );

    expect(details.value).toBe("off");
    expect(details.errorCode).toBe("TYPE_MISMATCH");
  });
});

describe("one read per evaluation (§34)", () => {
  it("answers a flag's boolean and its config from one read of the rows", async () => {
    const reads = vi.fn(sourceOf(row({ municipalityId: SAN_ROQUE, enabled: true })));

    registerFeatureFlagProvider(reads);

    await evaluateFeatureFlag(contextFor(), "household_registry");

    // Two evaluations, one read: the pair cannot straddle a write and report
    // one configuration's on-ness beside another's parameters.
    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("answers every declared key from one read too", async () => {
    const reads = vi.fn(sourceOf(row({ municipalityId: SAN_ROQUE, enabled: true })));

    registerFeatureFlagProvider(reads);

    await evaluateFeatureFlags(contextFor());

    expect(reads).toHaveBeenCalledTimes(1);
  });

  it("does not share a read between two requests", async () => {
    const reads = vi.fn(sourceOf(row({ municipalityId: SAN_ROQUE, enabled: true })));

    registerFeatureFlagProvider(reads);

    // Two contexts, even for the same tenant, are two requests. The scope is
    // identity-keyed for exactly this reason.
    await evaluateFeatureFlag(contextFor(), "household_registry");
    await evaluateFeatureFlag(contextFor(), "household_registry");

    expect(reads).toHaveBeenCalledTimes(2);
  });
});

describe("registration (§31)", () => {
  it("sets the provider once for the runtime, not once per evaluation", async () => {
    const setProvider = vi.spyOn(OpenFeature, "setProvider");
    const source = sourceOf(row({ municipalityId: SAN_ROQUE, enabled: true }));

    registerFeatureFlagProvider(source);

    await evaluateFeatureFlag(contextFor(), "household_registry");
    await evaluateFeatureFlag(contextFor(), "bulk_import");
    await evaluateFeatureFlags(contextFor({ municipalityId: EXAMPLE_CITY }));

    expect(setProvider).toHaveBeenCalledTimes(1);
  });

  it("hands out one client, bound to the MICS domain", () => {
    const first = registerFeatureFlagProvider(sourceOf());

    expect(registerFeatureFlagProvider(sourceOf())).toBe(first);
    expect(OpenFeature.getClient(FEATURE_FLAG_DOMAIN).metadata.domain).toBe(
      FEATURE_FLAG_DOMAIN,
    );
  });

  it("reports itself as the MICS provider, and as a server provider (§31)", () => {
    const provider = new providerModule.MicsFeatureFlagProvider(sourceOf());

    expect(provider.metadata.name).toBe(providerModule.FEATURE_FLAG_PROVIDER_NAME);
    expect(provider.runsOn).toBe("server");
  });
});
