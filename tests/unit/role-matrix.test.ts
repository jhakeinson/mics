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
    // #76: they read the threshold that produced a Senior classification and
    // cannot move it, which is the split §21.3 needed two keys for
    // (ADR-0021).
    "org:setting:read",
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
    "org:setting:read",
    "org:setting:update",
  ],
};

/**
 * The permissions reserved to the tenant's administrator. Named here because
 * each one is a way to change who may act or what the tenant is — membership,
 * the barangay list, whether a delegable capability is on, and #76's
 * classification thresholds, which redefine every resident's age group at once
 * (ADR-0020, ADR-0021).
 */
const MUNICIPAL_ADMIN_ONLY = [
  "org:feature_flag:update",
  "org:setting:update",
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

  it("gives the municipal administrator all 29 of §21.3, and §21.3 still has 29", () => {
    // 27 until #76, which added §21.3's two `org:setting:*` keys. The count is
    // pinned rather than derived so a permission cannot be added to the union
    // without the matrix being read again (CODING_STANDARDS 8.5).
    expect(permissionsForRole("org:municipal_admin").size).toBe(29);
    expect(ORGANIZATION_PERMISSIONS).toHaveLength(29);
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

  it("splits reading a setting from writing one (#76, ADR-0021)", () => {
    // The split is the reason §21.3 gained two keys rather than one: §40's
    // classification is derived and stored nowhere (ADR-0020), so a municipal
    // employee consolidating across barangays has to be able to see the
    // threshold behind a Senior citizen without being able to move it.
    expect(rolesHolding("org:setting:read")).toEqual([
      "org:municipal_admin",
      "org:municipal_employee",
    ]);
    expect(rolesHolding("org:setting:update")).toEqual(["org:municipal_admin"]);
  });

  it("gives neither barangay role a setting grant in either direction (#76)", () => {
    for (const role of ["org:barangay_admin", "org:barangay_employee"] as const) {
      const held = permissionsForRole(role);

      // A barangay has no thresholds of its own: §40's pair is the whole
      // municipality's policy, so a barangay administrator who is otherwise
      // accountable for their unit still reaches nothing here.
      expect(held.has("org:setting:read")).toBe(false);
      expect(held.has("org:setting:update")).toBe(false);
    }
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

/**
 * Ticket #137's first acceptance criterion, second half: "a municipal
 * administrator's session carries them".
 *
 * The five `org:domain:*` keys are already in the enumeration above, which is
 * what makes them part of the matrix at all; this is the question asked
 * directly, because #137's routes refuse everybody if the answer is no and a
 * reader of that ticket should find the assertion rather than have to infer it
 * from a thirty-entry list.
 *
 * The *instance* half of the criterion is not a test's to answer and was
 * verified against the Clerk dev instance instead: `pnpm clerk:roles:check`
 * reports `dev: already matches the matrix; nothing to do`, and ADR-0014 makes
 * this file the authority the instance is reconciled to rather than the record
 * of what it happens to grant.
 */
describe("the domain permissions (§21.3, #137)", () => {
  const DOMAIN_PERMISSIONS = [
    "org:domain:read",
    "org:domain:create",
    "org:domain:verify",
    "org:domain:update",
    "org:domain:remove",
  ] as const;

  it.each(DOMAIN_PERMISSIONS)("puts %s in a municipal administrator's session", (permission) => {
    expect(permissionsForRole("org:municipal_admin").has(permission)).toBe(true);
  });

  it.each(DOMAIN_PERMISSIONS)("gives %s to no other role", (permission) => {
    // Story 14: where a tenant is served is not an ordinary employee's to
    // change, and a barangay's staff have no say in the municipality's address
    // at all.
    expect(rolesHolding(permission)).toEqual(["org:municipal_admin"]);
  });
});
