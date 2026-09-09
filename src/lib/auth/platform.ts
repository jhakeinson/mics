import { AppError } from "@/lib/errors/app-error";
import type { ErrorCode } from "@/lib/errors/codes";

/**
 * Platform scope: the operations that belong to `super_admin` rather than to
 * any one municipality (PRD §21.1, §21.4).
 *
 * Pure, and free of Clerk: the rule that decides §21.4 is one function of
 * three booleans, and CODING_STANDARDS 8.1 wants it testable without a request
 * or a database. The Clerk read it needs is
 * `src/modules/auth/super-admin.ts`, and the seam that puts the two together
 * is `platformRoute` in `src/lib/api/platform-route.ts`.
 */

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
  "platform.feature_flag.read",
  "platform.feature_flag.update",
] as const;

export type PlatformPermission = (typeof PLATFORM_PERMISSIONS)[number];

const PLATFORM_PERMISSION_SET: ReadonlySet<string> = new Set(PLATFORM_PERMISSIONS);

/**
 * Narrows an arbitrary string to a platform permission. A boolean rather than
 * a throw, because the values it is asked about come from outside the type
 * system (CODING_STANDARDS 2.1) — and because its main use is the assertion
 * that an organization permission is never one of these.
 */
export function isPlatformPermission(value: string): value is PlatformPermission {
  return PLATFORM_PERMISSION_SET.has(value);
}

/** Why a platform-scoped route refused. For the log, not for the caller. */
export type PlatformRefusalReason =
  /** The actor holds no `super_admin` grant in Clerk, as verified on this call. */
  | "NOT_SUPER_ADMIN"
  /**
   * The request is being served inside an organization or a tenant, and an
   * organization permission can never authorize a platform-scoped operation
   * (§21.4). Refused however privileged the membership is, and identically
   * whichever organization it is.
   */
  | "ORGANIZATION_SCOPED";

/**
 * One code for both reasons, deliberately.
 *
 * `FORBIDDEN` and not `NOT_FOUND`: a platform route discloses nothing about
 * which municipalities exist, so there is nothing to hide behind a 404, and
 * "you are not a platform administrator" is a statement about the caller's own
 * grant. Both reasons share it so the response cannot be read as *why* —
 * in particular so an organization member's refusal does not vary with the
 * organization they are in (§15, CODING_STANDARDS 7.2).
 */
export const PLATFORM_REFUSAL_CODE = "FORBIDDEN" satisfies ErrorCode;

export function platformRefusalError(reason: PlatformRefusalReason): AppError {
  return new AppError(PLATFORM_REFUSAL_CODE, {
    detail: `Platform scope refused the request: ${reason}`,
    logFields: { platformRefusalReason: reason },
  });
}

export type PlatformAccess =
  | { readonly kind: "GRANTED" }
  | { readonly kind: "REFUSED"; readonly reason: PlatformRefusalReason };

/**
 * Whether a resolved request may perform a platform-scoped operation.
 *
 * `isSuperAdmin` is passed in rather than read here, and that is the shape the
 * §21.1 guarantee takes: the caller has to have just verified it against
 * Clerk, because there is no value on the context this function could have
 * read instead. No session claim, no permission and no hostname appears in the
 * signature, so none of them can grant platform scope.
 *
 * The organization check is first because it is free, and because it is the
 * §21.4 half: a request already carrying a tenant or an organization is
 * refused before the platform grant is even asked about.
 */
export function resolvePlatformAccess(request: {
  readonly isSuperAdmin: boolean;
  readonly municipalityId: string | null;
  readonly organizationId: string | null;
}): PlatformAccess {
  if (request.municipalityId !== null || request.organizationId !== null) {
    return { kind: "REFUSED", reason: "ORGANIZATION_SCOPED" };
  }

  if (!request.isSuperAdmin) {
    return { kind: "REFUSED", reason: "NOT_SUPER_ADMIN" };
  }

  return { kind: "GRANTED" };
}
