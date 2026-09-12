import { z } from "zod";

/**
 * What §44's review queue is asked for, and the one thing a reviewer sends
 * back about a candidate (PRD §44, §82; #95).
 *
 * Pure, and free of the database, of drizzle and of the OpenFeature SDK, for
 * the reason `./contract.ts` gives: the queue's pagination links and the
 * decision controls are rendered by client code that has to name these, and a
 * barrel import would pull the `pg` driver into the browser bundle
 * (CODING_STANDARDS 6.6).
 *
 * Separate from `./contract.ts` because the two describe different moments.
 * That one is what detection *raises* at the counter — the candidate, its
 * score and its reasons. This is what somebody sitting down to the backlog
 * asks for and what they record against it, which is a different vocabulary
 * with a different lifetime: #96's merge extends this file's decision, and
 * neither ticket has any reason to touch the other's.
 */

/**
 * Which slice of the queue to answer with (§82).
 *
 * **A window and no order**, which is the one way this contract is narrower
 * than `@/modules/residents/list-contract`. §44's queue has exactly one
 * order — the highest score first, because that is the order the work is
 * worth doing in — so an order in the address would be a parameter offering a
 * reviewer a way to be shown the least likely duplicates first. There is also
 * no filter: the queue *is* the filter, and what it holds is every pending
 * candidate the reader's scope reaches.
 *
 * **Individually forgiving and total**, exactly as §50's registry is: each
 * field carries its own `.catch` and the object carries one, so a hand-edited
 * or stale address yields the first page rather than an error boundary
 * (CODING_STANDARDS 2.1). A page that cannot be reached by a bad link is a
 * page a reviewer cannot be locked out of by a colleague's paste.
 *
 * There is no `municipalityId` and no `barangayId` here, and both absences are
 * load-bearing. The tenant is the hostname's (§14, CODING_STANDARDS 1.1) and
 * the two readings of the queue — the municipality-wide reader's and the
 * barangay actor's — fall out of the *scope* applied to the pair's residents
 * in the repository, never out of something a client sends (§22.1, §61).
 * zod strips what the schema does not name, so either appended to the query
 * string takes no part in the answer.
 */

/** One page, at the size the queue's cards are laid out for. */
export const DEFAULT_DUPLICATE_QUEUE_PAGE_SIZE = 20;

/**
 * §82's ceiling on one page.
 *
 * Enforced here **and again in the repository**, as every other paged read in
 * this codebase enforces its own: the ceiling is a property of the query
 * rather than of the request, so a caller reaching the repository by another
 * road is bounded too.
 */
export const MAX_DUPLICATE_QUEUE_PAGE_SIZE = 100;

const duplicateQueueFields = z.object({
  /**
   * A page size above the ceiling falls back to the default rather than being
   * clamped to it, which is the answer every other unusable value gets here —
   * and the payload echoes back the window the query actually used, so the
   * caller can see what they were served.
   */
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_DUPLICATE_QUEUE_PAGE_SIZE)
    .catch(DEFAULT_DUPLICATE_QUEUE_PAGE_SIZE),
  offset: z.coerce.number().int().min(0).catch(0),
});

/**
 * The same fields, and **total**: there is no input at all that makes this
 * throw.
 *
 * The fallback re-parses the empty object rather than restating the defaults,
 * so there is one declaration of what the first page is.
 */
export const duplicateQueueQuery = duplicateQueueFields.catch(() =>
  duplicateQueueFields.parse({}),
);

export type DuplicateQueueQuery = z.infer<typeof duplicateQueueQuery>;

/**
 * §44's two judgements, as the closed set of things a reviewer may record.
 *
 * Two of the status column's four values and not all four, and the two it
 * leaves out are the point. `PENDING` is the state a candidate is *raised*
 * in — "undecide this pair" is not a decision anybody takes, and offering it
 * would let a reviewer erase the reviewer and the time off a settled row.
 * `MERGED` is #96's outcome and is reached by performing a merge, not by
 * asserting one happened: a candidate marked merged with no survivor behind it
 * would be the trail claiming a consolidation that never ran (§53).
 *
 * So `CONFIRMED_DUPLICATE` means *these are one person, and the merge is still
 * to do*, and `NOT_DUPLICATE` means *these are two people*. Both leave the
 * queue, which is what the reviewer was there to achieve.
 *
 * The values are §44's own spellings rather than words invented here, so a
 * decision travels from the form to the enum column without being translated
 * on the way (CODING_STANDARDS 9.3). They are checked against the column's
 * enum where they reach it — `./review.ts` — rather than here, because this
 * file must stay importable from the browser.
 */
export const DUPLICATE_DECISIONS = [
  "CONFIRMED_DUPLICATE",
  "NOT_DUPLICATE",
] as const;

export type DuplicateDecision = (typeof DUPLICATE_DECISIONS)[number];

/**
 * What a reviewer sends about one candidate, and the whole of it.
 *
 * One field, and deliberately no others. There is no candidate id in the body
 * — the candidate is the route's own path segment, so there is nothing for a
 * body to disagree with it about — and no reviewer and no timestamp, because
 * both are the server's: a decision whose author the caller could name is not
 * an attribution (§46, §14, CODING_STANDARDS 1.1).
 *
 * `.strict()` is deliberately not used and would add nothing: zod strips what
 * the schema does not name, so a field a caller invents takes no part in the
 * write.
 *
 * Parsed by the route **and by the browser**, against this same schema, so a
 * control that somehow submitted nothing is answered where it stands rather
 * than after a round trip (CODING_STANDARDS 2.4, 1.6).
 */
export const duplicateDecisionInput = z.object({
  decision: z.enum(DUPLICATE_DECISIONS),
});

export type DuplicateDecisionInput = z.infer<typeof duplicateDecisionInput>;
