import { db, transactionalDb } from "@/db/client";
import { readJsonBody } from "@/lib/api/body";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { revalidateTenantCache } from "@/lib/api/tenant-cache";
import { AppError } from "@/lib/errors/app-error";
import { resolveDuplicateScoring, updateDuplicateScoring } from "@/modules/duplicates";
import {
  duplicateScoringInput,
  unreachableDuplicateThreshold,
} from "@/modules/duplicates/configuration";

import { requireSettingsEditor, requireSettingsReader } from "../authorize";
import { duplicateScoringPayload, type DuplicateScoringPayload } from "./payload";

/**
 * §42's threshold and weights for the tenant — read and changed through the
 * same §62 pipeline every other surface uses (PRD §21.3, §42, §58; #98).
 *
 * This is what makes the tuning §8 asks for a *configuration* change: the
 * numbers a municipality learns from real Philippine name data — from clerks
 * dismissing warnings that were never plausible, and from duplicates that
 * slipped through under the bar — are applied here rather than in a release.
 *
 * `org:setting:*` and not a duplicates permission, because the rows are
 * `system_settings` rows: §21.3 gives that pair to the tenant's own
 * configuration as a whole, and the same pair already governs §40's
 * thresholds. Reading is separate from writing for the reason ADR-0021 gives —
 * somebody judging a warning needs to see the cutoff that produced it without
 * being able to move it.
 *
 * There is no id in the path and none in the body. The rows this answers for
 * and the rows it writes are the hostname-resolved tenant's, and the settings
 * repository applies that predicate itself (§61, CODING_STANDARDS 1.1, 1.2),
 * so a `municipalityId` arriving in a query string, a body or an `x-mics-*`
 * header takes no part in either (§14, §80). Changing one municipality's
 * cutoff changes what that municipality's detection raises and nothing else's.
 *
 * The write reaches the tenant's own rows and never the platform default (§29)
 * — that row belongs to no municipality and is `pnpm db:seed`'s.
 */

export const GET = apiRoute(async (context) => {
  const tenant = requireSettingsReader(context);

  // The pooled `db`: a read has no transaction to open (CODING_STANDARDS 4.3).
  const scoring = await resolveDuplicateScoring(tenant, db);

  return apiSuccess<DuplicateScoringPayload>(duplicateScoringPayload(scoring));
});

/**
 * `PUT` and not `PATCH`, for ADR-0021's reason over a larger set: the one rule
 * this write adds is that the cutoff must be reachable, and that is a property
 * of the threshold *and* the eleven weights together. A patch naming one of
 * them would be judged against whatever the others happen to be in the
 * database — a refusal whose cause the caller cannot see, on a stored set the
 * read path does not guarantee coherent.
 *
 * `transactionalDb()` and not the pooled client: the thirteen settings rows
 * and their audit row share one transaction, which the `neon-http` driver
 * cannot open (§84, CODING_STANDARDS 4.2, 4.3).
 */
export const PUT = apiRoute(async (context, request) => {
  const tenant = requireSettingsEditor(context);

  // Both checks happen before the transaction opens, so an incoherent set is
  // refused with nothing written and nothing to roll back
  // (CODING_STANDARDS 2.3, 2.4). Neither is a 500: each is `VALIDATION_FAILED`
  // (§85).
  //
  // Two steps rather than one schema, in the shape §40's pair takes: a zod
  // message is authored against a schema and stays in the log
  // (`src/lib/errors/map.ts`), while the reachability rule is ours and travels
  // as `fieldErrors` — which is exactly the exception ADR-0015 carved out, a
  // refusal the form cannot attach to an input being a message nobody can act
  // on. There is still one statement of the rule: `unreachableDuplicateThreshold`
  // is what an editor calls too.
  const input = duplicateScoringInput.parse(await readJsonBody(request));
  const refusal = unreachableDuplicateThreshold(input);

  if (refusal !== null) {
    throw new AppError("VALIDATION_FAILED", {
      detail: "The duplicate threshold is above the total of the weights",
      fieldErrors: refusal,
    });
  }

  const { scoring } = await updateDuplicateScoring(tenant, transactionalDb(), input);

  // After the transaction, not before: a rollback must leave the cached reads
  // describing the rows that are actually there. No section is named, which is
  // the tenant-wide flush ADR-0004 asks of "a change with no obvious section —
  // branding, a domain, a setting". These numbers are read when a resident is
  // *written* rather than when one is read, so no cached list is derived from
  // them; what the flush is actually for is this handler's own cached `GET`
  // above, which must answer with the save rather than with what it replaced.
  revalidateTenantCache(tenant);

  return apiSuccess<DuplicateScoringPayload>(duplicateScoringPayload(scoring));
});
