/**
 * The wrapper a platform-scoped route handler is written with (PRD §21.4).
 *
 * It is `apiRoute` plus one check, so a platform route keeps every guarantee
 * the ordinary one gives — the error contract, the correlation id, and a
 * resolved `RequestContext` before the handler runs — and adds the §21.4 one:
 * the actor's `super_admin` grant, re-read from Clerk on this call.
 *
 * A separate wrapper rather than an option on `apiRoute`, because the context
 * a platform handler receives is a *different* type. That is the point of
 * `PlatformContext` below.
 */
import {
  type PlatformPermission,
  platformRefusalError,
  resolvePlatformAccess,
} from "@/lib/auth/platform";
import type { RequestContext } from "@/lib/auth/request-context";
import { readIsSuperAdmin } from "@/modules/auth";

import { apiRoute } from "./route";

/**
 * What a platform handler is given: the request's actor and correlation id,
 * with the tenant and the organization narrowed to `null` and the organization
 * role and permissions *removed*.
 *
 * Removed rather than emptied: §21.4's "a permission carried in an
 * organization token can never authorize a platform-scoped operation" is then
 * true at compile time, because there is no `permissions` field for a platform
 * handler to consult. `scope` goes the same way — a platform operation does
 * not reach a municipality's rows through this context (§20.2).
 */
export type PlatformContext = Omit<
  RequestContext,
  "municipalityId" | "organizationId" | "permissions" | "scope" | "actorRole"
> & {
  readonly municipalityId: null;
  readonly organizationId: null;
  /** The §21.4 permission this request was granted, and what §46 records it as. */
  readonly platformPermission: PlatformPermission;
};

/**
 * Wraps a platform-scoped handler in the check for one §21.4 permission.
 *
 * The permission is declared at the route rather than checked inside it, so a
 * route's scope is readable at its definition and cannot be forgotten halfway
 * down a handler (CODING_STANDARDS 1.6, 1.3). It is checked against the
 * actor's platform grant rather than against the argument itself, so a
 * narrower platform role than today's would refuse the routes it does not
 * cover without any route changing.
 */
export function platformRoute<Args extends unknown[]>(
  permission: PlatformPermission,
  handler: (
    context: PlatformContext,
    request: Request,
    ...args: Args
  ) => Response | Promise<Response>,
): (request: Request, ...args: Args) => Promise<Response> {
  return apiRoute(async (context, request, ...args) => {
    const access = resolvePlatformAccess({
      permission,
      municipalityId: context.municipalityId,
      organizationId: context.organizationId,
      // Verified here, on this call, and never read off the context: §21.1
      // requires it server-side on every platform-scoped operation, and the
      // context carries no such field to be tempted by.
      isSuperAdmin: await readIsSuperAdmin(context.clerkUserId),
    });

    if (access.kind === "REFUSED") {
      // Thrown, so the refusal takes the same reporting and logging path as
      // every other failure — including the session refusals above it.
      throw platformRefusalError(access.reason);
    }

    const { correlationId, clerkUserId, actorId, ipAddress, userAgent } = context;

    return handler(
      {
        municipalityId: null,
        organizationId: null,
        platformPermission: permission,
        correlationId,
        clerkUserId,
        actorId,
        ipAddress,
        userAgent,
      },
      request,
      ...args,
    );
  });
}
