import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { listDuplicateMerges } from "@/modules/duplicates";
import { duplicateQueueQuery } from "@/modules/duplicates/review-contract";

import { requireDuplicateMerger } from "../authorize";
import { duplicateCandidatePayload, type DuplicateQueuePayload } from "../payload";

/**
 * The consolidations still to do: pairs a reviewer has confirmed are one
 * person and nobody has merged yet (PRD §44, §53, §82; #96).
 *
 * **A resource of its own rather than a `status` parameter on `/api/duplicates`**,
 * which is #95's own reasoning taken at its word: a parameter offering to list
 * the settled pairs would be a different screen wearing the queue's
 * authorization. It is a different screen and it wears its own —
 * `org:duplicate:merge`, which the review queue does not require and a
 * barangay employee does not hold — so the two lists are two routes behind two
 * authorizers rather than one route a caller could steer.
 *
 * It is also the answer to a question the review queue leaves open: confirming
 * a duplicate takes the pair *off* the pending queue, so without this list a
 * pair confirmed yesterday by somebody who cannot merge would be reachable
 * only by an administrator who happened to know its id.
 *
 * Everything else is the queue's, deliberately: the same payload, the same
 * window, the same highest-score-first order, the same scope predicate over
 * the pair's residents. A confirmed pair is the same work at a later stage.
 *
 * The window is parsed with the queue's own contract and re-bounded in the
 * repository, so a request for a thousand rows is answered with twenty and the
 * answer says which window it used (§82).
 *
 * The pooled `db`: a read has no transaction to open (CODING_STANDARDS 4.3).
 */
export const GET = apiRoute(async (context, request) => {
  const scoped = await requireDuplicateMerger(context);

  const query = duplicateQueueQuery.parse(
    Object.fromEntries(new URL(request.url).searchParams),
  );
  const page = await listDuplicateMerges(scoped, db, query);

  return apiSuccess<DuplicateQueuePayload>({
    candidates: page.candidates.map(duplicateCandidatePayload),
    total: page.total,
    limit: page.limit,
    offset: page.offset,
  });
});
