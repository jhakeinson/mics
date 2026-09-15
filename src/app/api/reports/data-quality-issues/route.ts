import { db } from "@/db/client";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { dataQualityIssuesReport, reportQuery } from "@/modules/reports";

import { requireReportReader } from "../authorize";
import type { ReportDataQualityPayload } from "../payload";

/**
 * §53's data-quality report: which barangays hold records with no address
 * below the barangay, or a date of birth that cannot be right (PRD §21.3,
 * §22.1, §33, §39, §41, §47, §53, §61, §62, §78; #127, #130).
 *
 * `residents-by-barangay`'s four lines, over two rules declared in pure files
 * beside the reader (`@/modules/reports/incomplete-address` and
 * `@/modules/reports/suspect-date-of-birth`) and applied by SQL built from
 * those same values rather than from a second set of literals.
 *
 * **`reportQuery` and not `reportWindowQuery`**, which is the deliberate
 * difference from the two activity reports: this one has no window. It is a
 * statement about the register *as it stands*, and a date range would invite
 * the reading "records that became wrong in March", which is not a thing the
 * data says. The day the rule is resolved against is the registry's own today
 * (§78), read once per report so every row is judged the same way — §40's
 * rule for the classification basis, for its reason (ADR-0020).
 *
 * **The rule travels back with the rows.** A count of suspect dates with no
 * rule beside it is a number nobody can act on: the payload carries the two
 * bounds so a reader can say exactly which records are behind the figure, and
 * so that a report run tomorrow visibly differs by a day rather than
 * mysteriously by a row.
 *
 * `date_of_birth` is `notNull`, so "missing" here means *suspect* — future,
 * implausibly old, or a placeholder — and the page states which. That is a
 * fact about the schema and is why §48's three age-group figures sum to the
 * total exactly.
 */
export const GET = apiRoute(async (context, request) => {
  const scoped = await requireReportReader(context, "data-quality-issues");
  const query = reportQuery.parse(
    Object.fromEntries(new URL(request.url).searchParams),
  );
  const report = await dataQualityIssuesReport(scoped, db, query);

  return apiSuccess<ReportDataQualityPayload>({
    entries: report.entries,
    rule: {
      latestPlausible: report.rule.latestPlausible,
      earliestPlausible: report.rule.earliestPlausible,
    },
  });
});
