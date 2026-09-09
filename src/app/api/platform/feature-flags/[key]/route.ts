import { db } from "@/db/client";
import { platformRoute } from "@/lib/api/platform-route";
import { apiSuccess } from "@/lib/api/response";
import { readFeatureFlagRollout } from "@/modules/feature-flags";

import { featureFlagRolloutPayload, type FeatureFlagRolloutPayload } from "../payload";
import { featureFlagRouteKey, writeFeatureFlagRoute } from "../write";

/**
 * One flag's rollout status (PRD §36): every municipality, every environment,
 * and which of them have it on — in one response, because "who has this on"
 * is one question and answering it with a request per tenant is how an
 * administrator ends up reading a stale half of it.
 */
export const GET = platformRoute(
  "platform.feature_flag.read",
  async (context, _request, routeContext: RouteContext<"/api/platform/feature-flags/[key]">) => {
    const key = await featureFlagRouteKey(routeContext.params);
    const rollout = await readFeatureFlagRollout(context, db, key);

    return apiSuccess<FeatureFlagRolloutPayload>(featureFlagRolloutPayload(rollout));
  },
);

/**
 * The platform-wide default (§29): the row every municipality with no opinion
 * of its own inherits, and the one a new capability is given so that it starts
 * off for everyone.
 *
 * `PUT` and not `PATCH`, unlike the municipality edit: the target is a row that
 * may not exist yet, and this creates it. The *body* is still a patch over
 * whatever the row says — §46 records a diff, and a caller that sends only
 * `enabled` has said nothing about the configuration.
 *
 * `platform.feature_flag.update` is a different grant from the read above, as
 * §21.4 separates them, so a narrower platform role could be given one without
 * the other and neither handler would change.
 */
export const PUT = platformRoute(
  "platform.feature_flag.update",
  async (context, request, routeContext: RouteContext<"/api/platform/feature-flags/[key]">) => {
    const key = await featureFlagRouteKey(routeContext.params);

    return writeFeatureFlagRoute(context, request, { key, municipalityId: null });
  },
);
