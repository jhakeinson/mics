import { db, transactionalDb } from "@/db/client";
import { readJsonBody } from "@/lib/api/body";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { revalidateTenantCache } from "@/lib/api/tenant-cache";
import { AppError } from "@/lib/errors/app-error";
import {
  resolveClassificationThresholds,
  updateClassificationThresholds,
} from "@/modules/residents";
import {
  classificationThresholdPair,
  overlappingThresholds,
} from "@/modules/residents/classification";

import { requireSettingsEditor, requireSettingsReader } from "../authorize";
import {
  classificationThresholdsPayload,
  type ClassificationThresholdsPayload,
} from "./payload";

/**
 * §40's classification thresholds for the tenant — read and changed through
 * the same §62 pipeline every other surface uses (PRD §40, §21.3, §58; #76,
 * ADR-0021).
 *
 * There is no id in the path and none in the body. The rows this answers for
 * and the rows it writes are the hostname-resolved tenant's, and the settings
 * repository applies that predicate itself (§61, CODING_STANDARDS 1.1, 1.2),
 * so a `municipalityId` arriving in a query string, a body or an `x-mics-*`
 * header takes no part in either (§14, §80). An administrator trying to reach
 * another municipality's thresholds therefore does not meet a check that
 * refuses them by name: they are simply served their own, and on the other
 * tenant's hostname they are not a member.
 *
 * The write reaches the tenant's own rows and never the platform default (§29)
 * — that row belongs to no municipality and is `pnpm db:seed`'s.
 */

export const GET = apiRoute(async (context) => {
  const tenant = requireSettingsReader(context);

  // The pooled `db`: a read has no transaction to open (CODING_STANDARDS 4.3).
  const thresholds = await resolveClassificationThresholds(tenant, db);

  return apiSuccess<ClassificationThresholdsPayload>(
    classificationThresholdsPayload(thresholds),
  );
});

/**
 * `PUT` and not `PATCH`, which is the shape every other tenant configuration
 * on this codebase takes, and the exception is argued in ADR-0021: the one
 * rule this write adds is that `minorMaxAge` must be below `seniorMinAge`, and
 * that is a property of *two* values. A patch naming one of them would be
 * judged against whatever the other happens to be in the database — a refusal
 * the caller cannot see the cause of, on a stored pair that is not guaranteed
 * coherent to begin with.
 *
 * `transactionalDb()` and not the pooled client: the two settings rows and
 * their audit row share one transaction, which the `neon-http` driver cannot
 * open (§84, CODING_STANDARDS 4.2, 4.3).
 */
export const PUT = apiRoute(async (context, request) => {
  const tenant = requireSettingsEditor(context);

  // Both parses happen before the transaction opens, so an incoherent pair is
  // refused with nothing written and nothing to roll back
  // (CODING_STANDARDS 2.3, 2.4). Neither is a 500: each is `VALIDATION_FAILED`
  // (§85).
  //
  // Two steps rather than the composite the editor parses, so the one refusal
  // this ticket authors reaches the caller *named against a field*. A zod
  // message stays in the log — it is written against a schema rather than
  // against a form (`src/lib/errors/map.ts`) — and the browser re-derives
  // those for itself from the same contract. The overlap is ours, so it
  // travels as `fieldErrors`, which is exactly the exception ADR-0015 carved
  // out: a refusal the form cannot attach to an input is a message nobody can
  // act on. There is still one statement of the rule —
  // `overlappingThresholds` is what the composite calls too.
  const input = classificationThresholdPair.parse(await readJsonBody(request));
  const refusal = overlappingThresholds(input);

  if (refusal !== null) {
    throw new AppError("VALIDATION_FAILED", {
      detail: "The minor maximum is at or above the senior minimum",
      fieldErrors: refusal,
    });
  }

  const { thresholds } = await updateClassificationThresholds(
    tenant,
    transactionalDb(),
    input,
  );

  // After the transaction, not before: a rollback must leave the cached reads
  // describing the rows that are actually there. `residents` is named because
  // every resident's §40 classification is derived from these two numbers on
  // the way out (ADR-0020), so the save changes what a cached list says about
  // rows nothing touched — and the tenant-wide flush happens anyway, which is
  // what makes this visible on the editor's own cached read of `GET` above.
  //
  // `dashboard` for the same reason and more sharply: this is the one write in
  // the set that re-derives every resident's age group without touching a
  // resident row, so an age-group figure is stale after it with nothing in the
  // registry to show for it (#113).
  revalidateTenantCache(tenant, ["residents", "dashboard"]);

  return apiSuccess<ClassificationThresholdsPayload>(
    classificationThresholdsPayload(thresholds),
  );
});
