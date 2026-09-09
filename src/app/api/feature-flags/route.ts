import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { requireTenant } from "@/lib/auth/tenant-request-context";
import { evaluateFeatureFlags } from "@/modules/feature-flags";

import { featureFlagsPayload, type FeatureFlagsReadPayload } from "./payload";

/**
 * Which capabilities this request has (PRD §29, §31, §32) — the evaluated
 * answer for the hostname's tenant and the actor asking, and the surface that
 * makes §29's layering observable end to end.
 *
 * There is no id in the path and none in the query string. The tenant is the
 * hostname's, and the accessor takes it from the resolved context (§14,
 * CODING_STANDARDS 1.1), so the same signed-in user on two hostnames gets two
 * different answers and the only difference between the requests is the
 * hostname. A `municipalityId` appended to the URL changes nothing: nothing
 * reads it.
 *
 * No permission is required beyond membership of the tenant, and that is
 * deliberate rather than an omission. The answer is about the caller's own
 * request — it is what §32 says the browser may be handed — and a flag being
 * on grants nothing: every capability behind one still checks its own
 * permission before it acts (§33, CODING_STANDARDS 1.5, 1.6). Gating the list
 * itself would suggest the list were the authorization, which is exactly the
 * confusion §33 forbids. `org:feature_flag:read` belongs to §36's
 * administration of the rows, which is a different surface (#51).
 */
export const GET = apiRoute(async (context) => {
  const tenant = requireTenant(context);
  const evaluations = await evaluateFeatureFlags(tenant);

  return apiSuccess<FeatureFlagsReadPayload>(featureFlagsPayload(evaluations));
});
