import { z } from "zod";

/**
 * Which stages §53's potential-duplicates report may be asked for, and what
 * they are called (PRD §44, §48, §53; #95, #96, #121, #130).
 *
 * **Pure — zod and nothing else — and that is why it is a file of its own.**
 * The report's table names these stages, and §44's vocabulary reaching a
 * component through `./potential-duplicates.ts` would pull the duplicates
 * repository and the `pg` driver in behind it (CODING_STANDARDS 6.6). It is
 * the same split `@/modules/duplicates/review-contract` makes for the same
 * reason, and it is why the four values are written out here rather than read
 * off `duplicateCandidateStatus.enumValues`.
 *
 * **The literals are still checked against the enum, at compile time, one
 * layer up.** `potentialDuplicatesReport` hands this tuple's members to
 * `listDuplicateCandidatesByStatus`, whose parameter is
 * `DuplicateCandidateStatus[]` — so a value renamed in the schema, or one
 * invented here, fails to compile at that call rather than reaching a `WHERE`
 * and matching nothing. `DUPLICATE_DECISIONS` in
 * `@/modules/duplicates/review-contract` is the same arrangement.
 */

/**
 * §44's four stages, in the order a pair moves through them, so a control that
 * offers them reads as a life cycle rather than as an alphabet.
 */
export const REPORT_DUPLICATE_STATUSES = [
  "PENDING",
  "CONFIRMED_DUPLICATE",
  "NOT_DUPLICATE",
  "MERGED",
] as const;

export type ReportDuplicateStatus = (typeof REPORT_DUPLICATE_STATUSES)[number];

/**
 * The stages the report shows when the address names none: **the outstanding
 * work**.
 *
 * `PENDING` — nobody has looked at these — plus `CONFIRMED_DUPLICATE`, which is
 * a pair somebody has judged to be one person and nobody has consolidated yet
 * (#96). Both are work an administrator can assign, which is what "so
 * data-quality work can be assigned" asks for; `NOT_DUPLICATE` and `MERGED`
 * are the resolved history and are a reader's choice rather than a default.
 *
 * **"Unmerged `CONFIRMED_DUPLICATE`" needs no extra condition, and it is worth
 * saying why.** A merge moves the candidate's own status to `MERGED`
 * (`markDuplicateCandidateMerged`, and `markCandidatesNamingResidentMerged`
 * for the others naming the absorbed record), so a row still reading
 * `CONFIRMED_DUPLICATE` is by definition one no merge has run against. The
 * queue's `pairInCirculation` then removes any pair whose record left the
 * register by another road. The default is the outstanding work because of
 * what the status column means, not because of a filter layered on top of it.
 *
 * **This deliberately differs from §48's dashboard figure, which counts
 * `PENDING` alone** (`countPendingDuplicateCandidates`). The widget answers
 * "how many pairs is nobody looking at"; the report answers "how much
 * duplicate work is there", and a confirmed-but-unmerged pair is work. The two
 * are allowed to differ and must never be read as disagreeing, which is why
 * every rendering of this report states the stages it is showing and why the
 * payload carries them back rather than leaving the page to assume them.
 */
export const DEFAULT_REPORT_DUPLICATE_STATUSES = [
  "PENDING",
  "CONFIRMED_DUPLICATE",
] as const satisfies readonly ReportDuplicateStatus[];

/**
 * §44's stages in the reader's words.
 *
 * **A total record over the tuple**, so a fifth stage is a compile error here
 * rather than a badge showing a raw column value. Here rather than beside the
 * table for `DUPLICATE_SIGNAL_LABELS`' reason (`src/app/duplicates/labels.ts`):
 * a stage spelled one way on §44's queue and another on §53's report would be
 * one screen explaining the other's rows wrongly.
 *
 * `CONFIRMED_DUPLICATE` says what is *outstanding* about it rather than merely
 * what was decided, because that is why it is in this report's default: the
 * judgement is made and the consolidation is not (#96).
 */
export const REPORT_DUPLICATE_STATUS_LABELS: {
  readonly [S in ReportDuplicateStatus]: string;
} = {
  PENDING: "Awaiting review",
  CONFIRMED_DUPLICATE: "Confirmed, not yet merged",
  NOT_DUPLICATE: "Judged not a duplicate",
  MERGED: "Merged",
};

/**
 * The `status` parameter, as the address carries it.
 *
 * **Total and per-field forgiving**, which is `reportQuery`'s contract and not
 * `reportWindowQuery`'s — and the difference is the one `./window.ts` argues.
 * A stage dropped because it was misspelled *narrows what is shown* and the
 * report states which stages it used, so the reader sees immediately that they
 * got fewer kinds of row than they asked for. A dropped date would have changed
 * the period silently. These are different failures and they get different
 * contracts.
 *
 * `status` repeats in the query string — `?status=PENDING&status=MERGED` — so
 * `getAll` is what a route reads it with. A single occurrence is accepted as a
 * bare string too, because that is what a hand-written link looks like.
 *
 * An empty or entirely unreadable set falls back to the default rather than to
 * "no rows": a report showing nothing because a parameter was mistyped is the
 * empty state lying about the register.
 */
export const REPORT_DUPLICATE_STATUS_FIELD = {
  status: z
    .union([
      z.enum(REPORT_DUPLICATE_STATUSES),
      z.array(z.enum(REPORT_DUPLICATE_STATUSES)),
    ])
    .transform((value) => (Array.isArray(value) ? value : [value]))
    .refine((value) => value.length > 0)
    .catch(() => [...DEFAULT_REPORT_DUPLICATE_STATUSES]),
};
