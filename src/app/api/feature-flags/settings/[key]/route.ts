import { transactionalDb } from "@/db/client";
import { readJsonBody } from "@/lib/api/body";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { delegatedFeatureFlagInput, writeDelegatedFeatureFlag } from "@/modules/feature-flags";

import { requireFeatureFlagEditor } from "../authorize";
import type { DelegatedFeatureFlagWritePayload } from "../payload";

/**
 * A municipality adopting — or dropping — one optional capability for itself
 * (PRD §36, §37, #52).
 *
 * `PUT` and not `PATCH`, for the reason the platform's write is: the target is
 * a row that may not exist yet, and this creates it. The body is one field,
 * `enabled`, because that is the whole of what §36 delegates; the contract
 * says why the platform's other three are not here.
 *
 * The key is in the path, and it is the only thing about the target the caller
 * names. The municipality is the hostname's — the module builds the row key
 * from the resolved context and has no parameter for a municipality
 * (CODING_STANDARDS 1.1) — so this route cannot write another tenant's row,
 * and nothing here has to check that it did not.
 *
 * The order of the two lines below is the guarantee: authorization first, so a
 * caller without `org:feature_flag:update` is refused whatever key they named,
 * and only then the key, so a caller who may write gets one indistinguishable
 * `NOT_FOUND` for a platform-controlled flag and for a key nobody declared
 * (CODING_STANDARDS 7.2). The check lives in the module rather than here, from
 * the flag's own definition, so making a capability delegable is a registry
 * change and this route stays as it is (§36).
 *
 * `transactionalDb()` and not the pooled client: the row and its audit row
 * share one transaction, which the `neon-http` driver cannot open
 * (CODING_STANDARDS 4.2, 4.3).
 */
export const PUT = apiRoute(
  async (context, request, routeContext: RouteContext<"/api/feature-flags/settings/[key]">) => {
    const tenant = requireFeatureFlagEditor(context);
    const { key } = await routeContext.params;

    // Parsed before the transaction opens, so a malformed body is refused with
    // nothing written and nothing to roll back (CODING_STANDARDS 2.3, 2.4).
    const input = delegatedFeatureFlagInput.parse(await readJsonBody(request));
    const { row, action, key: written } = await writeDelegatedFeatureFlag(
      tenant,
      transactionalDb(),
      key,
      input,
    );

    return apiSuccess<DelegatedFeatureFlagWritePayload>({
      // The validated key rather than the row's column, which is `text` (§28).
      key: written,
      enabled: row.enabled,
      action,
      updatedAt: row.updatedAt.toISOString(),
    });
  },
);
