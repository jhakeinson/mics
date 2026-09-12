import { describe, expect, it } from "vitest";

import {
  PLATFORM_PERMISSIONS,
  PLATFORM_REFUSAL_CODE,
  platformPermissionsOf,
  platformRefusalError,
  resolvePlatformAccess,
} from "@/lib/auth/platform";
import { BARANGAY_SCOPED_ROLES, MUNICIPALITY_WIDE_ROLES } from "@/lib/auth/scope";
import { ERROR_STATUS } from "@/lib/errors/codes";

/**
 * The platform-scope rule, tested without Clerk and without a request
 * (CODING_STANDARDS 8.1). The route-handler seam is
 * `tests/integration/platform-scope.test.ts`.
 */

/**
 * §21.3's organization permissions, written out here rather than imported: the
 * point of the assertion below is that no value from Clerk's organization
 * namespace is a platform permission, and importing a production list would
 * only prove the production list agrees with itself.
 */
const ORGANIZATION_PERMISSIONS = [
  "org:resident:read",
  "org:resident:create",
  "org:resident:update",
  "org:resident:archive",
  "org:resident:restore",
  "org:barangay:read",
  "org:barangay:create",
  "org:barangay:update",
  "org:user:read",
  "org:user:invite",
  "org:user:update",
  "org:user:deactivate",
  "org:audit:read",
  "org:report:read",
  "org:report:export",
  "org:branding:read",
  "org:branding:update",
  "org:domain:read",
  "org:domain:create",
  "org:domain:verify",
  "org:domain:update",
  "org:domain:remove",
  "org:duplicate:read",
  "org:duplicate:review",
  "org:duplicate:merge",
  "org:feature_flag:read",
  "org:feature_flag:update",
] as const;

const SUPER_ADMIN = {
  permission: "platform.feature_flag.update",
  isSuperAdmin: true,
  municipalityId: null,
  organizationId: null,
} as const;

describe("a platform permission", () => {
  it("is exactly §21.4's list", () => {
    expect([...PLATFORM_PERMISSIONS]).toEqual([
      "municipality.read",
      "municipality.create",
      "municipality.update",
      "municipality.archive",
      // §21.4's newest, and in the `municipality.*` family rather than the
      // `platform.*` one because the thing acted on is one municipality (#68).
      // Deliberately not §21.3's `org:user:invite`: that grant is a municipal
      // administrator's over their own hostname-resolved tenant, and neither
      // permission reaches the other's surface.
      "municipality.user.invite",
      "platform.feature_flag.read",
      "platform.feature_flag.update",
      // §46's platform trail (#108). In the `platform.*` family because the
      // surface is platform-wide — its row set is the entries that belong to no
      // municipality — and deliberately not §21.3's `org:audit:read`, which is
      // a member's grant over the trail of the tenant the hostname resolved.
      "platform.audit.read",
    ]);
  });

  it("is never an organization permission, and no organization permission is one (§21.4)", () => {
    for (const permission of PLATFORM_PERMISSIONS) {
      // Clerk's required key format is what an *organization* permission looks
      // like (§21.3); nothing here is in that namespace.
      expect(permission.startsWith("org:")).toBe(false);
      expect(ORGANIZATION_PERMISSIONS as readonly string[]).not.toContain(permission);
    }
  });

  it("is never an organization role either", () => {
    for (const role of [...MUNICIPALITY_WIDE_ROLES, ...BARANGAY_SCOPED_ROLES]) {
      expect(PLATFORM_PERMISSIONS as readonly string[]).not.toContain(role);
    }
  });

  it("is held by super_admin and by nobody else", () => {
    expect(platformPermissionsOf(true)).toEqual(PLATFORM_PERMISSIONS);
    expect(platformPermissionsOf(false)).toEqual([]);
  });
});

describe("platform access", () => {
  it("is granted to a super_admin with no tenant and no organization (§20.2)", () => {
    expect(resolvePlatformAccess(SUPER_ADMIN)).toEqual({ kind: "GRANTED" });
  });

  it("is granted for every one of §21.4's permissions, and for no other value", () => {
    for (const permission of PLATFORM_PERMISSIONS) {
      expect(resolvePlatformAccess({ ...SUPER_ADMIN, permission })).toEqual({ kind: "GRANTED" });
    }
  });

  it("is refused when the actor is not a super_admin, however the request arrived", () => {
    expect(resolvePlatformAccess({ ...SUPER_ADMIN, isSuperAdmin: false })).toEqual({
      kind: "REFUSED",
      reason: "PERMISSION_NOT_GRANTED",
    });
  });

  it("is refused to an organization-scoped request even when the actor is a super_admin", () => {
    // The domain alone never grants it, and it never grants a request that is
    // already being served inside a tenant (§20.2, §21.4).
    expect(
      resolvePlatformAccess({ ...SUPER_ADMIN, municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000001" }),
    ).toEqual({ kind: "REFUSED", reason: "TENANT_SCOPED" });

    expect(resolvePlatformAccess({ ...SUPER_ADMIN, organizationId: "org_2sanroque" })).toEqual({
      kind: "REFUSED",
      reason: "TENANT_SCOPED",
    });
  });

  it("refuses an organization member identically whichever organization it is", () => {
    const refusals = ["org_2sanroque", "org_2examplecity"].map((organizationId) =>
      resolvePlatformAccess({ ...SUPER_ADMIN, isSuperAdmin: false, municipalityId: "m", organizationId }),
    );

    expect(refusals[0]).toEqual(refusals[1]);
  });
});

describe("the platform refusal", () => {
  it("reports one code for every reason, so the wire says nothing about which (§15)", () => {
    expect(PLATFORM_REFUSAL_CODE).toBe("FORBIDDEN");
    expect(ERROR_STATUS[PLATFORM_REFUSAL_CODE]).toBe(403);

    for (const reason of ["PERMISSION_NOT_GRANTED", "TENANT_SCOPED"] as const) {
      const error = platformRefusalError(reason);

      expect(error.code).toBe(PLATFORM_REFUSAL_CODE);
      // The reason is for the log, beside the correlation id (§85, §86), and
      // under the field name every other refusal logs under.
      expect(error.logFields).toMatchObject({ refusalReason: reason });
    }
  });
});
