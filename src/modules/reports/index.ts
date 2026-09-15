/**
 * The reports module's public surface (PRD §53, §66).
 *
 * Three things, and they are deliberately separate files:
 *
 * - **`./capability.ts`** — the flag §53's *advanced* reports are gated on and
 *   §28's parameters for the index's recent-activity panel. Pure, and imported
 *   directly by `tests/e2e/feature-flag-gating.spec.ts` rather than through
 *   this barrel, which would pull the repository and `pg` into the harness.
 * - **`./contract.ts`** — §53's ten reports, each classified core or advanced,
 *   as a closed tuple and a `Record` indexed by it. A report with no
 *   classification does not compile.
 * - **`./query-contract.ts`** — what a report's address carries, as a total,
 *   per-field-forgiving zod contract with no field naming a tenant.
 *
 * Everything below is additive. A ticket that adds a report adds its reader
 * beside `./residents-by-barangay.ts` and appends an export here; it does not
 * restructure this file.
 */
export {
  ADVANCED_REPORTS_FLAG,
  DEFAULT_RECENT_ACTIVITY_LIMIT,
  MAX_RECENT_ACTIVITY_LIMIT,
  recentActivityLimit,
} from "./capability";

export {
  availableReports,
  reportFlag,
  reportOffered,
  REPORT_KEYS,
  REPORT_TIERS,
  REPORTS,
  type AvailableReport,
  type ReportDefinition,
  type ReportKey,
  type ReportTier,
} from "./contract";

export {
  orderedReportRows,
  reportQuery,
  DEFAULT_REPORT_SORT,
  DEFAULT_REPORT_SORT_DIRECTION,
  REPORT_SORTS,
  REPORT_SORT_DIRECTIONS,
  type ReportQuery,
  type ReportRow,
  type ReportSort,
  type ReportSortDirection,
} from "./query-contract";

export {
  residentsByBarangayReport,
  type BarangayPopulationReport,
} from "./residents-by-barangay";
