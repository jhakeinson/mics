/**
 * What an exported file is called, and how that name is put on a response
 * (PRD §53, §54; #128).
 *
 * **Pure**, so `tests/unit/report-filename.test.ts` can assert the whole rule
 * — the slug, the date, the header — without a request or a tenant
 * (CODING_STANDARDS 8.1). It takes the municipality's name as a string; *which*
 * municipality is the hostname's answer and the route's business (§14,
 * CODING_STANDARDS 1.1), and a pure file has no way to get it wrong.
 *
 * **Why the name is three parts.** A staff member exports the registry
 * filtered one way, exports it filtered another way an hour later, and next
 * month is asked which of the two the figure in a memo came from. Two files
 * both called `export.csv` — or worse, `export.csv` and `export (1).csv` —
 * cannot answer that. The municipality says whose register it is, which
 * matters the moment a provincial office holds files from several; the subject
 * says what was taken out; the day says when. §54 asks for exactly those
 * three.
 *
 * **What it deliberately does not carry is the filters.** A name that spelled
 * out the query would be unreadable at any real number of filters and would
 * still be incomplete — and the honest record of what a file contains is the
 * file, whose header row and rows are right there. §54 asks the name to
 * *identify* the export, not to reproduce it.
 */

/** Combining marks, which is what NFD leaves an accent as. */
const COMBINING_MARKS = /\p{M}+/gu;

/** Everything that is not an ASCII letter or digit, collapsed to one hyphen. */
const NON_FILENAME_SAFE = /[^a-zA-Z0-9]+/g;

const TRIMMABLE_HYPHENS = /^-+|-+$/g;

/**
 * How long a single part of the name may be.
 *
 * Not a security bound — the parts are a tenant's own name and a constant —
 * but filesystems and mail gateways have limits that a municipality with a
 * ceremonial full name could reach, and a truncated readable name beats a
 * download a browser silently renames.
 */
const MAX_SLUG_LENGTH = 60;

/**
 * A name as a file name may carry it: unaccented, ASCII, hyphen-separated,
 * lower case.
 *
 * **Unaccented rather than percent-encoded**, and that is the decision worth
 * recording: `Peñaranda` becomes `penaranda`, which every operating system,
 * archive tool and mail gateway on the path can carry unchanged, where the
 * encoded form is legible to none of them and is what produces the
 * `Pe%C3%B1aranda.csv` a person then has to rename. The municipality's real
 * name is inside the file's own subject line where it is not a path segment.
 *
 * **Not `normalizeResidentName`**, although the accent-stripping step is the
 * same idea. That function is ADR-0007's matching machinery — it also sorts
 * tokens, so `San Roque` would come out `roque san` — and its prose says in as
 * many words that changing it is a backfill. A file name must not be able to
 * change what a search matches, and a change to matching must not rename
 * everybody's downloads.
 *
 * An empty answer is possible — a name written entirely in a script NFD does
 * not decompose to ASCII — and is the caller's to handle; `exportFilename`
 * below substitutes a constant rather than producing `--residents-2026-09-15`.
 */
export function filenameSlug(value: string): string {
  return value
    .normalize("NFD")
    .replaceAll(COMBINING_MARKS, "")
    .replaceAll(NON_FILENAME_SAFE, "-")
    .replaceAll(TRIMMABLE_HYPHENS, "")
    .toLowerCase()
    .slice(0, MAX_SLUG_LENGTH)
    .replaceAll(TRIMMABLE_HYPHENS, "");
}

/**
 * What a municipality whose name slugifies to nothing is called in a file
 * name.
 *
 * A constant rather than the municipality's id: an id in a file name is a
 * secret-shaped string a person will paste into a ticket, and it identifies
 * nothing to the reader anyway. The file still says which municipality it is
 * from — the tenant is the hostname it was downloaded from, and the export's
 * own subject line is in the sheet.
 */
const UNNAMEABLE_MUNICIPALITY = "municipality";

/**
 * The file name for one export: municipality, subject, day, `.csv`.
 *
 * `on` is a calendar day as `YYYY-MM-DD` and is passed in rather than read
 * from the clock here, for the reason every other derived-on-the-day value in
 * this codebase is passed in (ADR-0020): the day has to be the *registry's*
 * day rather than the server's, it is already resolved once per request as
 * part of §40's classification basis, and a second reading of it could put
 * yesterday's date on a file holding today's rows.
 *
 * Hyphens throughout and no spaces, so the name survives a shell, a URL and a
 * mail attachment without quoting.
 */
export function exportFilename(options: {
  readonly municipality: string;
  /** What was exported, as a slug: `residents`. */
  readonly subject: string;
  /** The registry's own calendar day, `YYYY-MM-DD`. */
  readonly on: string;
}): string {
  const municipality = filenameSlug(options.municipality) || UNNAMEABLE_MUNICIPALITY;

  return `${municipality}-${filenameSlug(options.subject)}-${options.on}.csv`;
}

/** ASCII double quotes and backslashes, which are the only characters that can
 * break out of the quoted-string form below. */
const HEADER_UNSAFE = /["\\]/g;

/**
 * The `Content-Disposition` value that makes a browser save the file rather
 * than render it, under the name above.
 *
 * `attachment`, because the alternative is a browser painting a few thousand
 * comma-separated lines into a tab — which is not what pressing *Export* means,
 * and on a phone is unrecoverable.
 *
 * **One `filename=` and no `filename*=`.** RFC 6266's extended form exists to
 * carry a name that is not ASCII, and `exportFilename` has already made sure
 * this one is: `filenameSlug` emits `[a-z0-9-]` and nothing else. Emitting both
 * forms for a name that cannot differ between them would be two spellings of
 * one string for every user agent to reconcile.
 *
 * The quote and backslash are **stripped** rather than escaped, and that is the
 * safer of the two: a quoted-string form that escapes has to be unescaped by
 * every user agent identically, and they do not — where removing the two
 * characters outright leaves a name that cannot be read as anything but a name.
 * It is belt and braces either way, because `exportFilename` already emits
 * `[a-z0-9-]`; it is kept because this function is exported, a later caller may
 * hand it a name from somewhere else, and a header a caller can put a quote into
 * is a header they can put a second directive into (CODING_STANDARDS 2.2).
 */
export function contentDispositionAttachment(filename: string): string {
  return `attachment; filename="${filename.replaceAll(HEADER_UNSAFE, "")}"`;
}
