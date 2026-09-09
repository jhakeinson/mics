import { ORGANIZATION_PERMISSIONS, type OrganizationPermission } from "@/lib/authorization/permissions";
import { ORGANIZATION_ROLES, type OrganizationRole } from "@/lib/auth/scope";

/**
 * Which of §21.3's permissions each of §21.2's four roles holds — the single
 * written statement of it (#56).
 *
 * It is here, in the repository, rather than only on the Clerk instance
 * because the instance is not reviewable: a role quietly gaining
 * `org:user:deactivate` in a dashboard is invisible to every diff and to every
 * test. Checked in, the same change is a line in this file, and the drift
 * between what the instance grants and what the platform intends becomes a
 * `--check` run rather than a discovery (`scripts/clerk-role-matrix.mts`).
 *
 * The values are `OrganizationPermission`, so a misspelling is a type error
 * rather than a role that silently grants nothing — which is the failure mode
 * worth designing against here, because Clerk would accept the misspelling as
 * a permission nobody holds and every check against it would refuse everybody.
 *
 * This is half of authorization, the same half `hasPermission` answers: *may
 * this role do this at all*. Which rows is `resolveScope`'s (§22,
 * CODING_STANDARDS 1.3), and no entry below implies a scope.
 */

/**
 * The barangay's own staff: the resident record is theirs to keep, within the
 * one barangay their scope resolves to (§22).
 *
 * No archive and no restore — §47's soft delete is the administrator's — and
 * `org:duplicate:review` without `org:duplicate:merge`: a candidate is a
 * judgement they may record, but collapsing two residents into a survivor is
 * not (§53).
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
 * The barangay's administrator: their employees' permissions, and the four
 * that make them accountable for the barangay rather than only productive in
 * it — the archive and restore of §47, seeing who their staff are, the merge
 * that ends a duplicate candidate, and the audit trail that records all of it.
 *
 * Composed from the employee's list rather than restated, because "a barangay
 * administrator additionally carries…" is how #56 states it, and a permission
 * added to the employee should not need remembering twice.
 *
 * Still no `org:user:invite`, `org:user:update` or `org:user:deactivate`:
 * membership is the municipality's to grant (§56), so this role reads its
 * users and changes none of them.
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
 * The consolidating half of the platform — every barangay's residents in one
 * view, the exports built off them, the duplicate candidates that only show up
 * across barangays, and the audit trail — with no resident write of any kind.
 * That is deliberately a property of this list and not only of a route
 * handler: `org:resident:create`, `update`, `archive` and `restore` are absent,
 * so the session of a municipal employee cannot carry them however a handler
 * is later written (CODING_STANDARDS 1.6 cuts both ways).
 *
 * `org:duplicate:read` without `review`, for the same reason: they are the
 * readers who *find* the cross-barangay duplicate, and the barangay that owns
 * the records decides it.
 */
const MUNICIPAL_EMPLOYEE_PERMISSIONS = [
  "org:resident:read",
  "org:report:read",
  "org:report:export",
  "org:duplicate:read",
  "org:audit:read",
] as const satisfies readonly OrganizationPermission[];

/**
 * The tenant's administrator: every organization permission §21.3 declares.
 *
 * Derived from the closed set rather than transcribed, so a permission added
 * to §21.3 reaches this role by declaring it — the alternative is a
 * twenty-seven-line copy that a twenty-eighth permission silently falls out
 * of, and the role whose whole definition is "all of them" would be the one
 * missing the new one.
 *
 * It is where `org:feature_flag:update` lives and the only place it lives.
 * That is Phase 4's requirement rather than this phase's invention: §36's
 * delegated administration needs a municipal administrator who may write a
 * flag for their own municipality. Which flags they may write is still the
 * flag definition's answer (ADR-0012), so holding the permission is not being
 * able to write a platform-controlled flag.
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
 * through composition is one permission, and the reconciliation must not read
 * it as two grants.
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
