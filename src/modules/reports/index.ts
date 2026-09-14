/**
 * The reports module's public surface (PRD §53, §66).
 *
 * What it holds is the capability §53's reports are gated on — the flag key and
 * §28's parameters — so the surface that omits itself without it and the
 * browser spec that proves it does read one declaration rather than two copies
 * of a string (`./capability.ts`); and, since #128, the machinery an export is
 * written with.
 *
 * **Every file behind this barrel is pure.** None of them opens a database, and
 * none imports drizzle, zod or anything under `src/app` — an encoder takes
 * strings and returns a string, a column table reads a permission off a
 * resolved context, a file name is built from three strings. That is what lets
 * the whole of §54's format be unit-tested without a request
 * (CODING_STANDARDS 8.1), and it is what makes these the seam #131's streaming
 * producer and #132's audit write can be added around without touching any of
 * it.
 */
export {
  ADVANCED_REPORTS_FLAG,
  DEFAULT_RECENT_ACTIVITY_LIMIT,
  MAX_RECENT_ACTIVITY_LIMIT,
  recentActivityLimit,
} from "./capability";
export {
  csvDocument,
  csvField,
  csvRecord,
  CSV_BOM,
  CSV_CONTENT_TYPE,
  CSV_RECORD_SEPARATOR,
} from "./csv";
export {
  contentDispositionAttachment,
  exportFilename,
  filenameSlug,
} from "./filename";
export {
  residentExportCells,
  residentExportColumns,
  residentExportHeader,
  RESIDENT_EXPORT_COLUMNS,
  type ResidentExportColumn,
  type ResidentExportRecord,
} from "./resident-export";
