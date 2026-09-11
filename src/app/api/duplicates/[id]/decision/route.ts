import { transactionalDb } from "@/db/client";
import { readJsonBody } from "@/lib/api/body";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { uuidRouteParam } from "@/lib/api/route-params";
import { revalidateTenantCache } from "@/lib/api/tenant-cache";
import { reviewDuplicateCandidate } from "@/modules/duplicates";
import { duplicateDecisionInput } from "@/modules/duplicates/review-contract";

import { requireDuplicateReviewer } from "../../authorize";
import {
  duplicateCandidatePayload,
  type DuplicateCandidatePayload,
} from "../../payload";
import { missingDuplicateCandidate } from "../../refusal";

/**
 * Recording §44's judgement against one candidate (PRD §44, §46, §84; #95).
 *
 * **A `POST` to a named sub-resource rather than a `PATCH` of the candidate**,
 * for the reason `/api/residents/[id]/archive` is one: §21.3 grants reading
 * this queue and deciding on it separately, so a patch of the candidate would
 * put a second road to the status column behind whatever permission that patch
 * required. There is no such road — this is the only handler that writes
 * `duplicate_candidates.status` after detection raised the row, and it requires
 * `org:duplicate:review`.
 *
 * **The permission a municipal employee is refused by.** §21.3 gives them
 * `org:duplicate:read` and not `org:duplicate:review`, so the queue opens for
 * them and this refuses them — which is the matrix's decision rather than one
 * this handler makes, and `./authorize.ts` is where the reasoning lives.
 *
 * The body is parsed before the transaction opens, so an unreadable decision is
 * refused with nothing written and nothing to roll back — as §85's
 * `VALIDATION_FAILED`, with the field named, because the browser parses this
 * same schema against its own control without a round trip
 * (CODING_STANDARDS 2.4, 1.6).
 *
 * The id is parsed *after* the permission, deliberately: an actor who may not
 * decide candidates is refused whatever they named, so the refusal cannot be
 * used to probe which candidates exist (CODING_STANDARDS 7.2). The three cases
 * §79's rule covers — an id naming nothing, one in another municipality, and
 * one whose pair reaches outside this actor's barangay — are one `null` from
 * `reviewDuplicateCandidate` and one `throw`, so they cannot differ in status,
 * body or headers. A candidate somebody has already decided is a different
 * answer — `CONFLICT` from the module — and it may be, because this caller had
 * the row on the queue they are looking at.
 *
 * `transactionalDb()` rather than the pooled client: the decision and its audit
 * row share one transaction, which the `neon-http` driver cannot open (§84,
 * CODING_STANDARDS 4.2, 4.3).
 */
export const POST = apiRoute(
  async (
    context,
    request,
    routeContext: RouteContext<"/api/duplicates/[id]/decision">,
  ) => {
    const scoped = await requireDuplicateReviewer(context);

    const id = await uuidRouteParam(routeContext.params, "id");
    const input = duplicateDecisionInput.parse(await readJsonBody(request));

    const candidate = await reviewDuplicateCandidate(
      scoped,
      transactionalDb(),
      id,
      input,
    );

    if (candidate === null) {
      throw missingDuplicateCandidate(id);
    }

    // After the transaction, as the registry's writes are. The `duplicates`
    // section plus ADR-0004's tenant-wide tag, so the queue stops listing the
    // pair — and nothing narrower, because a decision changes no resident.
    revalidateTenantCache(scoped, ["duplicates"]);

    // The decided candidate rather than an empty body: the screen that sent
    // this needs to be able to say which pair left the queue, and the payload
    // it already renders is the honest way to say it.
    return apiSuccess<DuplicateCandidatePayload>(duplicateCandidatePayload(candidate));
  },
);
