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
 * The stages this report may be asked for, in the order a pair moves through
 * them, so a control that offers them reads as a life cycle rather than as an
 * alphabet.
 *
 * **Three of §44's four, and the absence of `MERGED` is a decision rather than
 * an oversight.** The report reuses the review queue's predicate rather than
 * writing a third one, and that predicate includes `pairInCirculation` — both
 * of a pair's records still in the register. A candidate only *reaches*
 * `MERGED` because one of its records was absorbed by a merge, which leaves
 * that record at status `MERGED` and therefore out of circulation. So every
 * merged candidate is structurally unreachable through this read, and offering
 * the stage would be a control that always answers "nothing is waiting to be
 * assigned" about a municipality that has consolidated hundreds of pairs —
 * which is worse than not offering it, because the reader believes it.
 *
 * The alternative was to drop `pairInCirculation` for that one stage, and it
 * was rejected: the queue's predicate is one predicate precisely so the set a
 * reader can see and the set they can act on cannot drift, and a report is not
 * a reason to fork it. A merge is also not duplicate *work* — it is work
 * already done — so it belongs to §53's merge surface rather than to a report
 * whose subject is the backlog. `tests/integration/reports-advanced.test.ts`
 * pins the absence against a real merged candidate, so this stays true rather
 * than merely being written down.
 */
export const REPORT_DUPLICATE_STATUSES = [
  "PENDING",
  "CONFIRMED_DUPLICATE",
  "NOT_DUPLICATE",
] as const;

export type ReportDuplicateStatus = (typeof REPORT_DUPLICATE_STATUSES)[number];

/**
 * The stages the report shows when the address names none: **the outstanding
 * work**.
 *
 * `PENDING` — nobody has looked at these — plus `CONFIRMED_DUPLICATE`, which is
 * a pair somebody has judged to be one person and nobody has consolidated yet
 * (#96). Both are work an administrator can assign, which is what "so
 * data-quality work can be assigned" asks for; `NOT_DUPLICATE` is the resolved
 * history and is a reader's choice rather than a default.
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
 * **A total record over the tuple**, so a stage added there is a compile error
 * here rather than a badge showing a raw column value. There is no `MERGED`
 * entry because there is no `MERGED` stage in the tuple — see it for why.
 *
 * Here rather than beside the table for `DUPLICATE_SIGNAL_LABELS`' reason
 * (`src/app/duplicates/labels.ts`):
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
 * `status` repeats in the query string — `?status=PENDING&status=NOT_DUPLICATE`
 * — so
 * `getAll` is what a route reads it with. A single occurrence is accepted as a
 * bare string too, because that is what a hand-written link looks like.
 *
 * An empty or entirely unreadable set falls back to the default rather than to
 * "no rows": a report showing nothing because a parameter was mistyped is the
 * empty state lying about the register.
 */
export const REPORT_DUPLICATE_STATUS_FIELD = {
  status: z
    .union([z.string(), z.array(z.string())])
    .transform((value) =>
      (Array.isArray(value) ? value : [value]).filter(isReportDuplicateStatus),
    )
    .refine((value) => value.length > 0)
    .catch(() => [...DEFAULT_REPORT_DUPLICATE_STATUSES]),
};

const REPORT_DUPLICATE_STATUS_SET: ReadonlySet<string> = new Set(
  REPORT_DUPLICATE_STATUSES,
);

/**
 * Whether one value names a stage this report can answer for.
 *
 * **Filtering the members rather than enumerating the array is what makes the
 * forgiveness above actually narrow.** A schema written as
 * `z.array(z.enum(STATUSES))` fails on the *whole* array when any one member
 * is unknown, so `?status=NOT_DUPLICATE&status=MERGRD` would discard the
 * readable stage along with the typo and fall back to the default — which
 * shows the reader two stages they never asked for. That is the silent
 * widening this file's contract is supposed to be the safe side of, arriving
 * by the back door. Filtering member by member keeps what was readable; only
 * a set with nothing readable in it at all falls back.
 *
 * It is also what a stale link looks like now that `MERGED` is not an offered
 * stage: `?status=MERGED` is dropped, and a reader who saved that address gets
 * the default rather than an empty report claiming there is no duplicate work.
 */
function isReportDuplicateStatus(value: string): value is ReportDuplicateStatus {
  return REPORT_DUPLICATE_STATUS_SET.has(value);
}
