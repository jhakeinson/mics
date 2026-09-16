/**
 * The reports module's public surface (PRD §53, §54, §66).
 *
 * Five files, deliberately separate, and every one of them **pure**: none opens
 * a database, and none imports drizzle or anything under `src/app`. That is
 * what lets §53's classification and the whole of §54's format be unit-tested
 * without a request (CODING_STANDARDS 8.1), and what lets the `"use client"`
 * surfaces and the Playwright harness import a sibling directly rather than
 * through this barrel, which re-exports readers that do reach the database
 * (CODING_STANDARDS 6.6, `tests/unit/client-server-boundary.test.ts`).
 *
 * - **`./capability.ts`** — the flag §53's *advanced* reports are gated on and
 *   §28's parameters for the index's recent-activity panel. Imported directly
 *   by `tests/e2e/feature-flag-gating.spec.ts` rather than through this barrel,
 *   which would pull the repository and `pg` into the harness.
 * - **`./contract.ts`** — §53's ten reports, each classified core or advanced,
 *   as a closed tuple and a `Record` indexed by it. A report with no
 *   classification does not compile. `reportOffered` is the single availability
 *   rule; nothing restates it.
 * - **`./query-contract.ts`** — what a report's address carries, as a total,
 *   per-field-forgiving zod contract with no field naming a tenant.
 * - **`./window.ts`** — §53's date range, and the one parser here that
 *   *throws*. It states why a report window is rejected where the registry's
 *   filters are forgiven; read it before copying either contract.
 * - **`./suspect-date-of-birth.ts`** and **`./incomplete-address.ts`** — §41's
 *   two data-quality rules, pure and unit-tested, and the values the SQL in
 *   `./repository.ts` is built from rather than a second spelling of (#130).
 * - **`./duplicate-status.ts`** — the stages this report can answer for and
 *   their labels, pure, so
 *   the duplicates report's table can name a stage without the queue's
 *   repository behind it (#130).
 * - **`./csv.ts`** and **`./filename.ts`** — §54's encoding and naming (#128).
 * - **`./resident-export.ts`** — which columns a caller's permissions earn them.
 *
 * Everything below is additive. A ticket that adds a report adds its reader
 * beside `./residents-by-barangay.ts` and appends an export here; it does not
 * restructure this file. The export machinery is likewise the seam #131's
 * streaming producer and #132's audit write are added *around* rather than
 * inside.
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
  breakdownRows,
  orderedReportRows,
  reportOrderingRequested,
  reportQuery,
  DEFAULT_REPORT_SORT,
  DEFAULT_REPORT_SORT_DIRECTION,
  REPORT_SORTS,
  REPORT_SORT_DIRECTIONS,
  type BreakdownRow,
  type ReportQuery,
  type ReportRow,
  type ReportSort,
  type ReportSortDirection,
} from "./query-contract";

export {
  residentsByBarangayReport,
  type BarangayPopulationReport,
} from "./residents-by-barangay";

/**
 * §53's two per-barangay demographic reports (#129), beside the one they are
 * the age-crossed form of. The aggregate underneath them is
 * `@/modules/dashboard`'s, for the reason that module's barrel gives.
 */
export {
  minorsByBarangayReport,
  seniorCitizensByBarangayReport,
  type BarangayAgeGroupEntry,
  type BarangayAgeGroupReport,
} from "./age-groups-by-barangay";

/**
 * §53's four advanced reports (#130).
 *
 * The readers, and the contracts a route handler or a page parses an address
 * with. `./repository.ts` is deliberately **not** here: its aggregates are
 * what these four readers are made of, exactly as `residentsByBarangay` is
 * what `residentsByBarangayReport` is made of, and a caller reaching one
 * directly would be running a report with no ordering and no stated window.
 */
export {
  MAX_REPORT_WINDOW_DAYS,
  REPORT_WINDOW,
  reportWindowQuery,
  reportWindowRequest,
  reportWindowDays,
  resolveReportWindow,
  type ReportWindow,
  type ReportWindowQuery,
  type ReportWindowRequest,
} from "./window";

export {
  recentlyModifiedReport,
  recentlyRegisteredReport,
  type RegistryActivityReport,
} from "./registry-activity";

export {
  DEFAULT_REPORT_DUPLICATE_STATUSES,
  REPORT_DUPLICATE_STATUSES,
  REPORT_DUPLICATE_STATUS_FIELD,
  REPORT_DUPLICATE_STATUS_LABELS,
  type ReportDuplicateStatus,
} from "./duplicate-status";

export {
  potentialDuplicatesQuery,
  potentialDuplicatesReport,
  type PotentialDuplicatesQuery,
  type PotentialDuplicatesReport,
} from "./potential-duplicates";

export {
  dataQualityIssuesReport,
  type DataQualityReport,
} from "./data-quality";

export {
  hasIncompleteAddress,
  INCOMPLETE_ADDRESS_LABEL,
  RESIDENT_ADDRESS_FIELDS,
  type ResidentAddressField,
} from "./incomplete-address";

export {
  IMPLAUSIBLE_AGE_YEARS,
  isSuspectDateOfBirth,
  suspectDateOfBirth,
  suspectDateOfBirthRule,
  SUSPECT_DATE_REASONS,
  SUSPECT_DATE_REASON_LABELS,
  type SuspectDateOfBirthRule,
  type SuspectDateReason,
} from "./suspect-date-of-birth";

export type { BarangayDataQuality } from "./repository";

/**
 * §54's CSV, as much of it as a caller outside this module needs.
 *
 * `csvField` and the record separator are deliberately **not** here: they are
 * `csvDocument`'s and `csvRecord`'s internals, and the two unit tests that
 * assert the quoting rules import `./csv` directly, which is what a test of a
 * file's internals should do.
 *
 * `csvDocumentStream` is #131's, and is what §54's export writes through: the
 * same mark, the same header, the same `csvRecord` per row, enqueued as a
 * cursor yields them rather than concatenated. `csvDocument` stays beside it
 * as the definition the stream's bytes are asserted identical to, and is what
 * a report with a handful of rows should still use — a `ReadableStream` around
 * four rows is machinery for nothing.
 */
export { csvDocument, csvDocumentStream, csvRecord, CSV_BOM, CSV_CONTENT_TYPE } from "./csv";
/** `filenameSlug` likewise stays inside `./filename`: what a caller wants is a
 * file name and the header that carries it, not the slug rule. */
export { contentDispositionAttachment, exportFilename } from "./filename";
export {
  residentExportCells,
  residentExportColumns,
  residentExportHeader,
  RESIDENT_EXPORT_COLUMNS,
  type ResidentExportColumn,
  type ResidentExportRecord,
} from "./resident-export";
/**
 * §46's account of a data release (#132), and the machinery #133's export of
 * the trail writes its own entry through.
 *
 * Server-only, like the repository above it: it reaches `writeAuditLog` and
 * the database with it, so a `"use client"` file must not import this barrel
 * for it (CODING_STANDARDS 6.6, `tests/unit/client-server-boundary.test.ts`).
 * Nothing on a screen needs it — an export is accounted for where it is
 * served.
 */
export {
  recordReportExport,
  AUDIT_TRAIL_EXPORT_ACTION,
  REPORT_EXPORT_ENTITY_TYPE,
  RESIDENT_EXPORT_ACTION,
  type ReportExportEvent,
} from "./export-audit";
