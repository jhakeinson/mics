import { z } from "zod";

import type { SchemaDatabase } from "@/db/client";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import {
  listDuplicateCandidatesByStatus,
  type DuplicateCandidatePage,
} from "@/modules/duplicates";
import { duplicateQueueQuery } from "@/modules/duplicates/review-contract";

import {
  REPORT_DUPLICATE_STATUSES,
  REPORT_DUPLICATE_STATUS_FIELD,
  type ReportDuplicateStatus,
} from "./duplicate-status";

/**
 * §53's potential-duplicates report: the candidate pairs waiting on somebody,
 * so the work can be assigned (PRD §22.1, §41, §42, §44, §48, §53, §61, §73,
 * §82; #95, #96, #121, #130).
 *
 * **It reads `duplicate_candidates` and runs no detection.** Detection is a
 * write path — `detectDuplicates` files candidate rows inside the
 * create/update transaction — so a report that invoked it would cost a trigram
 * scan per row and would write to the register as a side effect of being read.
 * The module barrel does not export `findSimilarResidents` and this file
 * imports neither it nor `detectDuplicates`; what it imports is
 * `listDuplicateCandidatesByStatus`, which is the review queue's own read with
 * the status opened up.
 *
 * **The scope is the queue's predicate and not a third one.** A candidate
 * carries no barangay of its own — it is about two records that may be in two
 * barangays — so "the pairs this reader reaches" is expressed over the pair's
 * two joined residents inside `@/modules/duplicates/repository.ts`, and this
 * report reuses it rather than writing its own. A barangay reader therefore
 * sees only pairs *both* of whose records are in their barangay, which is the
 * same set the review queue shows them.
 *
 * **The lifecycle is the queue's too**: `pairInCirculation` withdraws a pair
 * whose record has since been archived, soft-deleted or merged, which is §47's
 * exclusion applied to a pair rather than to a resident.
 *
 * The stages and their labels are `./duplicate-status.ts`, which is pure so the
 * report's table can name them without pulling this file's imports — and the
 * database — into a component (CODING_STANDARDS 6.6).
 */

/**
 * What this report's address carries: the queue's page window, and a set of
 * stages.
 *
 * Built from `duplicateQueueQuery`'s own fields rather than a second pair of
 * `limit`/`offset`, so §82's ceiling and its fallback are declared once: the
 * report is the queue's read, and its page has to be the queue's page.
 */
const potentialDuplicatesFields = duplicateQueueQuery
  .unwrap()
  .extend(REPORT_DUPLICATE_STATUS_FIELD);

export const potentialDuplicatesQuery = potentialDuplicatesFields.catch(() =>
  potentialDuplicatesFields.parse({}),
);

export type PotentialDuplicatesQuery = z.infer<typeof potentialDuplicatesQuery>;

/** The page, and the stages it was taken at, so the report can say so. */
export type PotentialDuplicatesReport = DuplicateCandidatePage & {
  readonly statuses: readonly ReportDuplicateStatus[];
};

/**
 * `./residents-by-barangay.ts`'s shape: resolved scope, pooled database,
 * parsed query, an existing read, an answer. No transaction, no permission
 * check, no flag, and no write.
 *
 * The stages are **deduplicated and put back into §44's own order** before
 * they reach the query, so
 * `?status=NOT_DUPLICATE&status=PENDING&status=PENDING` and
 * `?status=PENDING&status=NOT_DUPLICATE` are one request with one predicate
 * and one sentence on the screen. Ordering by the declared tuple rather than by
 * arrival also means the legend reads as a life cycle however the address was
 * written.
 *
 * **This call is where `./duplicate-status.ts`'s literals are checked against
 * the schema's enum.** `listDuplicateCandidatesByStatus` takes
 * `DuplicateCandidateStatus[]`, so a stage renamed in the column — or invented
 * in that pure file — is a compile error here rather than a value that reaches
 * a `WHERE` and matches nothing.
 */
export async function potentialDuplicatesReport(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: PotentialDuplicatesQuery,
): Promise<PotentialDuplicatesReport> {
  const statuses = REPORT_DUPLICATE_STATUSES.filter((status) =>
    query.status.includes(status),
  );

  return {
    ...(await listDuplicateCandidatesByStatus(context, db, query, statuses)),
    statuses,
  };
}
