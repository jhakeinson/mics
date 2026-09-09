import { z } from "zod";

import { transactionalDb } from "@/db/client";
import { readJsonBody } from "@/lib/api/body";
import type { PlatformContext } from "@/lib/api/platform-route";
import { apiSuccess } from "@/lib/api/response";
import { FEATURE_FLAG_KEYS } from "@/lib/feature-flags/registry";
import { writeFeatureFlag, writeFeatureFlagInput } from "@/modules/feature-flags";

import type { FeatureFlagWritePayload } from "./payload";

/**
 * The two write routes' one body of work (PRD §36).
 *
 * A global default and a municipality override differ in nothing but which
 * layer of §29 they name, and that is settled by which route matched. Sharing
 * the parse, the transaction handle and the response keeps the pair from
 * drifting into two contracts for one row — and keeps the audit row on the
 * only path a write can take.
 */

/**
 * The flag key out of a route parameter, validated against §88's registry.
 *
 * A key outside it is `VALIDATION_FAILED` and not `NOT_FOUND`: the route
 * exists and the caller named a capability the platform does not declare
 * (§85). Parsed before it reaches a query for the reason
 * `municipalityRouteId` is, and shared by every `/api/platform/feature-flags/…`
 * handler so one of them cannot forget it.
 */
const keySchema = z.enum(FEATURE_FLAG_KEYS);

export async function featureFlagRouteKey(
  params: Promise<{ key: string }>,
): Promise<z.infer<typeof keySchema>> {
  return keySchema.parse((await params).key);
}

/** The municipality an override is written for. A UUID, or it never named one. */
const municipalityIdSchema = z.uuid();

export async function overrideRouteMunicipalityId(
  params: Promise<{ municipalityId: string }>,
): Promise<string> {
  return municipalityIdSchema.parse((await params).municipalityId);
}

/**
 * Parses the body, performs the write and answers with the row.
 *
 * `transactionalDb()` and not the pooled client: the write and its audit row
 * share one transaction, which the `neon-http` driver cannot open
 * (CODING_STANDARDS 4.2, 4.3).
 */
export async function writeFeatureFlagRoute(
  context: PlatformContext,
  request: Request,
  target: { key: z.infer<typeof keySchema>; municipalityId: string | null },
): Promise<Response> {
  const input = writeFeatureFlagInput.parse(await readJsonBody(request));
  const { row, action } = await writeFeatureFlag(context, transactionalDb(), target, input);

  return apiSuccess<FeatureFlagWritePayload>({
    key: row.key,
    municipalityId: row.municipalityId,
    environment: row.environment,
    enabled: row.enabled,
    config: row.config,
    action,
    updatedAt: row.updatedAt.toISOString(),
  });
}
