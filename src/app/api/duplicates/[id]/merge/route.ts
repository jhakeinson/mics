import { db, transactionalDb } from "@/db/client";
import { readJsonBody } from "@/lib/api/body";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { uuidRouteParam } from "@/lib/api/route-params";
import { revalidateTenantCache } from "@/lib/api/tenant-cache";
import {
  findDuplicateMerge,
  mergeDuplicateCandidate,
  residentMergeValues,
} from "@/modules/duplicates";
import { mergeDuplicateInput } from "@/modules/duplicates/merge-contract";

import { requireDuplicateMerger } from "../../authorize";
import {
  duplicateMergePayload,
  duplicateMergeResultPayload,
  type DuplicateMergePayload,
  type DuplicateMergeResultPayload,
} from "../../merge-payload";
import { missingDuplicateCandidate } from "../../refusal";

/**
 * §53's consolidation of one confirmed pair — the comparison, and the act
 * (PRD §44, §46, §53, §84; ADR-0006; #96).
 *
 * **A named sub-resource of the candidate rather than a second decision**, for
 * the reason `/decision` is one and then some: §21.3 grants recording a
 * judgement and performing a merge separately, so a body field on the decision
 * route would put the merge behind `org:duplicate:review`. The two handlers
 * here are the only road to a `MERGED` resident anywhere in this application,
 * and both require `org:duplicate:merge`.
 *
 * `GET` and `POST` on one resource because they are the two halves of one act:
 * the `GET` is the comparison the administrator makes the choice from, and the
 * `POST` is the choice. A caller that can perform the merge can see what it
 * would merge, and neither is reachable by somebody who cannot do the other —
 * which is what keeps the screen and the write behind one authorizer rather
 * than two that could drift.
 */

/**
 * The two records, field by field (§53, §73).
 *
 * `NOT_FOUND` for every refusal and deliberately identically: an id naming
 * nothing, one in another municipality, one whose pair reaches outside this
 * actor's barangay, one whose pair has a record that left the register, and
 * one whose candidate has not been confirmed. The last is a `NOT_FOUND` rather
 * than the `CONFLICT` the `POST` gives, and the difference is what is being
 * refused: this is a page that does not exist for a pair in that state,
 * whereas the `POST` refuses an *act* on a pair the caller is looking at
 * (§15, §79, CODING_STANDARDS 7.2).
 *
 * The pooled `db`: a read has no transaction to open (CODING_STANDARDS 4.3).
 */
export const GET = apiRoute(
  async (context, _request, routeContext: RouteContext<"/api/duplicates/[id]/merge">) => {
    const scoped = await requireDuplicateMerger(context);

    const id = await uuidRouteParam(routeContext.params, "id");
    const subject = await findDuplicateMerge(scoped, db, id);

    if (subject === null) {
      throw missingDuplicateCandidate(id);
    }

    return apiSuccess<DuplicateMergePayload>(
      duplicateMergePayload(subject, {
        residentA: residentMergeValues(subject.residentA),
        residentB: residentMergeValues(subject.residentB),
      }),
    );
  },
);

/**
 * Performing the merge (§53, §46, §84).
 *
 * The body is parsed before the transaction opens, so an unreadable choice is
 * refused with nothing written and nothing to roll back — as §85's
 * `VALIDATION_FAILED`, with the field named, because the browser parses this
 * same schema against its own controls without a round trip
 * (CODING_STANDARDS 2.4, 1.6). What the schema *cannot* check is whether a
 * choice was made everywhere the two records disagree: that is a question
 * about two rows, so it is the module's and it is answered inside the
 * transaction, with the offending field named the same way.
 *
 * The id is parsed after the permission, deliberately: an actor who may not
 * merge is refused whatever id they named, so the refusal cannot be used to
 * probe which candidates exist (CODING_STANDARDS 7.2). §79's cases are one
 * `null` from `mergeDuplicateCandidate` and one `throw`, so they cannot differ
 * in status, body or headers. A candidate that is not confirmed — or one
 * somebody has already merged — is a different answer, `CONFLICT` from the
 * module, and it may be: this caller had the pair on a list they can see.
 *
 * `transactionalDb()` rather than the pooled client: the survivor's values,
 * the absorbed record's status and pointer, the candidate's move to `MERGED`,
 * the other candidates it settles and §46's entry share one transaction, which
 * the `neon-http` driver cannot open (§84, CODING_STANDARDS 4.2, 4.3).
 */
export const POST = apiRoute(
  async (context, request, routeContext: RouteContext<"/api/duplicates/[id]/merge">) => {
    const scoped = await requireDuplicateMerger(context);

    const id = await uuidRouteParam(routeContext.params, "id");
    const input = mergeDuplicateInput.parse(await readJsonBody(request));

    const merge = await mergeDuplicateCandidate(scoped, transactionalDb(), id, input);

    if (merge === null) {
      throw missingDuplicateCandidate(id);
    }

    // After the transaction, as the registry's writes are. All three sections,
    // because a merge is all three things at once: the queue and the
    // outstanding merges lose the pair, §50's registry loses the absorbed
    // record while the survivor's own page gains the chosen values (ADR-0004),
    // and the figures counted over the registry lose a head with it (#113).
    revalidateTenantCache(scoped, ["residents", "duplicates", "dashboard"]);

    return apiSuccess<DuplicateMergeResultPayload>(duplicateMergeResultPayload(merge));
  },
);
