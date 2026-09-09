import { describe, expect, it } from "vitest";

import type { RequestContext } from "@/lib/auth/request-context";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import type { FeatureFlagEnvironment } from "@/lib/feature-flags/environment";
import { ROLE_TARGETING_KEY, parseRoleTargeting } from "@/lib/feature-flags/targeting";
import type { FeatureFlagRecord } from "@/modules/feature-flags/repository";
import { resolveFeatureFlag } from "@/modules/feature-flags/resolution";

/**
 * §29's resolution order, against rows and nothing else.
 *
 * The order is the rule this ticket is about, and it is pure, so it is a unit
 * test (CODING_STANDARDS 8.1). What the same layering does to *real* rows —
 * that the query returns the tenant's overrides and the platform defaults and
 * no third thing — is `tests/integration/feature-flags.test.ts`, and what it
 * does to a real request is the route suite.
 */

const SAN_ROQUE = "0192f0e1-4c2a-7f3b-8a11-000000000001";
const ENVIRONMENT: FeatureFlagEnvironment = "test";

const MUNICIPAL_ADMIN = "org:municipal_admin";
const BARANGAY_EMPLOYEE = "org:barangay_employee";

function row(values: Partial<FeatureFlagRecord> = {}): FeatureFlagRecord {
  return {
    key: "household_registry",
    municipalityId: null,
    environment: ENVIRONMENT,
    enabled: false,
    config: null,
    updatedAt: new Date("2026-09-07T20:00:00.000Z"),
    ...values,
  };
}

/** The platform-wide default the seed writes for every declared key (§29). */
const globalRow = (enabled: boolean, config: unknown = null) =>
  row({ enabled, config });

/** One municipality's opinion about the same key. */
const overrideRow = (enabled: boolean, config: unknown = null) =>
  row({ municipalityId: SAN_ROQUE, enabled, config });

/**
 * The resolved context an evaluation runs under. The tenant and the role both
 * come from it and from nothing the evaluation carried, which is what the
 * provider proves before calling this.
 */
function asActor(role: string | null, municipalityId = SAN_ROQUE): TenantRequestContext {
  return {
    municipalityId,
    clerkUserId: "user_2admin",
    organizationId: "org_2sanroque",
    actorId: null,
    actorRole: role,
    permissions: [],
    scope: { kind: "MUNICIPALITY" },
    correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
    ipAddress: null,
    userAgent: "vitest",
  } satisfies RequestContext as TenantRequestContext;
}

describe("the layer below every row", () => {
  it("resolves a key nobody has configured to the registry's safe default (§35)", () => {
    expect(resolveFeatureFlag("household_registry", [], asActor(MUNICIPAL_ADMIN))).toEqual({
      enabled: false,
      config: null,
      layer: "REGISTRY_DEFAULT",
    });
  });

  it("ignores rows for another key entirely", () => {
    const rows = [row({ key: "bulk_import", enabled: true })];

    expect(resolveFeatureFlag("household_registry", rows, asActor(MUNICIPAL_ADMIN))).toMatchObject({
      enabled: false,
      layer: "REGISTRY_DEFAULT",
    });
  });
});

describe("the global default (§29)", () => {
  it("answers when the tenant has no override", () => {
    expect(resolveFeatureFlag("household_registry", [globalRow(true)], asActor(null))).toEqual({
      enabled: true,
      config: null,
      layer: "GLOBAL",
    });
  });

  it("carries the platform's configuration for the feature", () => {
    const resolved = resolveFeatureFlag(
      "bulk_import",
      [row({ key: "bulk_import", enabled: true, config: { maxImportRows: 5000 } })],
      asActor(null),
    );

    expect(resolved).toMatchObject({ enabled: true, config: { maxImportRows: 5000 } });
  });
});

describe("the municipality override (§29)", () => {
  it("switches a globally-off flag on for its own tenant", () => {
    const rows = [globalRow(false), overrideRow(true)];

    expect(resolveFeatureFlag("household_registry", rows, asActor(MUNICIPAL_ADMIN))).toEqual({
      enabled: true,
      config: null,
      layer: "MUNICIPALITY",
    });
  });

  it("is the resolved tenant's row, not whichever row carries a tenant", () => {
    const otherTenant = "0192f0e1-4c2a-7f3b-8a11-000000000002";
    const rows = [
      globalRow(false),
      row({ municipalityId: otherTenant, enabled: true }),
    ];

    // The repository's predicate means this cannot happen today
    // (CODING_STANDARDS 1.2). Selecting by the resolved tenant rather than by
    // "has a municipality" is what stops a later source from making it
    // silently wrong.
    expect(resolveFeatureFlag("household_registry", rows, asActor(MUNICIPAL_ADMIN))).toMatchObject({
      enabled: false,
      layer: "GLOBAL",
    });
  });

  it("switches a globally-on flag off again, which is §25's emergency disable", () => {
    const rows = [globalRow(true), overrideRow(false)];

    expect(resolveFeatureFlag("household_registry", rows, asActor(MUNICIPAL_ADMIN))).toMatchObject({
      enabled: false,
      layer: "MUNICIPALITY",
    });
  });

  it("replaces the platform's configuration when it states one of its own", () => {
    const rows = [
      row({ key: "bulk_import", enabled: true, config: { maxImportRows: 5000 } }),
      row({
        key: "bulk_import",
        municipalityId: SAN_ROQUE,
        enabled: true,
        config: { maxImportRows: 200 },
      }),
    ];

    expect(resolveFeatureFlag("bulk_import", rows, asActor(MUNICIPAL_ADMIN))).toMatchObject({
      config: { maxImportRows: 200 },
    });
  });

  it("inherits it when it states none, rather than clearing it", () => {
    const rows = [
      row({ key: "bulk_import", enabled: false, config: { maxImportRows: 5000 } }),
      row({ key: "bulk_import", municipalityId: SAN_ROQUE, enabled: true }),
    ];

    // Switched on for this tenant, still running the platform's parameters.
    expect(resolveFeatureFlag("bulk_import", rows, asActor(MUNICIPAL_ADMIN))).toMatchObject({
      enabled: true,
      config: { maxImportRows: 5000 },
      layer: "MUNICIPALITY",
    });
  });
});

describe("role targeting (§27, §29)", () => {
  const targeted = (roles: readonly string[]) => ({ [ROLE_TARGETING_KEY]: roles });

  it("narrows a municipality-on flag to the roles it names", () => {
    const rows = [globalRow(false), overrideRow(true, targeted([MUNICIPAL_ADMIN]))];

    expect(resolveFeatureFlag("household_registry", rows, asActor(MUNICIPAL_ADMIN))).toMatchObject({
      enabled: true,
      layer: "MUNICIPALITY",
    });

    // §27's worked example: the module is released to administrators before
    // the barangay staff who will use it day to day.
    expect(resolveFeatureFlag("household_registry", rows, asActor(BARANGAY_EMPLOYEE))).toEqual({
      enabled: false,
      config: targeted([MUNICIPAL_ADMIN]),
      layer: "ROLE_TARGETING",
    });
  });

  it("refuses an actor with no role at all (CODING_STANDARDS 1.4)", () => {
    const rows = [overrideRow(true, targeted([MUNICIPAL_ADMIN]))];

    expect(resolveFeatureFlag("household_registry", rows, asActor(null))).toMatchObject({
      enabled: false,
      layer: "ROLE_TARGETING",
    });
  });

  it("targets nobody when the list is empty, which is how a rollout starts", () => {
    const rows = [overrideRow(true, targeted([]))];

    expect(resolveFeatureFlag("household_registry", rows, asActor(MUNICIPAL_ADMIN))).toMatchObject({
      enabled: false,
      layer: "ROLE_TARGETING",
    });
  });

  it("never switches a flag on: targeting only ever subtracts", () => {
    const rows = [globalRow(false), overrideRow(false, targeted([MUNICIPAL_ADMIN]))];

    expect(resolveFeatureFlag("household_registry", rows, asActor(MUNICIPAL_ADMIN))).toMatchObject({
      enabled: false,
      layer: "MUNICIPALITY",
    });
  });

  it("inherits the global row's targeting when the override states no config", () => {
    const rows = [
      globalRow(false, targeted([MUNICIPAL_ADMIN])),
      overrideRow(true),
    ];

    expect(resolveFeatureFlag("household_registry", rows, asActor(BARANGAY_EMPLOYEE))).toMatchObject({
      enabled: false,
      layer: "ROLE_TARGETING",
    });
    expect(resolveFeatureFlag("household_registry", rows, asActor(MUNICIPAL_ADMIN))).toMatchObject({
      enabled: true,
    });
  });

  it("leaves a flag alone when its config targets no role", () => {
    const rows = [overrideRow(true, { maxImportRows: 5000 })];

    expect(resolveFeatureFlag("household_registry", rows, asActor(BARANGAY_EMPLOYEE))).toMatchObject({
      enabled: true,
      layer: "MUNICIPALITY",
    });
  });
});

describe("reading the targeting out of §28's config", () => {
  it.each([
    ["no config at all", null],
    ["a config with no roles key", { maxImportRows: 5000 }],
    ["roles that are not an array", { [ROLE_TARGETING_KEY]: "org:municipal_admin" }],
    ["an array holding something that is not a role", { [ROLE_TARGETING_KEY]: [1] }],
    ["a config that is not an object", ["org:municipal_admin"]],
  ])("reads %s as no targeting (CODING_STANDARDS 2.1)", (_case, config) => {
    expect(parseRoleTargeting(config)).toBeNull();
  });

  it("reads a list of roles as the list of roles", () => {
    expect(parseRoleTargeting({ [ROLE_TARGETING_KEY]: [MUNICIPAL_ADMIN] })).toEqual([
      MUNICIPAL_ADMIN,
    ]);
  });
});
