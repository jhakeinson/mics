import type { RequestContext } from "@/lib/auth/request-context";
import {
  requireScope,
  requireTenant,
  type ScopedRequestContext,
} from "@/lib/auth/tenant-request-context";
import { hasPermission, requirePermission } from "@/lib/authorization/permissions";
import { requireFeature } from "@/modules/feature-flags";
// The narrow classification file and not the module barrel: `access.ts` and
// every page on this surface import `mayReadReports` from here, so a barrel
// import would pull the report readers and `pg` in behind them
// (CODING_STANDARDS 6.6, `tests/unit/client-server-boundary.test.ts`).
import { reportFlag, type ReportKey } from "@/modules/reports/contract";

/**
 * What every §53 report endpoint requires of a caller, in §62's and §33's
 * order (PRD §21.3, §22.1, §33, §53; ADR-0013; #127).
 *
 * Four checks, in this order and no other, exactly as
 * `src/app/api/dashboard/authorize.ts` and `src/app/api/residents/authorize.ts`
 * make them:
 *
 * 1. **A tenant.** The hostname's, and the only municipality any report here
 *    can be about (§14, CODING_STANDARDS 1.1).
 * 2. **A permission** — `org:report:read`, *may this actor read figures about
 *    this municipality at all* (§21.3). The same key §48's widgets are behind,
 *    which is what makes "the report restates a dashboard figure" true of the
 *    authorization as well as of the arithmetic.
 * 3. **A scope** — *over which rows* (§22.1). CODING_STANDARDS 1.3 requires
 *    both, and here the scope is what the aggregate is computed under rather
 *    than a filter applied to it: a barangay reader's report is their
 *    barangay's because `actorScoped` said so before the count was taken. An
 *    absent scope — a barangay role with no barangay assigned yet (§56.1) —
 *    reaches no rows and is refused here rather than silently counting all of
 *    them (CODING_STANDARDS 1.4).
 * 4. **The capability, last, and only if the report's tier says there is
 *    one** (§33, ADR-0013). An actor who does not hold `org:report:read` is
 *    refused whether `advanced_reports` is on or off, which is what proves the
 *    flag granted nothing: turning it on leaves every refusal above it exactly
 *    as it was (CODING_STANDARDS 1.5). That is the opposite of the order
 *    `src/app/reports/access.ts` uses, and both are deliberate — see that
 *    file.
 *
 * **The report says which report it is, and this function looks the gate up.**
 * A report endpoint never names `advanced_reports`; it names its own key, and
 * `reportFlag` in `@/modules/reports/contract` answers with the flag or with
 * `null`. That is what makes #127's classification enforceable rather than
 * advisory: the tier is declared in one file, read in one function, and a
 * report added to the tuple without a tier does not compile — so a new
 * endpoint cannot arrive ungated by forgetting a line here.
 *
 * `ReportKey` and not a string, so a typo is a compile error rather than a
 * lookup that quietly finds no flag and gates nothing.
 *
 * Async because the gate reads §29's rows, and every path into a report awaits
 * it — including a core report's, which awaits nothing and is the cheap case.
 */
export async function requireReportReader(
  context: RequestContext,
  report: ReportKey,
): Promise<ScopedRequestContext> {
  const tenant = requireTenant(context);

  requirePermission(tenant, "org:report:read");

  const scoped = requireScope(tenant);

  const flag = reportFlag(report);

  if (flag !== null) {
    await requireFeature(tenant, flag);
  }

  return scoped;
}

/**
 * The same pairing as a question rather than a refusal, for the index that has
 * a second answer to give.
 *
 * `/reports` renders a refusal for an actor who may not read figures, and it
 * must not decide that from its own copy of the rule: a page that checked the
 * permission but forgot the scope would list reports whose every read the
 * endpoints refuse (§22.1, CODING_STANDARDS 1.3, 1.4). So the pair lives here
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
