import { transactionalDb } from "@/db/client";
import { readJsonBody } from "@/lib/api/body";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { uuidRouteParam } from "@/lib/api/route-params";
import { revalidateTenantCache } from "@/lib/api/tenant-cache";
import { assignUserScope } from "@/modules/users";
import { userAssignmentInput } from "@/modules/users/contract";

import { requireUserAssigner } from "../authorize";
import { userPayload, type UserPayload } from "../payload";

/**
 * §56.1's one operation over two systems: the role, which is Clerk's, and the
 * barangay, which is MICS's (PRD §56.1, §22.1, §21.3's `org:user:update`;
 * #61).
 *
 * One route handler and not two, because the administrator performs one action
 * and "should never learn there were two systems behind it". The module decides
 * the order the two writes happen in and what a failure of either leaves
 * behind; nothing about that is visible here, which is the point.
 *
 * `PATCH` of a complete assignment rather than `PUT` of a whole user: the row
 * has columns nothing here may touch — the Clerk identifiers, the tenant — so a
 * replacement would be a lie about what the request can express. Both fields of
 * the assignment are required, so this is not a partial patch either; see the
 * contract.
 *
 * `transactionalDb()` rather than the pooled client: the change and its audit
 * row share one transaction, which the `neon-http` driver cannot open (§84,
 * CODING_STANDARDS 4.2, 4.3).
 *
 * The id is in the path and the municipality is not. The repository narrows
 * every write by the resolved tenant as well as by the id
 * (CODING_STANDARDS 1.1, 1.2), so an id belonging to another municipality's
 * user matches no row and is refused exactly as an id naming nothing is — the
 * refusal does not confirm that the user exists elsewhere (§15,
 * CODING_STANDARDS 7.2).
 */
export const PATCH = apiRoute(
  async (context, request, routeContext: RouteContext<"/api/users/[id]">) => {
    const tenant = requireUserAssigner(context);
    const id = await uuidRouteParam(routeContext.params, "id");

    // Parsed before the transaction opens, so a malformed body is refused with
    // nothing written and nothing to roll back (CODING_STANDARDS 2.4).
    const input = userAssignmentInput.parse(await readJsonBody(request));
    const user = await assignUserScope(tenant, transactionalDb(), id, input);

    // After the transaction, not before: a rollback must leave the cached reads
    // describing the rows that are actually there. The tenant-wide flush,
    // because an assignment changes what its subject may read — ADR-0004's
    // cache key covers the *actor's* scope, and the person whose scope just
    // changed is somebody else's actor on their next request.
    revalidateTenantCache(tenant);

    return apiSuccess<UserPayload>(userPayload(user));
  },
);
