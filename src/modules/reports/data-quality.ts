import type { SchemaDatabase } from "@/db/client";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { residentCalendarToday } from "@/modules/residents/calendar";

import { orderedReportRows, type ReportQuery } from "./query-contract";
import { dataQualityByBarangay, type BarangayDataQuality } from "./repository";
import {
  suspectDateOfBirthRule,
  type SuspectDateOfBirthRule,
} from "./suspect-date-of-birth";

/**
 * §53's data-quality report: which records have something missing or
 * impossible, so they can be corrected (PRD §22.1, §39, §41, §47, §53, §61,
 * §78; #130).
 *
 * **Two rules, both fixed, both stated on the report.** An address that
 * locates the resident nowhere below their barangay (`./incomplete-address.ts`)
 * and a date of birth that cannot be right (`./suspect-date-of-birth.ts`).
 * Each is a plain comparison a clerk can be told in one sentence, and each is
 * declared in a pure file beside this one with its reasoning — deliberately
 * unlike §42's duplicate detection, which proposes rather than decides and has
 * a score and a threshold to argue about.
 *
 * **The day is read once per report**, not once per row, which is §40's rule
 * for the classification basis (ADR-0020) and is here for the same reason: a
 * report straddling midnight would otherwise flag a record in one column and
 * not in another, and no reader could reproduce it.
 *
 * **It is a work list at the barangay, not a list of residents.** The unit of
 * assignment is the barangay — that is what "so they can be corrected" means
 * for a municipal reader with twenty units — and the records themselves are
 * the registry's own list, which is where a clerk corrects them. This module
 * grows no second listing of residents, for `./registry-activity.ts`'s reason.
 *
 * `./residents-by-barangay.ts`'s shape: resolved scope, pooled database,
 * parsed query, an aggregate, an ordering. No transaction, no permission
 * check, no flag.
 */

/** The rows, and the rule they were judged against. */
export type DataQualityReport = {
  readonly entries: readonly BarangayDataQuality[];
  /**
   * Answered rather than recomputed by the reader. The report prints the
   * ceiling it used and the day it read, so the figures can be reproduced
   * tomorrow — a "suspect dates" count with no rule beside it is a number
   * nobody can act on or argue with.
   */
  readonly rule: SuspectDateOfBirthRule;
};

export async function dataQualityIssuesReport(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: ReportQuery,
  today: string = residentCalendarToday(),
): Promise<DataQualityReport> {
  const rule = suspectDateOfBirthRule(today);

  return {
    entries: orderedReportRows(
      await dataQualityByBarangay(context, db, rule),
      query,
    ),
    rule,
  };
}
