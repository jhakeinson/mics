import { ORGANIZATION_ROLES, type OrganizationRole } from "@/lib/auth/scope";
import type { OrganizationPermission } from "@/lib/authorization/permissions";
import { ROLE_PERMISSION_MATRIX, permissionsForRole } from "@/lib/authorization/role-matrix";

/**
 * The difference between what the Clerk instance grants and what
 * `ROLE_PERMISSION_MATRIX` declares, computed as data (#56).
 *
 * Pure, and free of Clerk: the interesting part of a reconciliation is what it
 * decided to do, and CODING_STANDARDS 8.1 wants that testable without an
 * instance to reconcile. `scripts/clerk-role-matrix.mts` is the thin half that
 * reads the instance and executes the steps; everything that could be wrong
 * about *which* steps is here.
 *
 * Idempotence is a property of the plan rather than of the executor: run
 * against an already-correct instance the plan is empty, so "changes nothing"
 * is something a test can assert rather than something an operator has to
 * observe.
 */

/** A role as the instance has it. `permissionKeys` are Clerk's, not narrowed. */
export type InstanceRole = {
  readonly key: string;
  readonly id: string;
  readonly permissionKeys: readonly string[];
};

/** A permission as the instance has it: its key, and the id the grant needs. */
export type InstancePermission = {
  readonly key: string;
  readonly id: string;
};

/**
 * One call to make. `roleId` and `permissionId` are the instance's, so the
 * executor resolves nothing: a step that could not be addressed became a
 * blocker instead of a step.
 */
export type ReconciliationStep = {
  readonly kind: "GRANT" | "REVOKE";
  readonly role: OrganizationRole;
  readonly roleId: string;
  readonly permission: string;
  readonly permissionId: string;
};

/**
 * Something the matrix asks for that the instance cannot express — a role or a
 * permission §21.2 and §21.3 declare and Clerk has never been told about.
 *
 * Separate from the steps, and fatal, because the alternative is a
 * reconciliation that reports success having skipped the half it could not
 * reach. Provisioning the role and permission objects themselves is §16.4's,
 * done once per instance; this reconciles the edges between them.
 */
export type ReconciliationBlocker =
  | { readonly kind: "ROLE_ABSENT"; readonly role: OrganizationRole }
  | { readonly kind: "PERMISSION_ABSENT"; readonly permission: OrganizationPermission };

export type ReconciliationPlan = {
  readonly steps: readonly ReconciliationStep[];
  readonly blockers: readonly ReconciliationBlocker[];
  /**
   * The instance roles the plan deliberately does not touch — Clerk's own
   * `org:admin` and `org:member`, which are system roles carrying system
   * permissions and are no part of §21.2. Reported rather than merely skipped,
   * so a run says out loud what it left alone.
   */
  readonly untouchedRoles: readonly string[];
};

/**
 * The plan, from the instance's current state and nothing else.
 *
 * Grants precede revokes within a role, so an interrupted run never leaves a
 * role holding less than both the matrix and the instance agreed on.
 *
 * Revokes are computed against the matrix's exact list, including a system
 * permission that found its way onto one of §21.2's four roles: #56 asks that
 * each role hold *exactly* what the matrix declares, and a role's permissions
 * being a superset is the drift that a review of this file would not catch.
 */
export function planRoleReconciliation(instance: {
  readonly roles: readonly InstanceRole[];
  readonly permissions: readonly InstancePermission[];
}): ReconciliationPlan {
  const permissionIds = new Map(instance.permissions.map(({ key, id }) => [key, id]));
  const rolesByKey = new Map(instance.roles.map((role) => [role.key, role]));

  const steps: ReconciliationStep[] = [];
  const blockers: ReconciliationBlocker[] = [];

  for (const role of ORGANIZATION_ROLES) {
    const instanceRole = rolesByKey.get(role);

    if (instanceRole === undefined) {
      blockers.push({ kind: "ROLE_ABSENT", role });
      continue;
    }

    const declared = permissionsForRole(role);
    const held = new Set(instanceRole.permissionKeys);

    // In the matrix's declared order, so a run's output reads as §21.3 does.
    for (const permission of ROLE_PERMISSION_MATRIX[role]) {
      if (held.has(permission)) {
        continue;
      }

      const permissionId = permissionIds.get(permission);

      if (permissionId === undefined) {
        blockers.push({ kind: "PERMISSION_ABSENT", permission });
        continue;
      }

      steps.push({ kind: "GRANT", role, roleId: instanceRole.id, permission, permissionId });
    }

    for (const permission of instanceRole.permissionKeys) {
      if (declared.has(permission as OrganizationPermission)) {
        continue;
      }

      const permissionId = permissionIds.get(permission);

      // A permission the role holds is on the instance by definition; the
      // fallback exists only because the lookup is typed as possibly absent.
      if (permissionId === undefined) {
        continue;
      }

      steps.push({ kind: "REVOKE", role, roleId: instanceRole.id, permission, permissionId });
    }
  }

  return {
    steps,
    // One `PERMISSION_ABSENT` per permission, however many roles wanted it.
    blockers: dedupeBlockers(blockers),
    untouchedRoles: instance.roles
      .map(({ key }) => key)
      .filter((key) => !(ORGANIZATION_ROLES as readonly string[]).includes(key)),
  };
}

function dedupeBlockers(
  blockers: readonly ReconciliationBlocker[],
): readonly ReconciliationBlocker[] {
  const seen = new Set<string>();

  return blockers.filter((blocker) => {
    const identity =
      blocker.kind === "ROLE_ABSENT"
        ? `ROLE_ABSENT:${blocker.role}`
        : `PERMISSION_ABSENT:${blocker.permission}`;

    if (seen.has(identity)) {
      return false;
    }

    seen.add(identity);
    return true;
  });
}

/**
 * Which Clerk instance a reconciliation may be pointed at.
 *
 * #56 reconciles the development instance and leaves production to §Phase 12,
 * and "production is provably untouched" is worth more as a refusal in the
 * code than as a note in a commit message: the `clerk` CLI defaults to
 * whichever instance the linked application resolves to, so a run with the
 * flag forgotten is exactly the accident to make impossible (AGENTS.md).
 *
 * Pure, and by name rather than by id, because the ids are the linked
 * application's and this has no business reading them.
 */
export type InstanceTarget =
  | { readonly kind: "ALLOWED"; readonly instance: string }
  | { readonly kind: "REFUSED"; readonly reason: string };

const RECONCILABLE_INSTANCES: readonly string[] = ["dev"];

const PRODUCTION_ALIASES: readonly string[] = ["prod", "production", "live"];

export function resolveInstanceTarget(instance: string | undefined): InstanceTarget {
  if (instance === undefined || instance.trim() === "") {
    // No default: `clerk`'s own default is the linked application's resolved
    // instance, which is the one thing a reconciliation must not inherit.
    return { kind: "REFUSED", reason: "no instance was named; pass --instance dev" };
  }

  const named = instance.trim();

  if (PRODUCTION_ALIASES.includes(named.toLowerCase())) {
    return {
      kind: "REFUSED",
      reason: "the production instance is provisioned by Phase 12 (#13), not by this reconciliation",
    };
  }

  if (!RECONCILABLE_INSTANCES.includes(named)) {
    // An instance id would pass a name check while being production's. Naming
    // the allowed instances instead means widening this list is the reviewable
    // diff that Phase 12 will make.
    return {
      kind: "REFUSED",
      reason: `only ${RECONCILABLE_INSTANCES.join(", ")} may be reconciled, not ${named}`,
    };
  }

  return { kind: "ALLOWED", instance: named };
}
