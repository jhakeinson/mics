import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { readDelegatedFeatureFlags } from "@/modules/feature-flags";

import { requireFeatureFlagReader } from "./authorize";
import {
  delegatedFeatureFlagPayload,
  type DelegatedFeatureFlagsReadPayload,
} from "./payload";

/**
 * The capabilities this municipality may adopt for itself, and which of them
 * it has (PRD §36, #52).
 *
 * A sibling of `/api/feature-flags` rather than a query parameter on it,
 * because they answer different questions for different callers. That route
 * answers "what may I use here", for any member of the tenant, and gates
 * nothing (§32); this one answers "what has my municipality adopted", for the
 * administrator who may change it, and requires `org:feature_flag:read`. A
 * flag appearing here still grants nobody anything (§33,
 * CODING_STANDARDS 1.5).
 *
 * There is no id in the path and none in the query string. The municipality is
 * the hostname's, and the repository applies that predicate itself (§61,
 * CODING_STANDARDS 1.1, 1.2), so a `municipalityId` arriving anywhere in the
 * request takes no part in the answer (§14, §80). An administrator asking
 * after another municipality's adoption is not refused by name: they are
 * served their own, and on the other tenant's hostname they are simply not a
 * member.
 *
 * Platform-controlled flags are absent, for every role, because the module
 * lists the delegable ones rather than filtering the full set here — so a flag
 * cannot be leaked into this response by a missed condition
 * (CODING_STANDARDS 7.2).
 *
 * The pooled `db`: a read has no transaction to open (CODING_STANDARDS 4.3).
 */
export const GET = apiRoute(async (context) => {
  const tenant = requireFeatureFlagReader(context);
  const flags = await readDelegatedFeatureFlags(tenant, db);

  return apiSuccess<DelegatedFeatureFlagsReadPayload>({
    flags: flags.map(delegatedFeatureFlagPayload),
  });
});
