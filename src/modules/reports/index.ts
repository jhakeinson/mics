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
/**
 * §54's CSV, as much of it as a caller outside this module needs.
 *
 * `csvField` and the record separator are deliberately **not** here: they are
 * `csvDocument`'s and `csvRecord`'s internals, and the two unit tests that
 * assert the quoting rules import `./csv` directly, which is what a test of a
 * file's internals should do. `csvRecord` *is* here because it is #131's seam —
 * a streaming producer writes the mark, then the header record, then one record
 * per row, and needs exactly these three.
 */
export { csvDocument, csvRecord, CSV_BOM, CSV_CONTENT_TYPE } from "./csv";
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
