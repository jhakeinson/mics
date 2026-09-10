import { z } from "zod";

/**
 * What a barangay employee supplies about a resident (PRD §39, §45), as one
 * zod contract shared by the route handler and the registration form.
 *
 * Shared rather than restated: CODING_STANDARDS 2.4 wants validation at the
 * boundary and typed values inward, and a second copy in the browser would be
 * the copy that drifts. The browser's parse is a courtesy — the route parses
 * the same schema again, because the server enforces independently of the UI
 * (CODING_STANDARDS 1.6, §63).
 *
 * **There is no `municipalityId` and no `barangayId` here, and their absence
 * is the point.** The municipality is the hostname-resolved tenant (§14) and
 * the barangay is the actor's own scope (§22.1), so neither is something a
 * caller names — there is no field for one to arrive in, whatever shape the
 * request is given. A resident therefore cannot be filed against another unit
 * by a body, a query string or a header (§80, CODING_STANDARDS 1.1).
 *
 * `residentCode`, `status`, the normalized columns and the actor and timestamp
 * columns are absent for the ordinary reasons: the code is allocated inside
 * the write transaction and immutable afterwards (ADR-0003), the normalized
 * columns are derived from the identity fields (ADR-0007), and the rest are
 * the system's record of the write rather than input to it.
 *
 * This file imports nothing but zod, so the `"use client"` form can import it
 * without pulling the repository and the database driver into the browser
 * bundle (CODING_STANDARDS 6.6).
 */

/**
 * Free text a clerk types about a resident. Trimmed, bounded, and emptiness
 * normalized to `null`: a cleared input means "there is none", and storing
 * `""` beside `null` would give the column two spellings of the same absence
 * — which for `normalized_phone` would also give §51's search two.
 */
const optionalDetail = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => (value.length === 0 ? null : value))
    .nullable()
    .optional();

/** A required name part: present, non-blank, and bounded. */
const requiredName = (message: string) =>
  z.string().trim().min(1, message).max(100);

/** §39's sex, as the column declares it. */
export const RESIDENT_SEXES = ["MALE", "FEMALE"] as const;

/** §39's civil status, as the column declares it. */
export const CIVIL_STATUSES = [
  "SINGLE",
  "MARRIED",
  "WIDOWED",
  "SEPARATED",
  "ANNULLED",
  "DIVORCED",
] as const;

/**
 * The oldest date of birth the form accepts, as an age in years.
 *
 * A bound rather than none, because the mistake this catches is a mistyped
 * year — `1092` for `1992` — and a resident recorded as 900 years old breaks
 * every §40 classification and §53 report downstream. Generous enough that no
 * living person is refused: the oldest verified human age is under 125.
 */
export const MAX_RESIDENT_AGE_YEARS = 130;

/**
 * The calendar the registry's dates are read in.
 *
 * Named, and not the server's own: "today" is what a clerk in a barangay hall
 * would write on the form, and the process may be running anywhere. UTC is the
 * wrong answer by eight hours — between midnight and 08:00 in Manila it is
 * still yesterday in UTC, so a baby born this morning would be refused as
 * born in the future, which is the exact timezone dependence this column's
 * `date` type exists to avoid.
 *
 * A single national timezone is correct rather than a simplification: the
 * Philippines observes PST (UTC+8) countrywide and has no daylight saving.
 */
export const RESIDENT_CALENDAR_TIME_ZONE = "Asia/Manila";

/**
 * A date of birth, as the `date` column stores it: `YYYY-MM-DD`, a real
 * calendar day, not in the future and not implausibly far in the past.
 *
 * A string throughout, deliberately. §40 derives age at query time from a
 * calendar date, and a `Date` here would attach the server's timezone to a
 * birthday — so "who turns 18 today" would depend on where the process runs.
 * `z.iso.date()` checks the shape *and* the day, so `2025-02-30` is refused
 * rather than silently rolled forward the way `new Date()` would roll it.
 *
 * Both bounds are read on the Philippine calendar and compared as strings,
 * which is safe because ISO dates sort lexicographically and both sides are
 * the same fixed width.
 */
const dateOfBirth = z
  .iso.date("Enter the date of birth as a calendar date.")
  .refine((value) => value <= today(), {
    message: "A date of birth cannot be in the future.",
  })
  .refine((value) => value >= earliestPlausibleBirth(), {
    message: "Check the year — that date of birth is too far in the past.",
  });

/**
 * A moment as the Philippine calendar's `YYYY-MM-DD`.
 *
 * `en-CA` because its short date format *is* ISO 8601, so the parts need no
 * reassembling; the timezone is what the conversion is for.
 */
const CALENDAR_DAY = new Intl.DateTimeFormat("en-CA", {
  timeZone: RESIDENT_CALENDAR_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function calendarDay(at: Date): string {
  return CALENDAR_DAY.format(at);
}

/** Today, where the resident is. */
function today(): string {
  return calendarDay(new Date());
}

/**
 * The same calendar day, a lifetime ago. The subtraction is in UTC and the
 * formatting is not, which is fine at this distance: the bound is a
 * data-entry guard against a mistyped year, and a day either side of 130
 * years refuses nobody who is alive.
 */
function earliestPlausibleBirth(): string {
  const bound = new Date();

  bound.setUTCFullYear(bound.getUTCFullYear() - MAX_RESIDENT_AGE_YEARS);

  return calendarDay(bound);
}

export const registerResidentInput = z.object({
  /** §39's identity. First and last are required by #73; the rest are not
   * everybody's, and a form that demanded them would invent data. */
  firstName: requiredName("Enter the resident's first name."),
  middleName: optionalDetail(100),
  lastName: requiredName("Enter the resident's last name."),
  suffix: optionalDetail(20),

  dateOfBirth,
  sex: z.enum(RESIDENT_SEXES, "Choose the resident's sex."),
  civilStatus: z.enum(CIVIL_STATUSES, "Choose the resident's civil status."),
  /**
   * Optional here and defaulted by the column, not by this schema: a row
   * inserted by a later phase's import carries the default too, and a default
   * written in two places is one that eventually disagrees with itself (§39).
   */
  citizenship: optionalDetail(100),

  /** §39's address below the barangay. The barangay itself is not here. */
  purokSitio: optionalDetail(200),
  houseNumber: optionalDetail(50),
  street: optionalDetail(200),
  additionalAddress: optionalDetail(300),

  /**
   * §39's contact details, both optional in the PRD's own words.
   *
   * The mobile number is bounded and otherwise unparsed here: normalization is
   * `./normalization.ts`'s and happens on the way to the column, so a clerk
   * who types `+63 917 123 4567` is not refused for punctuation the system is
   * about to strip anyway. What the form must not accept is something with no
   * number in it at all, which the digit check below is for.
   */
  mobileNumber: optionalDetail(30).refine(
    (value) => value === null || value === undefined || /\d/.test(value),
    { message: "Enter a mobile number, or leave it blank." },
  ),
  /**
   * Trimmed and emptied to `null` like every other optional detail *before*
   * the address check, so a clerk who clears the field is not told their
   * absent email is malformed.
   */
  email: optionalDetail(255).refine(
    (value) =>
      value === null || value === undefined || z.email().safeParse(value).success,
    { message: "Enter a valid email address, or leave it blank." },
  ),
});

export type RegisterResidentInput = z.infer<typeof registerResidentInput>;

/**
 * §39's fields in the order the form shows them, grouped as §39 groups them.
 *
 * Declared here beside the schema so a field added to §39 appears on the form
 * by being added once, and so the form cannot offer an input the contract
 * would reject. Iterated by `src/app/residents/new/resident-fields.tsx`.
 */
export const RESIDENT_IDENTITY_FIELDS = [
  "firstName",
  "middleName",
  "lastName",
  "suffix",
  "dateOfBirth",
  "sex",
  "civilStatus",
  "citizenship",
] as const satisfies readonly (keyof RegisterResidentInput)[];

export const RESIDENT_ADDRESS_FIELDS = [
  "purokSitio",
  "houseNumber",
  "street",
  "additionalAddress",
] as const satisfies readonly (keyof RegisterResidentInput)[];

export const RESIDENT_CONTACT_FIELDS = [
  "mobileNumber",
  "email",
] as const satisfies readonly (keyof RegisterResidentInput)[];

export const RESIDENT_FIELDS = [
  ...RESIDENT_IDENTITY_FIELDS,
  ...RESIDENT_ADDRESS_FIELDS,
  ...RESIDENT_CONTACT_FIELDS,
] as const;

export type ResidentField = (typeof RESIDENT_FIELDS)[number];

const FIELD_SET: ReadonlySet<string> = new Set(RESIDENT_FIELDS);

/**
 * Narrows a key the server blamed to one of this form's inputs.
 *
 * The server's `fieldErrors` arrive over HTTP, so they are untrusted input like
 * any other body: a key from a newer deployment must not become an input this
 * build has no home for (CODING_STANDARDS 2.1). A boolean rather than a throw,
 * because the caller has a second answer — the contract's own message.
 */
export function isResidentField(value: string): value is ResidentField {
  return FIELD_SET.has(value);
}
