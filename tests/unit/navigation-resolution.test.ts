import { describe, expect, it } from "vitest";

import type { RequestContext } from "@/lib/auth/request-context";
import type { MaybeScope, OrganizationRole } from "@/lib/auth/scope";
import { ROLE_PERMISSION_MATRIX } from "@/lib/authorization/role-matrix";
import { DASHBOARD_FLAG } from "@/modules/dashboard/capability";
import { DUPLICATE_DETECTION_FLAG } from "@/modules/duplicates/capability";
import type { NavigationModel } from "@/modules/navigation/contract";
import {
  requiredTenantCapabilities,
  resolvePlatformNavigation,
  resolveTenantNavigation,
  type TenantNavigationCapabilities,
} from "@/modules/navigation/resolve";
import { ADVANCED_REPORTS_FLAG } from "@/modules/reports/capability";
import { RESIDENT_REGISTRY_FLAG } from "@/modules/residents/capability";

/**
 * Pure navigation resolution across §21.3's role matrix, §22.1's scope
 * hierarchy, §33's capability gates and §21.4's platform boundary
 * (CODING_STANDARDS 1.3, 1.4, 1.5, 5.2, 8.1, 8.2; ticket #45).
 */

const SAN_ROQUE_ID = "0192f0e1-4c2a-7f3b-8a11-000000000001";
const BARANGAY_ID = "0192f0e1-4c2a-7f3b-8a11-0000000000b1";

const ALL_FLAGS_ON: TenantNavigationCapabilities = {
  [DASHBOARD_FLAG]: true,
  [RESIDENT_REGISTRY_FLAG]: true,
  [DUPLICATE_DETECTION_FLAG]: true,
  [ADVANCED_REPORTS_FLAG]: true,
};

const ALL_FLAGS_OFF: TenantNavigationCapabilities = {
  [DASHBOARD_FLAG]: false,
  [RESIDENT_REGISTRY_FLAG]: false,
  [DUPLICATE_DETECTION_FLAG]: false,
  [ADVANCED_REPORTS_FLAG]: false,
};

function tenantContext(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    municipalityId: SAN_ROQUE_ID,
    clerkUserId: "user_2test",
    organizationId: "org_2sanroque",
    actorId: "0192f0e1-4c2a-7f3b-8a11-000000000002",
    actorRole: "org:municipal_admin",
    permissions: ROLE_PERMISSION_MATRIX["org:municipal_admin"],
    scope: { kind: "MUNICIPALITY" },
    correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
    ipAddress: null,
    userAgent: null,
    ...overrides,
  };
}

function roleContext(
  role: OrganizationRole,
  scope: MaybeScope,
): RequestContext {
  return tenantContext({
    actorRole: role,
    permissions: ROLE_PERMISSION_MATRIX[role],
    scope,
  });
}

function sectionSummary(model: NavigationModel | null) {
  if (model === null) {
    return null;
  }

  return model.sections.map((section) => ({
    label: section.label,
    hrefs: section.items.map((item) => item.href),
  }));
}

describe("tenant navigation across §21.3's four roles (all capabilities on)", () => {
  it("gives a municipal administrator Workspace without Register resident and all six Settings entries", () => {
    const model = resolveTenantNavigation(
      roleContext("org:municipal_admin", { kind: "MUNICIPALITY" }),
      ALL_FLAGS_ON,
    );

    expect(model?.kind).toBe("TENANT");
    expect(model?.label).toBe("Municipal navigation");
    expect(sectionSummary(model)).toEqual([
      {
        label: "Workspace",
        hrefs: [
          "/dashboard",
          "/residents",
          "/duplicates",
          "/duplicates/merges",
          "/reports",
          "/audit",
        ],
      },
      {
        label: "Settings",
        hrefs: [
          "/settings/branding",
          "/settings/barangays",
          "/settings/users",
          "/settings/thresholds",
          "/settings/feature-flags",
          "/settings/domains",
        ],
      },
    ]);
  });

  it("gives a municipal employee read-only Workspace entries and only Age classification in Settings", () => {
    const model = resolveTenantNavigation(
      roleContext("org:municipal_employee", { kind: "MUNICIPALITY" }),
      ALL_FLAGS_ON,
    );

    expect(sectionSummary(model)).toEqual([
      {
        label: "Workspace",
        hrefs: ["/dashboard", "/residents", "/duplicates", "/reports", "/audit"],
      },
      {
        label: "Settings",
        hrefs: ["/settings/thresholds"],
      },
    ]);
  });

  it("gives a barangay administrator all Workspace entries including Register resident and only Users in Settings", () => {
    const model = resolveTenantNavigation(
      roleContext("org:barangay_admin", { kind: "BARANGAY", barangayId: BARANGAY_ID }),
      ALL_FLAGS_ON,
    );

    expect(sectionSummary(model)).toEqual([
      {
        label: "Workspace",
        hrefs: [
          "/dashboard",
          "/residents",
          "/residents/new",
          "/duplicates",
          "/duplicates/merges",
          "/reports",
          "/audit",
        ],
      },
      {
        label: "Settings",
        hrefs: ["/settings/users"],
      },
    ]);
  });

  it("gives a barangay employee only their Workspace entries and omits the Settings section entirely", () => {
    const model = resolveTenantNavigation(
      roleContext("org:barangay_employee", { kind: "BARANGAY", barangayId: BARANGAY_ID }),
      ALL_FLAGS_ON,
    );

    expect(sectionSummary(model)).toEqual([
      {
        label: "Workspace",
        hrefs: [
          "/dashboard",
          "/residents",
          "/residents/new",
          "/duplicates",
          "/reports",
        ],
      },
    ]);
  });
});

describe("tenant navigation denials and scope boundaries (CODING_STANDARDS 1.3, 1.4, 8.2)", () => {
  it("returns null for an unassigned barangay user with no scope (§56.1)", () => {
    const context = roleContext("org:barangay_employee", null);

    expect(resolveTenantNavigation(context, ALL_FLAGS_ON)).toBeNull();
    expect(requiredTenantCapabilities(context)).toEqual([]);
  });

  it("returns null for a tenant member holding no permissions", () => {
    const context = tenantContext({ permissions: [] });

    expect(resolveTenantNavigation(context, ALL_FLAGS_ON)).toBeNull();
    expect(requiredTenantCapabilities(context)).toEqual([]);
  });

  it("returns null when given a platform context with no municipalityId", () => {
    const context = tenantContext({ municipalityId: null, organizationId: null });

    expect(resolveTenantNavigation(context, ALL_FLAGS_ON)).toBeNull();
    expect(requiredTenantCapabilities(context)).toEqual([]);
  });

  it("withholds municipality-wide Settings from a barangay-scoped actor even if permissions are present", () => {
    const context = tenantContext({
      permissions: ROLE_PERMISSION_MATRIX["org:municipal_admin"],
      scope: { kind: "BARANGAY", barangayId: BARANGAY_ID },
    });
    const settings = resolveTenantNavigation(context, ALL_FLAGS_ON)?.sections.find(
      (section) => section.id === "settings",
    );

    // Only `/settings/users` accepts a barangay scope; the other five require MUNICIPALITY.
    expect(settings?.items.map((item) => item.href)).toEqual(["/settings/users"]);
  });

  it("withholds Duplicates to merge when org:resident:update (contact grant) is missing (§73)", () => {
    const context = tenantContext({
      permissions: ["org:duplicate:read", "org:duplicate:merge"],
      scope: { kind: "MUNICIPALITY" },
    });
    const hrefs =
      resolveTenantNavigation(context, ALL_FLAGS_ON)?.sections.flatMap((s) =>
        s.items.map((i) => i.href),
      ) ?? [];

    expect(hrefs).toContain("/duplicates");
    expect(hrefs).not.toContain("/duplicates/merges");
  });
});

describe("feature flag gating and safe defaults (§33, ADR-0023, CODING_STANDARDS 1.5, 5.2)", () => {
  it("omits gated entries when flags are off while keeping core Reports, Audit trail and Settings", () => {
    const model = resolveTenantNavigation(
      roleContext("org:municipal_admin", { kind: "MUNICIPALITY" }),
      ALL_FLAGS_OFF,
    );

    expect(sectionSummary(model)).toEqual([
      {
        label: "Workspace",
        // Core reports stay offered when `advanced_reports` is off; `/audit` is ungated (ADR-0023).
        hrefs: ["/reports", "/audit"],
      },
      {
        label: "Settings",
        hrefs: [
          "/settings/branding",
          "/settings/barangays",
          "/settings/users",
          "/settings/thresholds",
          "/settings/feature-flags",
          "/settings/domains",
        ],
      },
    ]);
  });

  it("defaults omitted capability entries closed (CODING_STANDARDS 5.2)", () => {
    const model = resolveTenantNavigation(
      roleContext("org:barangay_employee", { kind: "BARANGAY", barangayId: BARANGAY_ID }),
      {},
    );

    expect(sectionSummary(model)).toEqual([
      {
        label: "Workspace",
        hrefs: ["/reports"],
      },
    ]);
  });

  it("returns null when every entry the actor holds permission for is turned off", () => {
    const context = tenantContext({
      permissions: ["org:resident:read"],
      scope: { kind: "BARANGAY", barangayId: BARANGAY_ID },
    });

    expect(resolveTenantNavigation(context, ALL_FLAGS_OFF)).toBeNull();
  });

  it("only requests flags needed by entries the actor can actually open, deduplicated", () => {
    const adminFlags = requiredTenantCapabilities(
      roleContext("org:municipal_admin", { kind: "MUNICIPALITY" }),
    );
    const residentOnlyFlags = requiredTenantCapabilities(
      tenantContext({
        permissions: ["org:resident:read", "org:resident:create"],
        scope: { kind: "BARANGAY", barangayId: BARANGAY_ID },
      }),
    );
    const auditOnlyFlags = requiredTenantCapabilities(
      tenantContext({
        permissions: ["org:audit:read", "org:branding:update"],
        scope: { kind: "MUNICIPALITY" },
      }),
    );

    // Core reports are always offered, so `advanced_reports` does not need evaluation.
    expect(adminFlags).toEqual([
      DASHBOARD_FLAG,
      RESIDENT_REGISTRY_FLAG,
      DUPLICATE_DETECTION_FLAG,
    ]);
    expect(residentOnlyFlags).toEqual([RESIDENT_REGISTRY_FLAG]);
    expect(auditOnlyFlags).toEqual([]);
  });
});

describe("platform navigation (§21.1, §21.4)", () => {
  it("resolves the four platform entries for a verified super_admin on the platform hostname", () => {
    const model = resolvePlatformNavigation({
      isSuperAdmin: true,
      municipalityId: null,
      organizationId: null,
    });

    expect(model?.kind).toBe("PLATFORM");
    expect(model?.label).toBe("Platform navigation");
    expect(sectionSummary(model)).toEqual([
      {
        label: "Platform",
        hrefs: [
          "/platform/municipalities",
          "/platform/domains",
          "/platform/feature-flags",
          "/platform/audit",
        ],
      },
    ]);
  });

  it("returns null for a signed-in user who is not a super_admin", () => {
    expect(
      resolvePlatformNavigation({
        isSuperAdmin: false,
        municipalityId: null,
        organizationId: null,
      }),
    ).toBeNull();
  });

  it("returns null on a tenant hostname even for a super_admin (§21.4)", () => {
    expect(
      resolvePlatformNavigation({
        isSuperAdmin: true,
        municipalityId: SAN_ROQUE_ID,
        organizationId: null,
      }),
    ).toBeNull();
    expect(
      resolvePlatformNavigation({
        isSuperAdmin: true,
        municipalityId: null,
        organizationId: "org_2sanroque",
      }),
    ).toBeNull();
  });
});
