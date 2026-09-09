import { describe, expect, it } from "vitest";

import { ORGANIZATION_ROLES } from "@/lib/auth/scope";
import {
  ORGANIZATION_PERMISSIONS,
  hasPermission,
  requirePermission,
} from "@/lib/authorization/permissions";
import { AppError } from "@/lib/errors/app-error";
import {
  ROLE_PERMISSION_MATRIX,
  permissionsForRole,
  rolesHolding,
} from "@/lib/authorization/role-matrix";

/**
 * #56's matrix, pinned. Every expectation below is written out rather than
 * derived from the module under test: a test that computes the answer the same
 * way the production code does only proves the code agrees with itself, and
 * this file exists so that a role's permissions cannot change without the
 * change being deliberate (CODING_STANDARDS 8.5).
 *
 * This is the counterpart of the Clerk instance, not a substitute for it:
 * `pnpm clerk:roles:check` is what proves the instance grants what these
 * assertions say it should.
 */

const EXPECTED: Record<string, readonly string[]> = {
  "org:barangay_employee": [
    "org:resident:read",
    "org:resident:create",
    "org:resident:update",
    "org:duplicate:read",
    "org:duplicate:review",
    "org:report:read",
  ],
  "org:barangay_admin": [
    "org:resident:read",
    "org:resident:create",
    "org:resident:update",
    "org:resident:archive",
    "org:resident:restore",
    "org:user:read",
    "org:audit:read",
    "org:report:read",
    "org:duplicate:read",
    "org:duplicate:review",
    "org:duplicate:merge",
  ],
  "org:municipal_employee": [
    "org:resident:read",
    "org:report:read",
    "org:report:export",
    "org:duplicate:read",
    "org:audit:read",
  ],
  // Written out like the other three, not `[...ORGANIZATION_PERMISSIONS]`:
  // the module derives this role from that constant, so importing it here
  // would assert only that the constant equals itself, and a permission
  // dropped from §21.3 would take the assertion down with it.
  "org:municipal_admin": [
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
  ],
};

/**
 * The six permissions #56 reserves to the tenant's administrator. Named here
 * because each one is a way to change who may act or what the tenant is —
 * membership, the barangay list, and whether a delegable capability is on.
 */
const MUNICIPAL_ADMIN_ONLY = [
  "org:feature_flag:update",
  "org:user:invite",
  "org:user:update",
  "org:user:deactivate",
  "org:barangay:create",
  "org:barangay:update",
] as const;

describe("the role-permission matrix", () => {
  it("covers every one of §21.2's roles and no other key", () => {
    expect(Object.keys(ROLE_PERMISSION_MATRIX).sort()).toEqual([...ORGANIZATION_ROLES].sort());
  });

  it.each(Object.keys(EXPECTED))("gives %s exactly the permissions #56 declares", (role) => {
    expect([...permissionsForRole(role as keyof typeof ROLE_PERMISSION_MATRIX)].sort()).toEqual(
      [...EXPECTED[role]].sort(),
    );
  });

  it("gives the municipal administrator all 27 of §21.3, and §21.3 still has 27", () => {
    expect(permissionsForRole("org:municipal_admin").size).toBe(27);
    expect(ORGANIZATION_PERMISSIONS).toHaveLength(27);
  });

  it("draws every entry from §21.3's closed set", () => {
    const closed: readonly string[] = ORGANIZATION_PERMISSIONS;

    for (const role of ORGANIZATION_ROLES) {
      for (const permission of ROLE_PERMISSION_MATRIX[role]) {
        expect(closed).toContain(permission);
      }
    }
  });

  it("mentions no platform authority (§21.4)", () => {
    for (const role of ORGANIZATION_ROLES) {
      for (const permission of ROLE_PERMISSION_MATRIX[role]) {
        // The two authority systems stay separate: a platform permission is
        // checked against `super_admin` and can never arrive in an
        // organization token, so it is not expressible here at all.
        expect(permission.startsWith("org:")).toBe(true);
        expect(permission).not.toMatch(/^(municipality|platform)\./);
      }
    }
  });
});

describe("the municipal employee", () => {
  it("reads residents and mutates none of them (§78)", () => {
    const held = permissionsForRole("org:municipal_employee");

    expect(held.has("org:resident:read")).toBe(true);

    for (const mutation of [
      "org:resident:create",
      "org:resident:update",
      "org:resident:archive",
      "org:resident:restore",
    ] as const) {
      expect(held.has(mutation)).toBe(false);
    }
  });
});

describe("the reserved permissions", () => {
  it.each(MUNICIPAL_ADMIN_ONLY)("gives %s to the municipal administrator alone", (permission) => {
    expect(rolesHolding(permission)).toEqual(["org:municipal_admin"]);
  });

  it("puts org:feature_flag:update where §36's delegated write needs it", () => {
    // Phase 4 (#5) story 8: a delegable flag is writable by a municipal
    // administrator. Which flags are delegable is still the registry's
    // (ADR-0012); this is only the permission that write checks.
    expect(permissionsForRole("org:municipal_admin").has("org:feature_flag:update")).toBe(true);
    expect(permissionsForRole("org:municipal_admin").has("org:feature_flag:read")).toBe(true);
  });
});

describe("a barangay role", () => {
  it("holds no permission a municipal administrator does not", () => {
    // The matrix is a hierarchy in one direction only: nothing is delegated to
    // a barangay that the tenant's own administrator cannot also do.
    const administrator = permissionsForRole("org:municipal_admin");

    for (const role of ["org:barangay_admin", "org:barangay_employee"] as const) {
      for (const permission of permissionsForRole(role)) {
        expect(administrator.has(permission)).toBe(true);
      }
    }
  });

  it("gives the administrator everything the employee has, and more", () => {
    const employee = permissionsForRole("org:barangay_employee");
    const administrator = permissionsForRole("org:barangay_admin");

    for (const permission of employee) {
      expect(administrator.has(permission)).toBe(true);
    }

    expect(administrator.size).toBeGreaterThan(employee.size);
  });

  it("never invites, updates or deactivates a user (§56)", () => {
    for (const role of ["org:barangay_admin", "org:barangay_employee"] as const) {
      const held = permissionsForRole(role);

      expect(held.has("org:user:invite")).toBe(false);
      expect(held.has("org:user:update")).toBe(false);
      expect(held.has("org:user:deactivate")).toBe(false);
    }
  });
});

describe("the matrix through the check that reads it", () => {
  /**
   * The matrix is a statement about a session's permissions, and
   * `hasPermission` is what reads them (§21.3, CODING_STANDARDS 1.3). Asserting
   * through it rather than only over the data is what makes the denial real:
   * a permission absent from a role is a `requirePermission` that throws
   * `FORBIDDEN`, not merely a missing array entry (CODING_STANDARDS 8.2).
   */
  function sessionOf(role: keyof typeof ROLE_PERMISSION_MATRIX) {
    return {
      permissions: [...permissionsForRole(role)],
    } as unknown as Parameters<typeof hasPermission>[0];
  }

  it("lets a barangay employee create a resident and refuses them the archive", () => {
    const session = sessionOf("org:barangay_employee");

    expect(hasPermission(session, "org:resident:create")).toBe(true);
    expect(() => requirePermission(session, "org:resident:archive")).toThrow(AppError);
  });

  it("refuses a municipal employee every resident write (§78)", () => {
    const session = sessionOf("org:municipal_employee");

    expect(hasPermission(session, "org:resident:read")).toBe(true);

    for (const mutation of [
      "org:resident:create",
      "org:resident:update",
      "org:resident:archive",
      "org:resident:restore",
    ] as const) {
      expect(() => requirePermission(session, mutation)).toThrow(AppError);
    }
  });

  it("refuses everyone but the municipal administrator the reserved six", () => {
    for (const permission of MUNICIPAL_ADMIN_ONLY) {
      expect(hasPermission(sessionOf("org:municipal_admin"), permission)).toBe(true);

      for (const role of [
        "org:municipal_employee",
        "org:barangay_admin",
        "org:barangay_employee",
      ] as const) {
        expect(() => requirePermission(sessionOf(role), permission)).toThrow(AppError);
      }
    }
  });
});
