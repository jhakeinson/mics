/**
 * When §53's data-quality report calls an address incomplete (PRD §39, §41,
 * §53; #130).
 *
 * **Unlike the date of birth beside it, this emptiness is real.** `purok_sitio`,
 * `house_number` and `street` are all nullable, so a record really can say
 * nothing at all about where below the barangay somebody lives — no inference,
 * no rule to argue about, just three columns that are empty.
 *
 * **What is flagged is "locates the resident nowhere", not "is missing one of
 * the three".** That distinction is the whole design of this file and it comes
 * from the schema's own words: each of the three is optional *by intent* —
 * "a purok is not universal, and a house on an unnamed road still has a
 * resident" (`src/db/schema/residents.ts`). A report that demanded all three
 * would put most of a rural municipality on a work list, and a work list that
 * is mostly correct records is a work list nobody opens. A record with a purok
 * and no street is located; a record with none of the three is not, and is the
 * one a field worker cannot visit.
 *
 * **Blank counts as empty.** A column holding `""` or a run of spaces is a
 * form submitted with the box untouched, and a rule that distinguished it from
 * `NULL` would flag one and not the other for the same act.
 *
 * **One rule, two readers**, exactly as `./suspect-date-of-birth.ts` is: the
 * SQL in `./repository.ts` is built to mean this predicate, and
 * `tests/integration/reports-advanced.test.ts` asserts the database agrees
 * with this function row for row.
 *
 * Pure and importing nothing.
 */

/**
 * The three columns that place a resident below their barangay.
 *
 * Named as a tuple so the report's sentence, the predicate here and the SQL
 * fragment are all reading one list — `additional_address` is deliberately not
 * in it. That column is §39's free-text remainder ("near the chapel"), which
 * is a note rather than an address: a record carrying only that one is still a
 * record nobody can find, and counting it as located would hide exactly the
 * rows this report exists to surface.
 */
export const RESIDENT_ADDRESS_FIELDS = [
  "purokSitio",
  "houseNumber",
  "street",
] as const;

export type ResidentAddressField = (typeof RESIDENT_ADDRESS_FIELDS)[number];

/** The address as much of it as this rule reads. */
export type ResidentAddressFields = {
  readonly [F in ResidentAddressField]: string | null;
};

/**
 * Whether this record says nothing about where below the barangay its resident
 * lives.
 *
 * `every` and not `some`, which is the file's whole argument in one operator.
 */
export function hasIncompleteAddress(address: ResidentAddressFields): boolean {
  return RESIDENT_ADDRESS_FIELDS.every(
    (field) => (address[field] ?? "").trim() === "",
  );
}

/** What the report says the rule is, in the reader's words. */
export const INCOMPLETE_ADDRESS_LABEL =
  "No purok, house number or street recorded";
