import { normalizeName, normalizePhone } from "./normalization";
import { formatResidentCode } from "./resident-code";

/**
 * What a staff member typed into the one box, read (PRD §51, §50; ADR-0007;
 * #78).
 *
 * §51 lists what a search may be *by* — a resident id, the parts of a name, a
 * date of birth, a barangay, an address, a mobile number — and one box to type
 * them into. Nothing on the screen says which of them is being offered, so
 * this file is where the guess is made: a term is classified once, here, and
 * the repository turns the classification into exactly one predicate.
 *
 * **The barangay is the one §51 field this does not read**, and that is a
 * deferral rather than an omission: §52 makes the barangay a *filter*, #79
 * builds it as one, and a term matched against a barangay's name would answer
 * one word with an entire barangay's roster ranked by nothing. A filter names
 * the unit exactly and composes with a term, which is the better tool for the
 * same question.
 *
 * **Pure, and free of the database, of drizzle and of zod.** It is the rule
 * that decides whether "0917 123 4567" is a phone number or a name, so
 * CODING_STANDARDS 8.1 wants it testable without any of them —
 * `tests/unit/resident-search.test.ts` is the whole of it — and
 * `tests/unit/tenant-repository-contract.test.ts` requires that a file outside
 * the repository list builds no query. The SQL that *uses* this is
 * `src/modules/residents/repository.ts`; what travels between them is the
 * value below, not a fragment of a `where` clause.
 *
 * It reads the same normalization the columns were written by
 * (`./normalization.ts`), and that is the point rather than convenience: a
 * term normalized by a second rule would stop matching rows the first one
 * wrote, which is the failure ADR-0007 exists to prevent. "Peña" finds "Pena"
 * and "Dela Cruz, Juan" finds "Juan Dela Cruz" because both sides of the
 * comparison went through `normalizeName`, not because the query is clever.
 */

/**
 * The similarity a name has to reach to be a match — `pg_trgm`'s own default,
 * named (ADR-0007, §51).
 *
 * Starting at the extension's default is deliberate: it is the value the `%`
 * operator applies on an unconfigured PostgreSQL, so the predicate and this
 * constant agree out of the box, and
 * `tests/integration/resident-search.test.ts` asserts that they still do
 * against the real database rather than trusting it.
 *
 * **Tuning it means raising it.** The repository's predicate is
 * `normalized_name % term` — which is what keeps the `pg_trgm` GIN index in
 * the plan (§82, §83, #80) — narrowed by an explicit
 * `similarity(...) >= this`. `%` reads `pg_trgm.similarity_threshold` and the
 * comparison reads this constant, so a value **above** the server's setting
 * tightens the search with one edit here and nothing else. A value *below* it
 * would be overruled by `%`, and lowering the cutoff therefore also means
 * lowering `pg_trgm.similarity_threshold` on the database — which the
 * integration test's assertion turns into a failure rather than a search that
 * quietly ignored the edit.
 *
 * 0.3 is permissive on short surnames — "Cruz" is similar to "Cruzat" — and
 * the direction a municipality will want is stricter. Whoever moves it should
 * leave the reason here.
 */
export const RESIDENT_NAME_SIMILARITY_THRESHOLD = 0.3;

/**
 * How much of a term is read at all.
 *
 * A trigram comparison is linear in the length of both sides, so an
 * unbounded term is a way to make one query expensive on a table §82 sizes in
 * hundreds of thousands of rows. Longer than any name, address line or number
 * a person types, and short enough that the work is bounded; the contract
 * treats a term past it as unusable and answers with the unsearched page, as
 * it does every other unreadable parameter.
 */
export const MAX_RESIDENT_SEARCH_LENGTH = 120;

/**
 * A term the address index can actually narrow by: one holding a run of at
 * least three letters or digits.
 *
 * `pg_trgm` accelerates `ILIKE '%term%'` by extracting the trigrams that the
 * pattern fully determines, and it treats everything that is not a letter or a
 * digit as a word boundary — so `%ab%` and `%a b%` determine none, and the
 * scan degrades to reading the whole index and rechecking every row it names.
 * At §82's hundreds of thousands of residents that is the registry scanned for
 * two keystrokes (§83; #80 measures it).
 *
 * The *name* branch has no such floor and needs none: `%` compares whole
 * values rather than a pattern, and `pg_trgm` pads a short one, so similarity
 * over the GIN index works on a two-letter surname. A term below this
 * therefore still searches names — only the address is left out, which is why
 * this is a floor on the pattern rather than on the term.
 *
 * The cost is that "12" does not find house number 12 on its own. Accepted:
 * two digits are not an address, and a clerk holding only those has the street
 * or the purok as well.
 */
const INDEXABLE_ADDRESS_TERM = /[\p{L}\p{N}]{3,}/u;

/**
 * One reading of the term, and the only thing the repository is told about it.
 *
 * A closed union rather than a bag of optional fields, because the readings
 * are mutually exclusive and each reaches a different path: three of them are
 * exact and one is fuzzy, and a shape that allowed two at once would be a
 * query with an `or` nobody meant to write.
 *
 * `NO_MATCH` is a reading too, and the one worth naming. §78 asks that a term
 * which looks like a phone number match **nothing** for a caller who may not
 * read the column — rather than falling through to the name path, where it
 * would match nothing *by accident* today and something the day a resident is
 * registered with a number in their surname field. Saying "no rows" out loud
 * is what makes it a decision the repository cannot forget to apply.
 */
export type ResidentSearch =
  /** §43's code, read off a card or a slip. Exact, and unique per tenant. */
  | { readonly kind: "RESIDENT_CODE"; readonly residentCode: string }
  /** §39's `date_of_birth`, which is already its own canonical form. */
  | { readonly kind: "DATE_OF_BIRTH"; readonly dateOfBirth: string }
  /** §59's `normalized_phone`, canonicalized the way the column was written. */
  | { readonly kind: "MOBILE_NUMBER"; readonly normalizedPhone: string }
  /**
   * Everything else: a name, an address, or a fragment of either.
   *
   * Both, not one or the other. A staff member typing "Rizal" may mean the
   * surname or the street, and the term carries nothing that says which — so
   * the query asks both columns and orders by how close the *name* is, which
   * puts a person named Rizal above a person living on it.
   */
  | {
      readonly kind: "TEXT";
      /** The term through ADR-0007's normalization, to compare with the column. */
      readonly normalizedName: string;
      /**
       * The term as a `LIKE` pattern, escaped, for the address columns — or
       * `null` for a term the address index cannot narrow by (see
       * `INDEXABLE_ADDRESS_TERM`).
       *
       * `null` and not an empty pattern: `%%` matches every address there is,
       * which is a term widening the row set, and a pattern the index cannot
       * serve is a sequential scan of the tenant. Both are answered by leaving
       * the branch out and searching names alone.
       */
      readonly addressPattern: string | null;
    }
  /** A term this caller is not entitled to search by. Matches no rows. */
  | { readonly kind: "NO_MATCH" };

/** §43's code as a person writes it: `RES-000123`, `res 123`, `RES123`. */
const RESIDENT_CODE_TERM = /^res[\s-]*(\d{1,9})$/i;

/**
 * The two numeric date shapes the registry's own forms use: ISO
 * `YYYY-MM-DD`, and the `MM/DD/YYYY` a Philippine civil-registry form asks
 * for. Either separator, because a person types whichever their keyboard is
 * nearest.
 *
 * Month names are deliberately not read. "Jan 15 1990" would need a parser
 * whose locale is a second decision, and a term it cannot read falls through
 * to the text path rather than being refused — so the cost of leaving them
 * out is a search that finds nothing, not one that finds the wrong person.
 */
const ISO_DATE_TERM = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/;
const CIVIL_REGISTRY_DATE_TERM = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/;

/**
 * Everything a person puts between the digits of a number they read aloud.
 * `/` is absent on purpose: it is a date separator here, and `03/09/1990` is a
 * birthday rather than a landline.
 */
const PHONE_TERM = /^[\d+()\-.\s]+$/;

/** Below this many digits a run of them is a house number, not a phone. */
const MIN_PHONE_DIGITS = 7;

/** What `LIKE` reads as syntax rather than as text. */
const LIKE_SPECIAL = /[\\%_]/g;

/**
 * The term as a containment pattern, with `LIKE`'s own syntax escaped — or
 * `null` when it is shorter than a trigram.
 *
 * Without the escape a search for `%` would be a search for every resident
 * with an address, which is a term *widening* the row set — the one thing §78
 * says a term must never do. Backslash is escaped first by being in the class,
 * so `\%` cannot be assembled out of two substitutions.
 *
 * Whitespace is collapsed so "Rizal   Street" and "Rizal Street" are one
 * pattern; the address columns are typed by hand and their spacing is not
 * information.
 */
function addressPattern(term: string): string | null {
  if (!INDEXABLE_ADDRESS_TERM.test(term)) {
    return null;
  }

  return `%${term.replace(/\s+/g, " ").replace(LIKE_SPECIAL, "\\$&")}%`;
}

/**
 * `YYYY-MM-DD` for a year, month and day that name a real day, or `null`.
 *
 * The round trip is what rejects 31 February and 29 February 2015: both parse
 * as text and neither is a date, and a query for one would return nothing
 * while looking like it had searched. A term this refuses falls through to the
 * text path.
 */
function calendarDate(year: string, month: string, day: string): string | null {
  const iso = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  const at = new Date(`${iso}T00:00:00Z`);

  if (Number.isNaN(at.getTime())) {
    return null;
  }

  return at.toISOString().slice(0, iso.length) === iso ? iso : null;
}

/**
 * What a term shaped like a date means: the day it names, `null` for a shape
 * that names no day, and `undefined` for a term that is not a date at all.
 *
 * Three answers rather than two, because the middle one has to *stop* the
 * parse: `2015-02-30` and `1990-13-01` are eight digits and hyphens, which is
 * also a phone number's shape, so a bare `null` here would send a mistyped
 * birthday to `normalized_phone` — a search for a number nobody has, reported
 * as no matches, with nothing to tell the clerk their date was the problem.
 * A term that was *reaching* for a date is a text search instead, where at
 * least a name spelled like a date could match.
 */
function dateOfBirthTerm(term: string): string | null | undefined {
  const iso = ISO_DATE_TERM.exec(term);

  if (iso !== null) {
    return calendarDate(iso[1]!, iso[2]!, iso[3]!);
  }

  const local = CIVIL_REGISTRY_DATE_TERM.exec(term);

  if (local !== null) {
    // Month first: `03/09/1990` is the ninth of March, which is how a PSA
    // form and every government template behind this registry print it.
    return calendarDate(local[3]!, local[1]!, local[2]!);
  }

  return undefined;
}

/**
 * What the registry should do with a term — the one classification, made
 * once.
 *
 * **The order of the tests is the whole design**, because the shapes overlap:
 * `1990-01-15` is eight digits and punctuation, so it would read as a phone
 * number if the date were tried second; `RES-000123` contains digits, so it
 * would read as an address fragment if the code were tried last. Exact
 * readings come first, most specific first, and the fuzzy one is the fallback
 * that cannot fail.
 *
 * A bare run of digits shorter than a phone number stays text, deliberately:
 * `123` is far more often a house number than anything else, and reading it
 * as a resident code would answer with one exact row and hide every address
 * on the street.
 *
 * `mayMatchMobileNumber` is a parameter rather than something read here
 * because this file holds no request: the caller answers §21.3's question and
 * this one turns the answer into a reading. `false` yields `NO_MATCH` and not
 * a text search, so the number is not quietly matched against a column the
 * caller may read (§51, CODING_STANDARDS 7.2).
 */
export function parseResidentSearch(
  term: string,
  options: { readonly mayMatchMobileNumber: boolean },
): ResidentSearch {
  const trimmed = term.trim();
  const code = RESIDENT_CODE_TERM.exec(trimmed);

  if (code !== null) {
    // Through the formatter rather than compared as typed, so `res 123`,
    // `RES-123` and `RES-000123` are one search: the column holds the padded
    // spelling, and §51's "reasonable formatting differences" is exactly this
    // (ADR-0003).
    return {
      kind: "RESIDENT_CODE",
      residentCode: formatResidentCode(Number(code[1])),
    };
  }

  const dateOfBirth = dateOfBirthTerm(trimmed);

  if (typeof dateOfBirth === "string") {
    return { kind: "DATE_OF_BIRTH", dateOfBirth };
  }

  // `dateOfBirth === null` is a term that was shaped like a date and named no
  // day; it skips the phone reading rather than becoming one. See
  // `dateOfBirthTerm`.
  if (dateOfBirth === undefined && PHONE_TERM.test(trimmed)) {
    const normalizedPhone = normalizePhone(trimmed);

    if (
      normalizedPhone !== null &&
      normalizedPhone.length >= MIN_PHONE_DIGITS
    ) {
      return options.mayMatchMobileNumber
        ? { kind: "MOBILE_NUMBER", normalizedPhone }
        : { kind: "NO_MATCH" };
    }
  }

  return {
    kind: "TEXT",
    normalizedName: normalizeName(trimmed),
    addressPattern: addressPattern(trimmed),
  };
}
