import type { RequestContext } from "@/lib/auth/request-context";
import { hasPermission } from "@/lib/authorization/permissions";

/**
 * Pure authorization predicates for §53's reports, kept free of feature-flag
 * and database imports so callers like the navigation shell and unit tests can
 * ask the exact same rule as `src/app/api/reports/authorize.ts` without
 * pulling runtime infrastructure in behind it (CODING_STANDARDS 1.3, 8.1).
 */

/**
 * The same pairing as `requireReportReader` as a question rather than a
 * refusal, for the index and navigation shell that have a second answer to
 * give.
 *
 * `/reports` renders a refusal for an actor who may not read figures, and it
 * must not decide that from its own copy of the rule: a page that checked the
 * permission but forgot the scope would list reports whose every read the
 * endpoints refuse (§22.1, CODING_STANDARDS 1.3, 1.4). So the pair lives
 * beside the refusal it mirrors, and the two cannot drift.
 *
 * Not a substitute for `requireReportReader`. Listing a report is a UX
 * decision; the route handler is the enforcement, on its own checks, whatever
 * any page decided (§63, CODING_STANDARDS 1.6). The capability is deliberately
 * not asked here either — that is the page's separate question, and
 * `src/app/reports/access.ts` asks it.
 *
 * **It is the same rule `mayReadDashboard` asks, and the duplication is
 * deliberate and pinned rather than accidental.** §48's figures and §53's
 * reports are one disclosure behind one key, so the pairing is identical; what
 * differs is what each surface does with the answer, and what each surface's
 * *absence* means — a widget's is the `dashboard` capability and a report's is
 * its own tier. Importing the dashboard's gate here would make the reports
 * module depend on the dashboard's route folder for a rule that belongs to
 * neither. So there are two functions, and
 * `tests/integration/reports-residents-by-barangay.test.ts` asserts they agree
 * over every pairing of grant and scope — which is the guarantee a comment
 * could not give, since a comment is what was here when the second copy was
 * written.
 */
export function mayReadReports(context: RequestContext): boolean {
  return hasPermission(context, "org:report:read") && context.scope !== null;
}
