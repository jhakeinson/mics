import { transactionalDb } from "@/db/client";
import { readJsonBody } from "@/lib/api/body";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { uuidRouteParam } from "@/lib/api/route-params";
import { revalidateTenantCache } from "@/lib/api/tenant-cache";
import { setUserActivation } from "@/modules/users";
import { userStatusInput } from "@/modules/users/contract";

import { requireUserDeactivator } from "../../authorize";
import { userActivationPayload, type UserActivationPayload } from "../../payload";

/**
 * Whether an account may act (PRD §56.2, §16.5, §21.3's
 * `org:user:deactivate`; #61).
 *
 * A `PUT` of the status to a named sub-resource, and not a `DELETE`: nothing is
 * deleted. The mirror row stays, its barangay assignment stays, and every audit
 * row attributed to the person stays — §46 keeps the actor's role at the time,
 * so a closed account is still the answer to "who did this"
 * (CODING_STANDARDS 4.5, 4.6).
 *
 * One route for both directions, because it is one decision with two values. A
 * `/deactivate` beside a `/reactivate` would be two homes for it, and the
 * reactivation §56.2 asks for — "brings someone back from leave without a new
 * invitation" — would live in whichever was remembered. The trail still tells
 * them apart: the module writes `user.deactivated` or `user.reactivated` from
 * the state requested (§37).
 *
 * The response says whether the Clerk membership followed. A deactivation is
 * committed in MICS whether or not it did, because `users.status` is what
 * closes the account and it closes it immediately (§16.5,
 * CODING_STANDARDS 1.8); the module's header argues that at length.
 */
export const PUT = apiRoute(
  async (context, request, routeContext: RouteContext<"/api/users/[id]/status">) => {
    const tenant = requireUserDeactivator(context);
    const id = await uuidRouteParam(routeContext.params, "id");
    const { status } = userStatusInput.parse(await readJsonBody(request));
    const outcome = await setUserActivation(tenant, transactionalDb(), id, status);

    revalidateTenantCache(tenant);

    return apiSuccess<UserActivationPayload>(userActivationPayload(outcome));
  },
);
