import type { RequestContext } from "@/lib/auth/request-context";
import { AppError } from "@/lib/errors/app-error";

/**
 * Clerk's organization permissions (PRD §21.3) and the check a tenant-owned
 * route makes against them.
 *
 * Pure, and free of Clerk and the database: the permissions were read once
 * during session resolution and live on the context (ADR-0002), so deciding
 * *may this user do this at all* is a set membership test that needs neither
 * (CODING_STANDARDS 8.1).
 *
 * This answers only half of authorization. §22 and CODING_STANDARDS 1.3 pair
 * it with the scope check — *to which rows* — which is `@/lib/auth/scope` and
 * the tenant predicate every repository applies.
 */

/**
 * §21.3's closed set, in Clerk's required `org:<resource>:<action>` format.
 * Closed so a route cannot check a permission Clerk never grants, which would
 * refuse everybody, or misspell one, which would grant everybody.
 */
export const ORGANIZATION_PERMISSIONS = [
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

export type OrganizationPermission = (typeof ORGANIZATION_PERMISSIONS)[number];

/**
 * Whether the actor holds a permission in the organization this request was
 * reconciled to (§20.1) — never in the one their token called active, because
 * the context already carries the reconciled organization's permissions.
 */
export function hasPermission(
  context: RequestContext,
  permission: OrganizationPermission,
): boolean {
  return context.permissions.includes(permission);
}

/**
 * `FORBIDDEN`, not `NOT_FOUND`: the actor is a member of this municipality and
 * already knows it exists, so saying they may not do this discloses nothing
 * about another tenant (CODING_STANDARDS 7.2). Which permission was missing
 * goes to the log, not to the caller (§85).
 */
export function requirePermission(
  context: RequestContext,
  permission: OrganizationPermission,
): void {
  if (!hasPermission(context, permission)) {
    throw new AppError("FORBIDDEN", {
      detail: `The actor does not hold ${permission}`,
      logFields: { missingPermission: permission },
    });
  }
}
