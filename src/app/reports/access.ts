// §46's own pairing, from the trail's authorizer rather than a copy of the
// permission: the recent-activity panel is a history the audit route refuses
// independently, and two spellings of the rule would offer a section whose
// every read comes back 403 (CODING_STANDARDS 1.3, 1.6).
import { mayReadAuditHistory } from "@/app/api/audit-logs/authorize";
import { mayReadReports } from "@/app/api/reports/authorize";
import { isTenantRequestContext } from "@/lib/auth/tenant-request-context";
import { resolveRequestContext } from "@/modules/auth";
import { availableFeature } from "@/modules/feature-flags";
// The narrow contract and capability files and never the module barrel, which
// since #127 re-exports the report readers and the database with them
// (CODING_STANDARDS 6.6 is about the browser bundle; the reason is the same
// one, and every file on this surface takes the same care).
import { ADVANCED_REPORTS_FLAG, recentActivityLimit } from "@/modules/reports/capability";
import { reportFlag, reportOffered, type ReportKey } from "@/modules/reports/contract";

/**
 * What the reports surfaces ask of a caller (PRD §21.3, §28, §32, §33, §53,
 * §63; #54, #127).
 *
 * A file of its own, shared by `/reports` and by every report page under it,
 * so the surfaces of one module cannot answer a caller differently. The
 * permissions come from the routes' own authorizers rather than from copies:
 * an index that checked `org:report:read` and forgot the scope would list
 * reports whose every read the endpoints refuse (§22.1,
 * CODING_STANDARDS 1.3, 1.4).
 *
 * The UX half, and only that. Every route refuses the same caller
 * independently, on its own checks (§63, CODING_STANDARDS 1.6) — omitting a
 * report from a list is not what stops anybody.
 */

export type ReportsAccess = {
  /**
   * Whether this caller may read figures about this municipality at all
   * (§21.3's `org:report:read`, §22.1).
   *
   * `mayReadReports`'s pairing — the permission *and* a scope — so the index
   * cannot offer a report whose endpoint refuses for want of a scope, which is
   * what a barangay role with no barangay assigned yet has (§56.1).
   */
  readonly mayRead: boolean;
  /**
   * Whether this municipality has `advanced_reports` (§33, §88).
   *
   * **Not a permission, and it grants none** (CODING_STANDARDS 1.5). What it
   * decides is which of §53's ten reports exist here at all: the core six are
   * restatements of figures §48 already shows and need no capability, and the
   * four that are analysis over the municipality's history are behind this one
   * (`@/modules/reports/contract` is where the split is declared and argued).
   *
   * It is `delegable: true`, so a municipal administrator may switch it on for
   * their own municipality with no platform write — which is why nothing here
   * or in the tests may assume the platform is the only writer.
   */
  readonly advanced: boolean;
  /** §28's configured size for the recent-activity panel, already evaluated. */
  readonly recentActivityLimit: number;
  /**
   * Whether the recent-activity panel is a section here for them (§21.3's
   * `org:audit:read`; #54).
   *
   * Its own field beside `mayRead`, because the panel is the one part of the
   * index that is not a report: it reads §37's trail, so it is behind the
   * trail's grant, and a municipal employee who may read every report and not
   * the history meets the reports and no panel — absent rather than empty.
   */
  readonly mayReadHistory: boolean;
};

/**
 * The caller's standing on the reports surface, or `null` when there is no
 * municipality to report on.
 *
 * **The capability is no longer what decides whether there is a surface here
 * at all, and that is #127's change to #54's page.** While `/reports` was a
 * placeholder it held one gated panel and nothing else, so a municipality
 * without `advanced_reports` had no reports page for anybody and the page
 * answered 404. It now holds §53's core reports as well, which need no
 * capability, so the page exists for every tenant and the flag decides only
 * which *sections* are on it — the advanced reports and, as before, the
 * recent-activity panel. A capability the municipality does not have is still
 * *absent* rather than disabled: no heading, no markup, nothing saying "ask
 * your administrator" (§33, §63).
 *
 * **A report page one tier down keeps the old behaviour**, because there the
 * flag really is the whole question: `reportPageAccess` below is what a report
 * page asks, and its `available` is `false` — and therefore 404 — for an
 * advanced report in a municipality the rollout has not reached.
 *
 * Every other refusal collapses into the same `null`. A resolution that
 * refused, and a hostname that names no municipality, are a signed-in visitor
 * on the platform's own hostname or on a hostname belonging to nobody, and
 * neither may learn anything about a municipality from which page they were
 * served (§15, CODING_STANDARDS 7.2).
 */
export async function reportsAccess(): Promise<ReportsAccess | null> {
  const resolution = await resolveRequestContext();

  if (
    resolution.kind !== "RESOLVED" ||
    !isTenantRequestContext(resolution.context)
  ) {
    return null;
  }

  const { context } = resolution;
  const evaluation = await availableFeature(context, ADVANCED_REPORTS_FLAG);

  return {
    mayRead: mayReadReports(context),
    advanced: evaluation !== null,
    // §28's parameter, parsed by the feature that defines it. `null` — the
    // capability is off — takes the platform's own default, which nothing
    // renders: the panel is not on the page at all in that case.
    recentActivityLimit: recentActivityLimit(evaluation?.config),
    mayReadHistory: mayReadAuditHistory(context),
  };
}

/**
 * What one report's own page asks of a caller (§21.3, §22.1, §33, §53, §63).
 *
 * `reportsAccess`' two useful halves for a page one tier down, and nothing
 * else: the index needs every field of `ReportsAccess` because it renders
 * every section, and a report's page needs exactly these two.
 */
export type ReportPageAccess = {
  /** `mayReadReports`' pairing — the permission *and* a scope. */
  readonly mayRead: boolean;
  /**
   * Whether this report exists for this municipality, in this build.
   *
   * Two questions and one answer, which is what a page needs: a `null` path is
   * "§53 named it and no ticket has written it yet", and an advanced tier with
   * the capability off is "this municipality has not been given it". Neither
   * is a permission, and both read the same from outside — the report is not
   * there.
   */
  readonly available: boolean;
};

/**
 * The caller's standing on one report's page, or `null` when there is no
 * municipality to report on.
 *
 * **The availability rule is `reportOffered`'s and is not restated here**
 * (`@/modules/reports/contract`). The index lists what `availableReports`
 * returns and this asks that same predicate about one key, so a page cannot
 * 404 for a report the index just offered, or render one it hid. A copy of
 * `path !== null && (CORE || advanced)` lived here until the review of #127
 * pointed out that nothing tested it and that #130's advanced report would
 * rest its whole gate on the copy.
 *
 * **The capability is read only when the tier says there is a gate.**
 * `reportFlag` is the same single tier-to-flag mapping
 * `src/app/api/reports/authorize.ts` gates on, so the page and the endpoint
 * cannot disagree about which flag a report is behind — and a *core* report's
 * page performs no §29 read at all, rather than evaluating a capability whose
 * answer it would discard. That matters beyond one page: §53's core reports
 * are six of the ten, so this is the common path.
 *
 * The flag is asked before the permission here and after it in the route
 * handler, and both orders are deliberate — a page is answering "is there a
 * surface here at all", and the handler must never let a flag stand in for a
 * permission (§33, CODING_STANDARDS 1.5). Enforcement is the endpoint's either
 * way (§63, CODING_STANDARDS 1.6).
 *
 * Every other refusal collapses into the same `null`, for `reportsAccess`'
 * reason (§15, CODING_STANDARDS 7.2).
 */
export async function reportPageAccess(
  key: ReportKey,
): Promise<ReportPageAccess | null> {
  const resolution = await resolveRequestContext();

  if (
    resolution.kind !== "RESOLVED" ||
    !isTenantRequestContext(resolution.context)
  ) {
    return null;
  }

  const { context } = resolution;
  const flag = reportFlag(key);
  const advanced =
    flag === null ? false : (await availableFeature(context, flag)) !== null;

  return {
    mayRead: mayReadReports(context),
    available: reportOffered(key, { advanced }),
  };
}
