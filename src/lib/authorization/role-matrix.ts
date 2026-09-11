import { ORGANIZATION_PERMISSIONS, type OrganizationPermission } from "@/lib/authorization/permissions";
import { ORGANIZATION_ROLES, type OrganizationRole } from "@/lib/auth/scope";

/**
 * Which of §21.3's permissions each of §21.2's four roles holds — the single
 * written statement of it, and the source the Clerk instance is reconciled to
 * rather than the record of what it happens to grant (#56, ADR-0014, which
 * argues the whole design and is not restated here).
 *
 * This is half of authorization, the same half `hasPermission` answers: *may
 * this role do this at all*. Which rows is `resolveScope`'s (§22,
 * CODING_STANDARDS 1.3), and no entry below implies a scope.
 */

/**
 * The barangay's own staff.
 *
 * `org:duplicate:review` without `org:duplicate:merge`: a candidate is a
 * judgement they may record, but collapsing two residents into a survivor is
 * not (§53). No archive or restore either — §47's soft delete is the
 * administrator's.
 */
const BARANGAY_EMPLOYEE_PERMISSIONS = [
  "org:resident:read",
  "org:resident:create",
  "org:resident:update",
  "org:duplicate:read",
  "org:duplicate:review",
  "org:report:read",
] as const satisfies readonly OrganizationPermission[];

/**
 * The barangay's administrator: their employees' permissions, plus the ones
 * that make them accountable for the barangay rather than only productive in
 * it.
 *
 * Composed rather than restated, because "additionally carries" is what #56
 * declares and a permission added to the employee should not need remembering
 * twice.
 *
 * No `org:user:invite`, `update` or `deactivate`: membership is the
 * municipality's to grant (§56), so this role reads its users and changes none
 * of them. No `org:setting:*` either, in neither direction: §40's thresholds
 * are the whole municipality's policy and a barangay does not hold one of its
 * own, so a barangay administrator who is otherwise accountable for their unit
 * still reaches nothing here (#76, ADR-0021).
 */
const BARANGAY_ADMIN_PERMISSIONS = [
  ...BARANGAY_EMPLOYEE_PERMISSIONS,
  "org:resident:archive",
  "org:resident:restore",
  "org:user:read",
  "org:duplicate:merge",
  "org:audit:read",
] as const satisfies readonly OrganizationPermission[];

/**
 * Municipal staff: §78's "reads every barangay, mutates none".
 *
 * The four resident writes are absent, so the permission never reaches the
 * session and no handler written later can find it there.
 *
 * `org:duplicate:read` without `review`, because they are the readers who
 * *find* the cross-barangay duplicate and the barangay that owns the records
 * decides it.
 *
 * `org:setting:read` without `update` for the same shape of reason, and it is
 * the case that made §21.3 need two keys rather than one (#76, ADR-0021):
 * §40's classification is derived from the municipality's thresholds and is
 * stored nowhere (ADR-0020), so a consolidator reading a Senior has no way to
 * check the number that produced it unless they may read the setting. Moving
 * it is policy, and policy is the administrator's.
 */
const MUNICIPAL_EMPLOYEE_PERMISSIONS = [
  "org:resident:read",
  "org:report:read",
  "org:report:export",
  "org:duplicate:read",
  "org:audit:read",
  "org:setting:read",
] as const satisfies readonly OrganizationPermission[];

/**
 * The tenant's administrator: every organization permission §21.3 declares.
 *
 * Derived, so a further permission reaches the role whose whole definition is
 * *all of them* by being declared rather than by being remembered here — which
 * is how §21.3's two `org:setting:*` keys arrived at it in #76 without this
 * line changing.
 */
const MUNICIPAL_ADMIN_PERMISSIONS = ORGANIZATION_PERMISSIONS;

export const ROLE_PERMISSION_MATRIX: Readonly<
  Record<OrganizationRole, readonly OrganizationPermission[]>
> = {
  "org:municipal_admin": MUNICIPAL_ADMIN_PERMISSIONS,
  "org:municipal_employee": MUNICIPAL_EMPLOYEE_PERMISSIONS,
  "org:barangay_admin": BARANGAY_ADMIN_PERMISSIONS,
  "org:barangay_employee": BARANGAY_EMPLOYEE_PERMISSIONS,
};

/**
 * The permissions a role holds, as a set for membership tests.
 *
 * Deduplicated, because the two barangay lists compose: an entry repeated
 * through composition is one permission, and a reconciliation must not read it
 * as two grants.
 */
export function permissionsForRole(role: OrganizationRole): ReadonlySet<OrganizationPermission> {
  return new Set(ROLE_PERMISSION_MATRIX[role]);
}

/**
 * The roles holding a permission, in §21.2's declaration order.
 *
 * The matrix read the other way round, which is how the interesting questions
 * about it are phrased — "who may deactivate a user" — and how #56's
 * acceptance criteria are written.
 */
export function rolesHolding(permission: OrganizationPermission): readonly OrganizationRole[] {
  return ORGANIZATION_ROLES.filter((role) => permissionsForRole(role).has(permission));
}
