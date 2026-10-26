import { describe, expect, it } from "vitest";

import { ORGANIZATION_ROLES } from "@/lib/auth/scope";
import { ORGANIZATION_PERMISSIONS } from "@/lib/authorization/permissions";
import { permissionsForRole } from "@/lib/authorization/role-matrix";
import {
  planRoleReconciliation,
  resolveInstanceTarget,
  type InstancePermission,
  type InstanceRole,
} from "@/lib/authorization/role-reconciliation";

/**
 * The reconciliation's decisions, tested without an instance to reconcile
 * (CODING_STANDARDS 8.1). `scripts/clerk-role-matrix.mts` adds only the two
 * reads and the calls that execute a step.
 */

/** Every permission §21.3 declares, plus Clerk's own system ones. */
const PERMISSIONS: readonly InstancePermission[] = [
  ...ORGANIZATION_PERMISSIONS.map((key) => ({ key, id: `perm_${key}` })),
  { key: "org:sys_billing:read", id: "perm_sys_billing_read" },
  { key: "org:sys_memberships:read", id: "perm_sys_memberships_read" },
];

/** Clerk's built-in roles, which are no part of §21.2. */
const SYSTEM_ROLES: readonly InstanceRole[] = [
  { key: "org:admin", id: "role_admin", permissionKeys: ["org:sys_billing:read"] },
  { key: "org:member", id: "role_member", permissionKeys: ["org:sys_memberships:read"] },
];

function role(key: string, permissionKeys: readonly string[]): InstanceRole {
  return { key, id: `role_${key}`, permissionKeys };
}

/** The instance as it is once the matrix has been applied. */
function reconciled(): readonly InstanceRole[] {
  return [
    ...ORGANIZATION_ROLES.map((key) => role(key, [...permissionsForRole(key)])),
    ...SYSTEM_ROLES,
  ];
}

/** The instance #56 found: the administrator provisioned, the other three bare. */
function halfProvisioned(): readonly InstanceRole[] {
  return [
    role("org:municipal_admin", [...ORGANIZATION_PERMISSIONS]),
    role("org:municipal_employee", []),
    role("org:barangay_admin", []),
    role("org:barangay_employee", []),
    ...SYSTEM_ROLES,
  ];
}

describe("the plan against an already-correct instance", () => {
  it("is empty, so re-running changes nothing", () => {
    const plan = planRoleReconciliation({ roles: reconciled(), permissions: PERMISSIONS });

    expect(plan.steps).toEqual([]);
    expect(plan.blockers).toEqual([]);
  });

  it("leaves Clerk's own roles alone and says which", () => {
    const plan = planRoleReconciliation({ roles: reconciled(), permissions: PERMISSIONS });

    expect(plan.untouchedRoles).toEqual(["org:admin", "org:member"]);
  });
});

describe("the plan against the half-provisioned instance", () => {
  const plan = planRoleReconciliation({ roles: halfProvisioned(), permissions: PERMISSIONS });

  it("grants and revokes nothing on the administrator, which already held all 27", () => {
    expect(plan.steps.filter((step) => step.role === "org:municipal_admin")).toEqual([]);
  });

  it("grants each of the other three exactly its matrix, and only grants", () => {
    expect(plan.steps.every((step) => step.kind === "GRANT")).toBe(true);

    for (const role of ["org:municipal_employee", "org:barangay_admin", "org:barangay_employee"] as const) {
      const granted = plan.steps.filter((step) => step.role === role).map((step) => step.permission);

      expect(granted.sort()).toEqual([...permissionsForRole(role)].sort());
    }
  });

  it("addresses every step by the instance's own ids, so the executor resolves nothing", () => {
    for (const step of plan.steps) {
      expect(step.roleId).toBe(`role_${step.role}`);
      expect(step.permissionId).toBe(`perm_${step.permission}`);
    }
  });

  it("grants a permission once even where the matrix composes it twice", () => {
    // `org:barangay_admin` is built from the employee's list plus five more,
    // and a duplicate would be a second POST for an edge Clerk already has.
    const granted = plan.steps
      .filter((step) => step.role === "org:barangay_admin")
      .map((step) => step.permission);

    expect(new Set(granted).size).toBe(granted.length);
  });

  it("applies grants before revokes, so an interrupted run never strips a role", () => {
    const drifted = planRoleReconciliation({
      roles: [
        role("org:municipal_employee", ["org:resident:create"]),
        ...ORGANIZATION_ROLES.filter((key) => key !== "org:municipal_employee").map((key) =>
          role(key, [...permissionsForRole(key)]),
        ),
      ],
      permissions: PERMISSIONS,
    });

    const kinds = drifted.steps.map((step) => step.kind);

    expect(kinds.lastIndexOf("GRANT")).toBeLessThan(kinds.indexOf("REVOKE"));
  });
});

describe("drift the plan corrects", () => {
  it("revokes a permission the matrix does not declare, however privileged", () => {
    const plan = planRoleReconciliation({
      roles: [
        ...ORGANIZATION_ROLES.map((key) =>
          role(key, [
            ...permissionsForRole(key),
            ...(key === "org:municipal_employee" ? ["org:resident:update"] : []),
          ]),
        ),
        ...SYSTEM_ROLES,
      ],
      permissions: PERMISSIONS,
    });

    expect(plan.steps).toEqual([
      {
        kind: "REVOKE",
        role: "org:municipal_employee",
        roleId: "role_org:municipal_employee",
        permission: "org:resident:update",
        permissionId: "perm_org:resident:update",
      },
    ]);
  });

  it("revokes a system permission that found its way onto one of §21.2's roles", () => {
    const plan = planRoleReconciliation({
      roles: [
        ...ORGANIZATION_ROLES.map((key) =>
          role(key, [
            ...permissionsForRole(key),
            ...(key === "org:barangay_employee" ? ["org:sys_billing:read"] : []),
          ]),
        ),
        ...SYSTEM_ROLES,
      ],
      permissions: PERMISSIONS,
    });

    expect(plan.steps.map((step) => [step.kind, step.permission])).toEqual([
      ["REVOKE", "org:sys_billing:read"],
    ]);
  });
});

describe("what the plan refuses to guess", () => {
  it("reports an absent role rather than skipping it", () => {
    const plan = planRoleReconciliation({
      roles: reconciled().filter((instanceRole) => instanceRole.key !== "org:barangay_admin"),
      permissions: PERMISSIONS,
    });

    expect(plan.blockers).toEqual([{ kind: "ROLE_ABSENT", role: "org:barangay_admin" }]);
    expect(plan.steps).toEqual([]);
  });

  it("reports a held permission the instance's list does not carry, rather than skipping the revoke", () => {
    // The only path on which a run could report success while leaving a role
    // holding more than the matrix declares.
    const plan = planRoleReconciliation({
      roles: [
        ...ORGANIZATION_ROLES.map((key) =>
          role(key, [
            ...permissionsForRole(key),
            ...(key === "org:barangay_admin" ? ["org:something:unlisted"] : []),
          ]),
        ),
        ...SYSTEM_ROLES,
      ],
      permissions: PERMISSIONS,
    });

    expect(plan.blockers).toEqual([
      { kind: "PERMISSION_ABSENT", permission: "org:something:unlisted" },
    ]);
    expect(plan.steps).toEqual([]);
  });

  it("reports an absent permission once, however many roles declare it", () => {
    const plan = planRoleReconciliation({
      roles: halfProvisioned(),
      permissions: PERMISSIONS.filter(({ key }) => key !== "org:resident:read"),
    });

    expect(plan.blockers).toEqual([{ kind: "PERMISSION_ABSENT", permission: "org:resident:read" }]);
    // The rest of the plan is still computed, but the script exits on a
    // blocker rather than applying a partial matrix.
    expect(plan.steps.some((step) => step.permission === "org:resident:read")).toBe(false);
  });
});

describe("the instance a reconciliation may target", () => {
  it("allows the development instance", () => {
    expect(resolveInstanceTarget("dev")).toEqual({ kind: "ALLOWED", instance: "dev" });
  });

  it.each(["prod", "production", "PROD", "live"])("refuses %s (§Phase 12, #13)", (instance) => {
    expect(resolveInstanceTarget(instance).kind).toBe("REFUSED");
  });

  it("allows an explicitly opted-in production check but not implicit production writes", () => {
    expect(resolveInstanceTarget("prod", { allowProduction: true })).toEqual({ kind: "ALLOWED", instance: "prod" });
    expect(resolveInstanceTarget("prod", { allowProduction: true, apply: true }).kind).toBe("REFUSED");
    expect(resolveInstanceTarget("prod", { allowProduction: true, apply: true, confirmProduction: "dev" }).kind).toBe("REFUSED");
    expect(resolveInstanceTarget("prod", { allowProduction: true, apply: true, confirmProduction: "prod" })).toEqual({ kind: "ALLOWED", instance: "prod" });
    expect(resolveInstanceTarget("prod", { apply: true, confirmProduction: "prod" }).kind).toBe("REFUSED");
  });

  it.each(["production", "live", "PROD", " prod", "ins_123"])("refuses opted-in alias %s", (instance) => {
    expect(resolveInstanceTarget(instance, { allowProduction: true, apply: true, confirmProduction: "prod" }).kind).toBe("REFUSED");
  });

  it("refuses an instance id, which could be production's", () => {
    expect(resolveInstanceTarget("ins_3J0XCw76RcXBw5SW1oI1q5IAXcu").kind).toBe("REFUSED");
  });

  it("refuses an unnamed instance rather than inheriting the CLI's default", () => {
    expect(resolveInstanceTarget(undefined).kind).toBe("REFUSED");
    expect(resolveInstanceTarget("   ").kind).toBe("REFUSED");
  });
});
