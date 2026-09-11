/**
 * The normalization §59's `normalized_name` and `normalized_phone` are written
 * from (ADR-0007, PRD §42, §51).
 *
 * Pure, and free of the database and of zod: normalization is the rule that
 * decides whether "Peña" and "Pena" are the same person, so
 * CODING_STANDARDS 8.1 wants it testable without either. Nothing here reads a
 * row, a request or a setting.
 *
 * One module for both columns because they answer the same question about
 * different fields — *is this the value someone else already gave us, written
 * differently* — and because §51's search and §42's detection both read the
 * columns this file writes. A second normalization anywhere would eventually
 * disagree with this one, and a record found by search but not flagged as a
 * duplicate is exactly the failure ADR-0007 exists to prevent.
 *
 * Changing anything here is a **backfill**, not a code change: every stored
 * value was produced by the version of these functions that was current when
 * the row was written, and a search normalized by a newer rule would stop
 * matching them.
 */

/**
 * Everything that is not a letter or a digit becomes a separator.
 *
 * A separator rather than nothing, which is the whole of the punctuation rule:
 * deleting the hyphen from "Dela-Cruz" would give "delacruz" and lose the
 * token boundary that makes it match "Dela Cruz", while replacing it keeps two
 * tokens. Unicode-aware, because the letters this is applied to are not all
 * ASCII by the time it runs — `ñ` survives the accent stripping below as `n`,
 * but a name may still carry a letter no decomposition touches.
 */
const NON_ALPHANUMERIC = /[^\p{L}\p{N}]+/gu;

/** Unicode combining marks, which is what NFD leaves an accent as. */
const COMBINING_MARKS = /\p{M}+/gu;

/**
 * A name as the columns store it: unaccented, punctuation stripped,
 * lowercased, tokens sorted, single-spaced (ADR-0007).
 *
 * The four steps in that order, and each earns its place:
 *
 * **Unaccented**, by decomposing to NFD and dropping the combining marks, so
 * "Peña" and "Pena" are one value. This is the JavaScript half of what the
 * `unaccent` extension does in SQL; they agree on every accented Latin letter
 * a Philippine civil registry produces, which is the set this is for. A letter
 * that carries its diacritic *inside* the codepoint rather than as a combining
 * mark — "ø", "ł" — is left as it is, and that is honest rather than
 * half-transliterated.
 *
 * **Punctuation stripped**, so "Jr." and "Jr" and "St. Ana" and "St Ana" are
 * each one value.
 *
 * **Lowercased**, so capitalization is never the difference between two
 * records.
 *
 * **Tokens sorted**, which is the step that does the real work: "Dela Cruz,
 * Juan" and "Juan Dela Cruz" are the same person written in the two orders a
 * Philippine form asks for, and sorting makes them one string. It is also why
 * the stored value reads oddly — `cruz dela juan` — and that is fine, because
 * nothing displays it. Trigram similarity over a sorted token list is what
 * §42 scores and §51 searches.
 *
 * A suffix is kept as a token rather than discarded. "Juan Dela Cruz Jr" and
 * his father "Juan Dela Cruz" are two people, and dropping the suffix would
 * normalize them to one — the opposite of what a registry needs. It still
 * normalizes: "JR.", "Jr" and "jr" are one token, so the suffix distinguishes
 * the two men without also distinguishing two spellings of the same man.
 */
export function normalizeName(value: string): string {
  return value
    .normalize("NFD")
    .replace(COMBINING_MARKS, "")
    .replace(NON_ALPHANUMERIC, " ")
    .toLowerCase()
    .split(" ")
    .filter((token) => token.length > 0)
    .sort()
    .join(" ");
}

/** The identity fields a resident's normalized name is built from (§39). */
export type ResidentName = {
  readonly firstName: string;
  readonly middleName?: string | null;
  readonly lastName: string;
  readonly suffix?: string | null;
};

/**
 * A resident's stored `normalized_name`, from the four identity fields.
 *
 * All four together rather than the first and the last only, because §42's
 * strong signal is the *full* name and a middle name is one of its supporting
 * ones — and because the tokens are sorted anyway, so which field a token came
 * from stops mattering the moment they are joined.
 *
 * The absent fields contribute nothing, which is what `null` in those columns
 * means. A resident with no middle name normalizes to the same string as one
 * whose middle name was never asked for, which is right: the registry does not
 * know they differ.
 */
export function normalizeResidentName(name: ResidentName): string {
  return normalizeName(
    [name.firstName, name.middleName, name.lastName, name.suffix]
      .filter((part): part is string => typeof part === "string")
      .join(" "),
  );
}

/** Everything a person might type between the digits of a phone number. */
const NON_DIGITS = /\D+/g;

/**
 * The Philippine country calling code, and the national significant number's
 * length behind it — a mobile number is ten digits beginning `9`.
 */
const COUNTRY_CODE = "63";
const NATIONAL_NUMBER_LENGTH = 10;
const MOBILE_PREFIX = "9";
/** The trunk prefix a Filipino writes their own number with: `0917…`. */
const TRUNK_PREFIX = "0";

/**
 * A contact number as the column stores it, or `null` when there is no number
 * in it at all.
 *
 * The canonical form is the **national** one — `09171234567` — because that is
 * how the number is written on every form the registry replaces and how a
 * resident reads it out. `+63 917 123 4567`, `0917-123-4567`, `(0917) 1234567`
 * and `9171234567` are one person's one number, and §51 has to find them from
 * whichever the clerk typed.
 *
 * Digits only, then one substitution: a number that arrived with the country
 * code takes the trunk prefix instead, and one that arrived with neither takes
 * the trunk prefix. Anything else is left as its digits — a landline written
 * `(048) 434-1234` becomes `0484341234`, which is still the same landline
 * written the same way every time, and inventing an area code for it would be
 * guessing.
 *
 * `null` and not `""` for a value with no digits, so the column has one
 * spelling of "there is none" (CODING_STANDARDS 2.1: an unusable value is an
 * expected condition here, not an exception — a form's cleared field arrives
 * as an empty string).
 */
export function normalizePhone(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }

  const digits = value.replace(NON_DIGITS, "");

  if (digits.length === 0) {
    return null;
  }

  if (
    digits.startsWith(COUNTRY_CODE) &&
    digits.length === COUNTRY_CODE.length + NATIONAL_NUMBER_LENGTH
  ) {
    return `${TRUNK_PREFIX}${digits.slice(COUNTRY_CODE.length)}`;
  }

  if (digits.startsWith(MOBILE_PREFIX) && digits.length === NATIONAL_NUMBER_LENGTH) {
    return `${TRUNK_PREFIX}${digits}`;
  }

  return digits;
}
