import { ADVANCED_REPORTS_FLAG } from "./capability";

/**
 * §53's ten reports, and which of them `advanced_reports` gates
 * (PRD §33, §48, §49, §53, §88; ADR-0013; #127).
 *
 * **This file is the classification, and it is the reason a report cannot
 * arrive ungated by accident.** `REPORT_KEYS` is a closed tuple and `REPORTS`
 * is a `Record` indexed by it, which is the pattern `FEATURE_FLAGS`
 * (`src/lib/feature-flags/registry.ts`) and `AUDIT_ACTION_PRESENTATIONS`
 * (`src/modules/audit/contract.ts`) already use: a key added to the tuple with
 * no definition below fails to compile, and a definition with no key fails
 * too. So the eleventh report somebody writes has to answer "core or
 * advanced?" before it type-checks, rather than defaulting to whichever the
 * author forgot.
 *
 * **Where the line is.** `advanced_reports` gates reporting *depth*, and the
 * test is whether the report restates a figure the reader already has on §48's
 * dashboard:
 *
 * - **Core** — residents by barangay, by age group, by sex, by civil status,
 *   and minors and senior citizens by barangay. Every one is a Phase 9
 *   aggregate already rendered as a dashboard widget, so gating it would take
 *   away on one surface what the tenant already has on another.
 * - **Advanced** — recently registered, recently modified, potential
 *   duplicates, data-quality issues. These are analysis over the
 *   municipality's history and its record quality rather than a restatement of
 *   its population, which is what §88 means by depth.
 *
 * **The flag grants no permission either way** (§33, CODING_STANDARDS 1.5).
 * `org:report:read` decides who may run any of these; the tier decides only
 * whether the capability exists for the tenant at all. An actor without the
 * permission is refused identically with the flag on and with it off, which is
 * what proves the flag granted nothing — see
 * `src/app/api/reports/authorize.ts`, which is the one place the tier is
 * turned into a gate.
 *
 * **Pure, and deliberately so.** It imports one sibling — `./capability`, for
 * the flag key's single declaration — and nothing else, so a `"use client"`
 * file and the Playwright harness may both read it without pulling the
 * repository and the `pg` driver in behind it (CODING_STANDARDS 6.6,
 * `tests/unit/client-server-boundary.test.ts`).
 */

/**
 * Whether a report is reporting *depth* or a restatement of §48.
 *
 * A two-member tuple rather than a boolean, because the value is read as a
 * name at every call site — `tier: "CORE"` says what it means where
 * `gated: false` would need the reader to remember which way round it went —
 * and because a third tier, if §88 ever grows one, is then an addition here
 * and a compile error at the mapping below rather than a second boolean.
 */
export const REPORT_TIERS = ["CORE", "ADVANCED"] as const;

export type ReportTier = (typeof REPORT_TIERS)[number];

/**
 * §53's ten reports, by key.
 *
 * The key **is** the last segment of the report's address (see `path` below),
 * so it is kebab-case rather than camelCase: it is a thing that appears in a
 * URL a staff member shares, and two spellings of it — one for the route and
 * one for the record — is exactly the drift this tuple exists to prevent.
 *
 * **In §53's own order, one to ten**, rather than grouped by tier: the index
 * walks this tuple, so the order a reader meets the reports in is the order
 * the specification lists them, and a tenant whose capability changes finds
 * the ones it still has where they were. Grouping by tier would have made the
 * list reshuffle when `advanced_reports` was switched on.
 *
 * All ten are here although this phase builds one of them, and that is the
 * point rather than an overreach: §53 names ten, so ten are classified, and
 * #129–#133 each fill in a `path` that is currently `null`. A ticket that
 * added its key here as it built its page would be a ticket that got to choose
 * its own tier, which is what #127 was asked to settle centrally.
 */
export const REPORT_KEYS = [
  "residents-by-barangay",
  "minors-by-barangay",
  "senior-citizens-by-barangay",
  "residents-by-age-group",
  "residents-by-sex",
  "residents-by-civil-status",
  "recently-registered",
  "recently-modified",
  "potential-duplicates",
  "data-quality-issues",
] as const;

export type ReportKey = (typeof REPORT_KEYS)[number];

/**
 * What one report declares.
 *
 * The type parameter is what stops
 * `"residents-by-sex": { key: "residents-by-barangay" }` from compiling, and
 * it is `FeatureFlagDefinition`'s trick for the same reason: without it the
 * record could contradict its own index and a misspelling would be a failing
 * test rather than a compile error.
 *
 * `path` is typed from the key — `` `/reports/${K}` `` — so the address and
 * the record cannot disagree about which report a reader landed on, and a page
 * filed under the wrong folder does not type-check.
 */
export type ReportDefinition<K extends ReportKey = ReportKey> = {
  readonly key: K;
  /** Whether `advanced_reports` gates it. See the header. */
  readonly tier: ReportTier;
  /** The heading the index and the report itself are titled with. */
  readonly title: string;
  /** One sentence saying what the report answers, for the index's list. */
  readonly description: string;
  /**
   * Where the report is read, or `null` while §53 has named it and no ticket
   * has built it.
   *
   * **`null` is "declared and classified, not yet written", and it is not a
   * permission or a capability.** A report with no path is simply not on the
   * index, because there is nothing to link at; its tier is already decided,
   * so the ticket that builds it writes a page and replaces one `null` rather
   * than arguing about the gate again.
   */
  readonly path: `/reports/${K}` | null;
};

export const REPORTS: {
  readonly [K in ReportKey]: ReportDefinition<K>;
} = {
  /**
   * §53's first report and the one #127 built: how this reader's population is
   * spread across the barangays they can see, every barangay including the
   * ones at zero.
   *
   * Core, and the clearest case for it: §48's own population-by-barangay
   * widget is the same aggregate, read through the same function
   * (`residentsByBarangay` in `src/modules/dashboard/repository.ts`). A
   * municipality with the dashboard already has this figure on screen.
   */
  "residents-by-barangay": {
    key: "residents-by-barangay",
    tier: "CORE",
    title: "Residents by barangay",
    description:
      "How the register's residents are spread across the barangays you can see. Every barangay appears, including those that have registered nobody.",
    path: "/reports/residents-by-barangay",
  },
  /**
   * Core, although the crossing is new (#129).
   *
   * §48 shows the age groups at the reader's own scope and the population per
   * barangay; this is the two crossed. It is still a restatement of figures
   * the dashboard already publishes rather than depth over the municipality's
   * history, so the line in the header puts it on the core side.
   */
  "minors-by-barangay": {
    key: "minors-by-barangay",
    tier: "CORE",
    title: "Minors by barangay",
    description:
      "How many minors each barangay has registered, for programme planning. Every barangay appears, including those with none.",
    path: "/reports/minors-by-barangay",
  },
  /** Core, for `minors-by-barangay`'s reason (§40; #129). */
  "senior-citizens-by-barangay": {
    key: "senior-citizens-by-barangay",
    tier: "CORE",
    title: "Senior citizens by barangay",
    description:
      "How many senior citizens each barangay has registered. Every barangay appears, including those with none.",
    path: "/reports/senior-citizens-by-barangay",
  },
  /** Core: §48's age-group widget, as a report (§40; #129). */
  "residents-by-age-group": {
    key: "residents-by-age-group",
    tier: "CORE",
    title: "Residents by age group",
    description:
      "Minors, adults and senior citizens, worked out as the report is read from this municipality's own thresholds.",
    path: "/reports/residents-by-age-group",
  },
  /** Core: §49's population-by-sex widget, as a report (§39; #129). */
  "residents-by-sex": {
    key: "residents-by-sex",
    tier: "CORE",
    title: "Residents by sex",
    description:
      "The register's residents by sex. Every recorded value appears, including one nobody holds.",
    path: "/reports/residents-by-sex",
  },
  /** Core: §49's population-by-civil-status widget, as a report (§39; #129). */
  "residents-by-civil-status": {
    key: "residents-by-civil-status",
    tier: "CORE",
    title: "Residents by civil status",
    description:
      "All six civil statuses, including the ones no resident in the register holds.",
    path: "/reports/residents-by-civil-status",
  },
  /**
   * Advanced: §48 fixes its activity window at thirty days and states it on
   * the widget, and a report where the reader picks the range is depth over
   * the municipality's history rather than a restatement of its population
   * (#130).
   *
   * **The four descriptions #130 filled a `path` into also changed**, which is
   * the one thing that ticket touched here beyond the paths. #127 wrote them
   * before the reports existed and they promised a shape the reports do not
   * have: "who was added" and "which records were corrected" read as lists of
   * residents, and all four are distributions *over the barangays* — the unit
   * work is assigned to, and the shape `residents-by-barangay` above already
   * sets. The residents behind a figure are §50's own list, which every one of
   * these reports links at rather than restating. An index entry that promised
   * the wrong shape would be a worse defect than a stale one, since a reader
   * only finds out after opening it.
   */
  "recently-registered": {
    key: "recently-registered",
    tier: "ADVANCED",
    title: "Recently registered residents",
    description:
      "How many residents each barangay added to the register over a period you choose.",
    path: "/reports/recently-registered",
  },
  /** Advanced, for `recently-registered`'s reason (#130). */
  "recently-modified": {
    key: "recently-modified",
    tier: "ADVANCED",
    title: "Recently modified residents",
    description:
      "How many records each barangay changed over a period you choose. Registrations count as changes.",
    path: "/reports/recently-modified",
  },
  /**
   * Advanced: §44's candidates are a statement about the register's *quality*
   * rather than its population, and the queue behind them is its own
   * capability (§42, §44; #130).
   */
  "potential-duplicates": {
    key: "potential-duplicates",
    tier: "ADVANCED",
    title: "Potential duplicate residents",
    description:
      "The candidate pairs already detected, at whichever stages you ask for, so the work can be assigned.",
    path: "/reports/potential-duplicates",
  },
  /** Advanced, for `potential-duplicates`' reason (§41; #130). */
  "data-quality-issues": {
    key: "data-quality-issues",
    tier: "ADVANCED",
    title: "Data-quality issues",
    description:
      "How many records each barangay holds with no address below the barangay, or a date of birth that cannot be right.",
    path: "/reports/data-quality-issues",
  },
};

/**
 * The flag key a report is behind, or `null` when it is behind none.
 *
 * **The one function that turns a tier into a gate**, so the mapping from
 * "advanced" to `advanced_reports` exists once. Its caller is
 * `src/app/api/reports/authorize.ts`; a report endpoint never names the flag
 * itself, which is what makes "a report added later has to be classified"
 * bite — an endpoint that authorizes through the shared authorizer is gated by
 * whatever this file says, and there is no second place to forget.
 *
 * `null` for a core report rather than a flag that is always on: §88 has no
 * such key and CODING_STANDARDS 5.2 would not let one exist, because a flag
 * that is on everywhere is a switch nobody will ever throw.
 */
export function reportFlag(key: ReportKey): typeof ADVANCED_REPORTS_FLAG | null {
  return REPORTS[key].tier === "ADVANCED" ? ADVANCED_REPORTS_FLAG : null;
}

/**
 * A report that has somewhere to link to.
 *
 * `ReportDefinition` with the `null` taken off `path`, so the index renders an
 * entry's address without a non-null assertion and a report declared by §53
 * but not yet written cannot reach a `<Link>`.
 */
export type AvailableReport = ReportDefinition & {
  readonly path: NonNullable<ReportDefinition["path"]>;
};

/**
 * The reports this reader is offered on the index, in §53's own order — which
 * is `REPORT_KEYS`' order, because that tuple is §53's list.
 *
 * Two things narrow it and they are different questions. `advanced` is the
 * *capability* — whether this municipality has `advanced_reports` — and a
 * tenant without it is offered the core reports and simply not the others,
 * absent rather than disabled (§33, §63). A `null` path is *this build*: §53
 * named the report and no ticket has written it, so there is nothing to link
 * at.
 *
 * Neither is authorization. Whether the reader holds `org:report:read` is
 * asked once, by the index itself, and every endpoint refuses independently of
 * whatever this list contained (CODING_STANDARDS 1.6).
 */
export function availableReports(options: {
  readonly advanced: boolean;
}): AvailableReport[] {
  // Widened to the base definition before filtering: `REPORTS[key]` is the
  // narrow `ReportDefinition<K>` the record's index guarantees, and a type
  // predicate cannot narrow a union of ten of those to one shared type.
  const declared: readonly ReportDefinition[] = REPORT_KEYS.map(
    (key) => REPORTS[key],
  );

  return declared.filter(
    (report): report is AvailableReport =>
      report.path !== null && (options.advanced || report.tier === "CORE"),
  );
}

/**
 * Whether one named report is among the ones this reader is offered.
 *
 * **`availableReports`' own answer, narrowed to one key, rather than a second
 * statement of the rule** — and that is the whole point of the function. The
 * index renders the list and a report's page decides whether it is there at
 * all, so the two have to agree about every key; derived this way they cannot
 * disagree, because there is one predicate and the page reads the list the
 * index rendered from. A hand-written `path !== null && (CORE || advanced)`
 * beside the list was the drift this replaces: a third tier, or a change of
 * mind about what a `null` path means, would have had to be remembered in two
 * files, and the failure mode is silent — an index offering a report whose
 * page 404s, or hiding one whose page renders.
 *
 * `advanced` is the capability, exactly as `availableReports` takes it, and is
 * still not a permission (CODING_STANDARDS 1.5): whether the reader may run
 * the report is `org:report:read`, asked separately by the page and again,
 * independently, by the endpoint (§63, CODING_STANDARDS 1.6).
 */
export function reportOffered(
  key: ReportKey,
  options: { readonly advanced: boolean },
): boolean {
  return availableReports(options).some((report) => report.key === key);
}
