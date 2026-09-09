import { db } from "@/db/client";
import { platformRoute } from "@/lib/api/platform-route";
import { apiSuccess } from "@/lib/api/response";
import { readFeatureFlagSummaries } from "@/modules/feature-flags";

import { featureFlagSummaryPayload, type FeatureFlagSummaryPayload } from "./payload";

/**
 * Every flag the platform declares, with its global defaults and how far each
 * rollout has got (PRD §36, §88).
 *
 * `platform.feature_flag.read`, declared at the route: an organization member
 * is refused before the handler runs, however privileged the membership and
 * whichever municipality's hostname they are on (§21.4,
 * CODING_STANDARDS 1.3, 1.6). This is not the tenant-facing
 * `/api/feature-flags`, which answers "what may I use here" for a member of one
 * municipality and discloses nothing about the configuration behind it (§32).
 *
 * The pooled `db`: a read has no transaction to open (CODING_STANDARDS 4.3).
 */
export const GET = platformRoute("platform.feature_flag.read", async (context) => {
  const summaries = await readFeatureFlagSummaries(context, db);

  return apiSuccess<{ flags: FeatureFlagSummaryPayload[] }>({
    flags: summaries.map(featureFlagSummaryPayload),
  });
});
