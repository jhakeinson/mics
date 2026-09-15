import Link from "next/link";

import { FailureState } from "@/components/failure/failure-state";
import type { ReportDefinition } from "@/modules/reports/contract";

/**
 * The parts every §53 report's page renders identically (PRD §53, §63;
 * tickets 127 and 129).
 *
 * **Extracted because they are the parts that must not vary.** A report's page
 * differs in what it fetches and in what it says when the answer is empty; it
 * must not differ in what it tells a reader who may not read this
 * municipality's reports, or in where "Back to reports" goes. Six copies of a
 * refusal are six chances for one of them to word the refusal as a 404, or to
 * lose the way back — and the wording of a refusal is a security-adjacent
 * decision (§15, CODING_STANDARDS 7.2), not a per-page one.
 *
 * Presentational only: neither decides anything. Whether the reader may read
 * the report is `reportPageAccess`' answer (`./access.ts`), and the endpoint
 * refuses independently whatever any page rendered (§63,
 * CODING_STANDARDS 1.6).
 */

/**
 * What a reader without `org:report:read` is told — a message and not a 404.
 *
 * They are a member of this municipality and already know it exists, so hiding
 * the page would tell them less than the truth does. That is the opposite of
 * what a reader with *no* municipality gets, which is `notFound()` on every
 * report page, and the opposite of what a report this tenant does not have
 * gets — both of those are absences (§33, §63).
 */
export function ReportRefusal() {
  return (
    <FailureState
      title="This report is not available"
      message="Your account cannot read this municipality's reports. Ask a municipal administrator if you need to."
    />
  );
}

/**
 * A report's heading: the way back, the title, and what the report answers.
 *
 * The title and the description are the *declaration's* — `REPORTS[key]` in
 * `@/modules/reports/contract` — and never written out on the page, so the card
 * a reader clicked on the index and the heading they land on cannot disagree
 * about what they asked for.
 */
export function ReportPageHeader({ report }: { readonly report: ReportDefinition }) {
  return (
    <header className="flex flex-col gap-2">
      <Link
        href="/reports"
        className="text-sm text-muted-foreground underline-offset-4 hover:underline"
      >
        Back to reports
      </Link>
      <h1 className="text-3xl font-semibold tracking-tight">{report.title}</h1>
      <p className="text-muted-foreground">{report.description}</p>
    </header>
  );
}
