import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { listDuplicateCandidates } from "@/modules/duplicates";
import { duplicateQueueQuery } from "@/modules/duplicates/review-contract";

import { requireDuplicateReader } from "./authorize";
import { duplicateCandidatePayload, type DuplicateQueuePayload } from "./payload";

/**
 * One page of §44's review queue: the pending duplicate candidates this
 * reader's scope reaches, worst first (PRD §44, §61, §82; #95).
 *
 * There is no municipality anywhere in this request and no barangay either.
 * The repository applies the tenant predicate *and* the actor's scope itself
 * from the resolved context (§61, CODING_STANDARDS 1.1, 1.2), and
 * `duplicateQueueQuery` has no field naming either — zod strips what the schema
 * does not name, so a `municipalityId` or a `barangayId` a caller appends to
 * the query string takes no part in the answer (§14, §80). A candidate
 * belonging to another municipality cannot appear however the request is
 * shaped.
 *
 * **Both readings of the queue are the repository's** and this handler asks
 * about neither: a municipality-wide reader is answered with the tenant's
 * pending pairs, including the cross-barangay ones §7's story 18 is about, and
 * a barangay actor with the pairs both of whose records are theirs. The
 * difference is one predicate over the pair's residents, applied before the
 * window (§22.1, §61; `listDuplicateCandidates`).
 *
 * The window and the order are the query's work (CODING_STANDARDS 4.7).
 * Nothing here reads a municipality's candidates and slices them: at §82's
 * scale that is slow, and it hands the process rows the caller may not be
 * entitled to hold. The order in particular is not this handler's to choose —
 * the contract has no sort parameter, because §44's queue has exactly one
 * order worth working in.
 *
 * The parse cannot fail. Every field of the contract carries its own fallback,
 * so a hand-edited or stale parameter yields the first page rather than a 422 —
 * which is what lets the page render its own pagination links against the same
 * schema without an error boundary for the address.
 *
 * The pooled `db`: a read opens no transaction (CODING_STANDARDS 4.3).
 */
export const GET = apiRoute(async (context, request) => {
  const scoped = await requireDuplicateReader(context);

  const query = duplicateQueueQuery.parse(
    Object.fromEntries(new URL(request.url).searchParams),
  );

  const page = await listDuplicateCandidates(scoped, db, query);

  return apiSuccess<DuplicateQueuePayload>({
    candidates: page.candidates.map(duplicateCandidatePayload),
    total: page.total,
    // The repository's window and not the request's; see `DuplicateQueuePayload`.
    limit: page.limit,
    offset: page.offset,
  });
});
