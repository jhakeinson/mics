import { z } from "zod";

import { calendarDay, residentCalendarToday } from "./calendar";
import type { ResidentName } from "./normalization";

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
 * This file imports nothing but zod, `./calendar.ts` and one erased type from
 * `./normalization.ts`, both of which import nothing themselves, so the
 * `"use client"` forms can import it without pulling the repository and the
 * database driver into the browser bundle (CODING_STANDARDS 6.6). The calendar is shared rather than restated because
 * §40's derivation reads the same "today" this schema refuses a birth after
 * (#75) — two spellings of it would mean a form accepting a date of birth the
 * classification then reads as a negative age, for eight hours a day.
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
  .refine((value) => value <= residentCalendarToday(), {
    message: "A date of birth cannot be in the future.",
  })
  .refine((value) => value >= earliestPlausibleBirth(), {
    message: "Check the year — that date of birth is too far in the past.",
  });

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
 * The same §39 details as a **patch**, for #74's correction or move.
 *
 * `registerResidentInput.partial()` and not a second schema written beside it,
 * which is the one thing this file must not grow: every rule an edit is
 * checked against — the trimming, the bounds, the emptied-to-`null`
 * normalization, the calendar refusal of a future birth, the digit and the
 * address checks — is the rule registration is checked against, because it is
 * literally the same object. A duplicated validator is the failure #74 names
 * as most likely, and it would show up as a form that accepts on edit what it
 * refuses on registration.
 *
 * **Partial means unchanged, never cleared.** A key the caller did not send is
 * absent from the parsed output, and Drizzle reads an absent key as *not
 * supplied* — so the column keeps its value. Clearing an optional detail is
 * `null`, or the `""` an emptied input sends, which `optionalDetail`
 * normalizes to the same `null`. The two are distinguishable here precisely
 * because JSON has no `undefined` to confuse them with.
 *
 * **`residentCode`, `municipalityId` and `barangayId` are unreachable through
 * this, and by the same construction as on registration**: the object has no
 * such keys, so zod strips them from the body before anything downstream sees
 * one. The code is immutable by ADR-0003, and the other two are the
 * hostname-resolved tenant and the record's own barangay rather than anything
 * a caller names (§14, §22.1, CODING_STANDARDS 1.1). A body carrying all three
 * parses to a patch that mentions none of them — and, if it mentions nothing
 * else, to the empty one the refusal below is for.
 *
 * The empty patch is refused rather than answered with an unchanged row. An
 * update that changes nothing would still stamp `updated_at`, still write an
 * audit row and still flush the tenant's cache, so answering `200` would be
 * the system reporting an edit that did not happen. The message carries no
 * field path, because no input is to blame — it reaches the caller as §85's
 * plain `VALIDATION_FAILED` rather than as a message against an input, which
 * is what `ApiErrorPayload.fieldErrors` being absent means.
 */
export const updateResidentInput = registerResidentInput
  .partial()
  .refine((patch) => Object.keys(patch).length > 0, {
    message: "Change at least one detail before saving.",
  });

export type UpdateResidentInput = z.infer<typeof updateResidentInput>;

/**
 * The identity fields `normalized_name` is built from (ADR-0007), named here
 * beside the contract they are keys of.
 *
 * Declared rather than inferred, and read by the repository to decide whether
 * a patch touched the name at all. `satisfies` ties each entry to a real §39
 * field; what it does *not* do is notice a field that is missing, which is
 * the direction that matters here — see the guard below it.
 */
export const RESIDENT_NAME_FIELDS = [
  "firstName",
  "middleName",
  "lastName",
  "suffix",
] as const satisfies readonly (keyof RegisterResidentInput)[];

/** A constraint that only `never` satisfies, so an inhabited argument fails. */
type Exhausted<T extends never> = T;

/**
 * The tuple's *exhaustiveness*, as a compile error rather than a promise.
 *
 * `ResidentName` is what `normalizeResidentName` reads, so it is the honest
 * anchor: a fifth identity part added to §39 has to be added there for the
 * normalization to see it, and this resolves to that key rather than to
 * `never` the moment it is not also in the tuple above. The constraint then
 * refuses it.
 *
 * The failure it exists to prevent is quiet and expensive: a name field the
 * repository does not watch is a field whose correction leaves
 * `normalized_name` stale, giving a resident who is right on their own page
 * and unfindable by §51's search — for every row corrected after the day the
 * field was added.
 *
 * A type-only import, so the contract still reaches the browser carrying
 * nothing but zod and two pure modules (CODING_STANDARDS 6.6).
 */
export type UnwatchedResidentNamePart = Exhausted<
  Exclude<keyof ResidentName, (typeof RESIDENT_NAME_FIELDS)[number]>
>;

/**
 * §39's fields in the order the form shows them, grouped as §39 groups them.
 *
 * Declared here beside the schema so a field added to §39 appears on the form
 * by being added once, and so the form cannot offer an input the contract
 * would reject. Iterated by `src/app/residents/resident-fields.tsx`, which
 * both the registration form and #74's edit form render.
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

/**
 * The longest §47 reason the column takes, as a bound on free text rather than
 * a shape.
 *
 * `deletion_reason` is `text` and has no length of its own, so this is the
 * only thing standing between a paste of a whole case file and a column nobody
 * will read. Generous: a sentence or two is what an archive is explained in,
 * and refusing at 500 characters refuses nothing anybody means to type.
 */
export const MAX_DELETION_REASON_LENGTH = 500;

/**
 * What §47's archive is told: why (PRD §47, CODING_STANDARDS 4.5; #97).
 *
 * **The reason is the whole value of a soft delete.** A row whose `deleted_at`
 * is set and whose `deletion_reason` is blank is a record nobody can later
 * explain — which is the state §47 archives *instead of* deleting to avoid —
 * so a blank one is refused here, at the boundary, with the message on the
 * input that has to change. A missing key and a whitespace-only one reach the
 * same refusal, because `trim()` runs before `min(1)`: "   " is not a reason.
 *
 * A schema rather than a check in the handler, for CODING_STANDARDS 2.4's
 * reason and for §85's: the browser parses this same object before it sends
 * anything, so the archive form answers a blank reason against its own textarea
 * without a round trip, and the route parses it again because the server
 * enforces independently of the UI (CODING_STANDARDS 1.6, §63). The field is
 * named either way — it is the only field there is.
 *
 * There is no `reason` on the restore beside it and no schema for one, which
 * is the asymmetry #97 asks for: an archive removes a record from circulation
 * and has to say why, and putting a record back is the correction of that — the
 * audit row carries who and when, and the reason it names is the one the
 * archive gave.
 */
export const archiveResidentInput = z.object({
  reason: z
    .string("Say why this record is being archived.")
    .trim()
    .min(1, "Say why this record is being archived.")
    .max(
      MAX_DELETION_REASON_LENGTH,
      `Keep the reason under ${MAX_DELETION_REASON_LENGTH} characters.`,
    ),
});

export type ArchiveResidentInput = z.infer<typeof archiveResidentInput>;
