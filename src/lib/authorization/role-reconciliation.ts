import { ORGANIZATION_ROLES, type OrganizationRole } from "@/lib/auth/scope";
import { ROLE_PERMISSION_MATRIX } from "@/lib/authorization/role-matrix";

/**
 * The difference between what the Clerk instance grants and what
 * `ROLE_PERMISSION_MATRIX` declares, computed as data (#56, ADR-0014).
 *
 * Pure, and free of Clerk, so everything that could be wrong about *which*
 * calls to make is testable without an instance to reconcile
 * (CODING_STANDARDS 8.1). `scripts/clerk-role-matrix.mts` is the thin half
 * that reads the instance and executes the steps. Idempotence is therefore a
 * property of the plan: against an already-correct instance it is empty.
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
 * A step the instance cannot express, because the role or permission object it
 * would address is not there. Provisioning those is §16.4's, done once per
 * instance; this reconciles the edges between them.
 *
 * Separate from the steps and fatal, because the alternative is a
 * reconciliation that reports success having skipped the half it could not
 * reach.
 */
export type ReconciliationBlocker =
  | { readonly kind: "ROLE_ABSENT"; readonly role: OrganizationRole }
  /**
   * `permission` is a `string` rather than an `OrganizationPermission`,
   * because a revoke raises this too: a role can hold a key the permission
   * list does not carry, and then the grant that would remove it cannot be
   * addressed either.
   */
  | { readonly kind: "PERMISSION_ABSENT"; readonly permission: string };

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
 * role holding less than both the matrix and the instance already agreed on.
 *
 * Revokes are computed against the matrix's exact list, including a Clerk
 * system permission that found its way onto one of §21.2's four roles: #56
 * asks that each role hold *exactly* what the matrix declares, and a role's
 * permissions being a superset is the drift a review of the matrix file would
 * not catch.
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

    // Read two ways from one source: in order, so a run's output reads as
    // §21.3 does, and as a set for the revoke pass's membership test.
    const declared = ROLE_PERMISSION_MATRIX[role];
    const declaredKeys: ReadonlySet<string> = new Set(declared);
    const held: ReadonlySet<string> = new Set(instanceRole.permissionKeys);

    for (const permission of declared) {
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
      if (declaredKeys.has(permission)) {
        continue;
      }

      const permissionId = permissionIds.get(permission);

      if (permissionId === undefined) {
        // The role holds a key the permission list does not carry, so the
        // revoke cannot be addressed. A blocker rather than a skipped step:
        // silently dropping it is the one path on which a run reports success
        // while leaving a role holding more than the matrix declares.
        blockers.push({ kind: "PERMISSION_ABSENT", permission });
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
 * By name rather than by id: an id would pass a name check while being
 * production's, and the ids belong to the linked application, which this has
 * no business reading. Widening the list is Phase 12's reviewable diff
 * (ADR-0014).
 */
export type InstanceTarget =
  | { readonly kind: "ALLOWED"; readonly instance: string }
  | { readonly kind: "REFUSED"; readonly reason: string };

const RECONCILABLE_INSTANCES: readonly string[] = ["dev"];

const PRODUCTION_ALIASES: readonly string[] = ["prod", "production", "live"];

export function resolveInstanceTarget(
  instance: string | undefined,
  options: { allowProduction?: boolean; apply?: boolean; confirmProduction?: string } = {},
): InstanceTarget {
  // #13: production is opt-in even for reads, and writes need a second,
  // verb-specific acknowledgement. Aliases and instance ids never opt in.
  if (instance === "prod" && options.allowProduction === true) {
    if (options.apply === true && options.confirmProduction !== "prod") {
      return { kind: "REFUSED", reason: "production writes require --confirm-production prod" };
    }
    return { kind: "ALLOWED", instance: "prod" };
  }
  if (instance === undefined || instance.trim() === "") {
    // No default: `clerk`'s own default is the linked application's resolved
    // instance, which is the one thing a reconciliation must not inherit.
    return { kind: "REFUSED", reason: "no instance was named; pass --instance dev" };
  }

  const named = instance.trim();

  if (PRODUCTION_ALIASES.includes(named.toLowerCase())) {
    return {
      kind: "REFUSED",
      reason: "production requires exact --instance prod --allow-production; writes also require --confirm-production prod (#13)",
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
