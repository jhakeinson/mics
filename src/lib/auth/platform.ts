/**
 * Platform scope: the operations that belong to `super_admin` rather than to
 * any one municipality (PRD §21.1, §21.4).
 *
 * Pure, and free of Clerk: the rule that decides §21.4 is one function of a
 * permission and three fields, and CODING_STANDARDS 8.1 wants it testable
 * without a request or a database. The Clerk read it needs is
 * `src/modules/auth/super-admin.ts`, and the seam that puts the two together
 * is `platformRoute` in `src/lib/api/platform-route.ts`.
 */
import { AppError } from "@/lib/errors/app-error";
import type { ErrorCode } from "@/lib/errors/codes";

/**
 * §21.4's permissions, in the PRD's own spelling.
 *
 * Note the namespace: no `org:` prefix, because Clerk's required key format
 * (§21.3) is precisely what an *organization* permission looks like. These are
 * not Clerk permissions at all — nothing in a token carries one, and nothing
 * grants one but the platform role.
 */
export const PLATFORM_PERMISSIONS = [
  "municipality.read",
  "municipality.create",
  "municipality.update",
  "municipality.archive",
  /**
   * Inviting somebody into a municipality the actor *names* (§56.1; #68).
   *
   * In the `municipality.*` family and not the `platform.*` one because the
   * thing being acted on is one municipality, as `municipality.update` is —
   * and deliberately not §21.3's `org:user:invite`, which is the municipal
   * administrator's grant over their own hostname-resolved tenant. The two are
   * different operations rather than one operation with two holders: a
   * municipal invite takes its municipality from the hostname and can take it
   * from nowhere else (§14, CODING_STANDARDS 1.1), and a platform invite has no
   * hostname to take one from, so it names it. Neither permission reaches the
   * other's surface.
   */
  "municipality.user.invite",
  "platform.feature_flag.read",
  "platform.feature_flag.update",
  /**
   * Reading §46's entries that belong to no municipality (#108).
   *
   * In the `platform.*` family and not the `municipality.*` one, by the
   * distinction the two families are drawn on above: `municipality.read` names
   * *one* municipality and answers a question about it, while this is a
   * platform-wide surface whose row set is defined by there being no
   * municipality on the row at all. It is nobody's tenant's trail, so no
   * `municipality.*` grant could be the right one to hold.
   *
   * Deliberately not §21.3's `org:audit:read`, and the pair is §21.4's own
   * example: that permission is a member's grant over the trail of the tenant
   * the *hostname* resolved, and a token carrying it can never authorize this
   * read. `platformRoute` refuses a request that arrived with a tenant before
   * the grant is even consulted, so the two surfaces cannot be reached with
   * each other's credentials.
   */
  "platform.audit.read",
] as const;

export type PlatformPermission = (typeof PLATFORM_PERMISSIONS)[number];

/**
 * The platform permissions an actor holds.
 *
 * `super_admin` holds all of §21.4 and every other actor holds none of it —
 * that is what "checked against `super_admin`, not against organization
 * claims" means, and there is deliberately no third case to read a claim
 * from. It is a function rather than a constant because the grant is what a
 * finer platform role would narrow, and then only this line changes.
 */
export function platformPermissionsOf(
  isSuperAdmin: boolean,
): readonly PlatformPermission[] {
  return isSuperAdmin ? PLATFORM_PERMISSIONS : [];
}

/** Why a platform-scoped route refused. For the log, not for the caller. */
export type PlatformRefusalReason =
  /**
   * The actor holds no platform grant — as verified against Clerk on this
   * call, never read from a claim or from an earlier request (§21.1).
   */
  | "PERMISSION_NOT_GRANTED"
  /**
   * The request is being served inside a tenant, and a permission carried in
   * an organization token can never authorize a platform-scoped operation
   * (§21.4). Refused however privileged the membership is, and identically
   * whichever municipality it is.
   */
  | "TENANT_SCOPED";

/**
 * One code for both reasons, deliberately.
 *
 * `FORBIDDEN` and not `NOT_FOUND`: a platform route discloses nothing about
 * which municipalities exist, so there is nothing to hide behind a 404, and
 * "you are not a platform administrator" is a statement about the caller's own
 * grant. Both reasons share it so the response cannot be read as *why* — in
 * particular so an organization member's refusal does not vary with the
 * municipality they are in (§15, CODING_STANDARDS 7.2).
 */
export const PLATFORM_REFUSAL_CODE = "FORBIDDEN" satisfies ErrorCode;

/**
 * The refusal as a thrown failure. It logs under `refusalReason`, the same
 * field `sessionRefusalError` uses: the two reason sets are disjoint, and one
 * field name makes every refusal in a log greppable as one shape (§86).
 */
export function platformRefusalError(reason: PlatformRefusalReason): AppError {
  return new AppError(PLATFORM_REFUSAL_CODE, {
    detail: `Platform scope refused the request: ${reason}`,
    logFields: { refusalReason: reason },
  });
}

export type PlatformAccess =
  | { readonly kind: "GRANTED" }
  | { readonly kind: "REFUSED"; readonly reason: PlatformRefusalReason };

/**
 * Whether a resolved request may perform one platform-scoped operation.
 *
 * `isSuperAdmin` is passed in rather than read here, and that is the shape the
 * §21.1 guarantee takes: the caller has to have just verified it against
 * Clerk, because there is no value on the context this function could have
 * read instead. No session claim, no organization permission and no hostname
 * appears in the signature, so none of them can grant platform scope.
 *
 * The tenant check is first because it is free, and because it is the §21.4
 * half: a request already carrying a tenant or an organization is refused
 * before the platform grant is even asked about.
 */
export function resolvePlatformAccess(request: {
  readonly permission: PlatformPermission;
  readonly isSuperAdmin: boolean;
  readonly municipalityId: string | null;
  readonly organizationId: string | null;
}): PlatformAccess {
  if (request.municipalityId !== null || request.organizationId !== null) {
    return { kind: "REFUSED", reason: "TENANT_SCOPED" };
  }

  if (!platformPermissionsOf(request.isSuperAdmin).includes(request.permission)) {
    return { kind: "REFUSED", reason: "PERMISSION_NOT_GRANTED" };
  }

  return { kind: "GRANTED" };
}
