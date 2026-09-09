import { platformRoute } from "@/lib/api/platform-route";
import { uuidRouteParam } from "@/lib/api/route-params";

import { featureFlagRouteKey, writeFeatureFlagRoute } from "../../../write";

/**
 * One municipality's override (PRD §26, §29, §36) — the row that turns a
 * capability on for a pilot tenant while the platform-wide default keeps it off
 * for everyone else.
 *
 * The municipality is in the path and not in the body, and this is the one
 * surface in the application where a municipality id is a legitimate
 * parameter. CODING_STANDARDS 1.1 says the *tenant* is the hostname's: this
 * request has no tenant — `platformRoute` refuses it on any tenant hostname
 * (§21.4) — and the id names the subject of a platform-wide operation, the
 * same way `/api/municipalities/[id]` does. Nothing here reads it as a tenant
 * predicate; the rows it may touch are §28's configuration, not that
 * municipality's data.
 */
export const PUT = platformRoute(
  "platform.feature_flag.update",
  async (
    context,
    request,
    routeContext: RouteContext<"/api/platform/feature-flags/[key]/municipalities/[municipalityId]">,
  ) => {
    const [key, municipalityId] = await Promise.all([
      featureFlagRouteKey(routeContext.params),
      uuidRouteParam(routeContext.params, "municipalityId"),
    ]);

    return writeFeatureFlagRoute(context, request, { key, municipalityId });
  },
);
