import { z } from "zod";

/**
 * What a municipal administrator supplies about a barangay (PRD §55), as one
 * zod contract shared by the route handlers and the forms.
 *
 * Shared rather than restated: CODING_STANDARDS 2.4 wants validation at the
 * boundary and typed values inward, and a second copy in the browser would be
 * the copy that drifts. The browser's parse is a courtesy — the route parses
 * the same schema again, because the server enforces independently of the UI
 * (CODING_STANDARDS 1.6, §63).
 *
 * `municipalityId` is deliberately absent, and its absence is load-bearing: the
 * municipality is the hostname-resolved tenant and never something a caller
 * names, so there is no field here for one to arrive in (§14,
 * CODING_STANDARDS 1.1). `id`, `status` and the timestamps are absent for the
 * ordinary reason — the id is minted by the application (ADR-0003), and the
 * status moves through its own contract below.
 *
 * This file imports nothing but zod, so the `"use client"` forms can import it
 * without pulling the repository and the database driver into the browser
 * bundle (CODING_STANDARDS 6.6).
 */

/**
 * The Philippine Standard Geographic Code, digits only — the same reading
 * `@/modules/municipalities/contract` takes of a municipality's: nine digits is
 * the pre-2021 form and ten the current one, both are in circulation, and the
 * platform does not decide which vintage a unit may quote.
 */
const PSGC_PATTERN = /^\d{9,10}$/;

/**
 * Free text a barangay hall supplies about itself. Trimmed, bounded, and
 * emptiness normalized to `null`: an administrator who clears the input means
 * "there is none", and storing `""` beside `null` would give the column two
 * spellings of the same absence.
 */
const optionalDetail = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => (value.length === 0 ? null : value))
    .nullable();

export const createBarangayInput = z.object({
  /**
   * Unique within the municipality and not beyond it (§60). Nothing in this
   * schema can check that — it is the table's constraint, and the repository
   * turns its violation into a field-level answer on this same field (§85).
   */
  name: z.string().trim().min(1, "Enter the barangay's name.").max(200),
  psgcCode: z
    .string()
    .trim()
    .regex(PSGC_PATTERN, "A PSGC code is nine or ten digits."),
  address: optionalDetail(300).optional(),
  contactInformation: optionalDetail(300).optional(),
});

export type CreateBarangayInput = z.infer<typeof createBarangayInput>;

/**
 * Correcting a barangay's details (§55, `org:barangay:update` in §21.3), as a
 * patch rather than a replacement.
 *
 * Partial because §46 records a diff and not a snapshot: a caller that sends
 * only what it changed says so at the boundary, and a key it did not send is
 * *not supplied* rather than a change to nothing — the reading `buildAuditDiff`
 * and Drizzle's `update()` already share, so the same object goes to both.
 *
 * An empty patch is refused rather than answered with an unchanged row: it
 * would write an audit row naming no field, which is a mutation that did not
 * happen (§46).
 *
 * `status` is not reachable from here. Deactivation is its own operation with
 * its own answer to give — the records already attributed to the barangay stay
 * put (§47) — and folding it into the details form would make it a field
 * someone changes while fixing a phone number.
 */
export const updateBarangayInput = createBarangayInput
  .partial()
  .refine((patch) => Object.keys(patch).length > 0, {
    message: "Change at least one detail.",
  });

export type UpdateBarangayInput = z.infer<typeof updateBarangayInput>;

/**
 * Whether the barangay accepts new records (§55, §47).
 *
 * The status itself rather than a verb, so one endpoint has one home: a
 * `/deactivate` beside a `/reactivate` would be two routes holding one
 * decision, and the reversibility §47 asks for would live in whichever of them
 * was remembered. The set is the column's, so a third state would have to be
 * declared in the schema before it could be requested.
 */
export const barangayStatusInput = z.object({
  status: z.enum(["ACTIVE", "INACTIVE"]),
});

export type BarangayStatusInput = z.infer<typeof barangayStatusInput>;

/**
 * A barangay's own details, in the order §55 lists them and both forms show
 * them. Shared by the create and the edit, so a field added to §55 appears on
 * both rather than on whichever one was remembered.
 */
export const BARANGAY_FIELDS = [
  "name",
  "psgcCode",
  "address",
  "contactInformation",
] as const satisfies readonly (keyof CreateBarangayInput)[];

export type BarangayField = (typeof BARANGAY_FIELDS)[number];

const FIELD_SET: ReadonlySet<string> = new Set(BARANGAY_FIELDS);

/**
 * Narrows a key the server blamed to one of this form's inputs.
 *
 * The server's `fieldErrors` arrive over HTTP, so they are untrusted input like
 * any other body: a key from a newer deployment must not become an input this
 * build has no home for (CODING_STANDARDS 2.1). A boolean rather than a throw,
 * because the caller has a second answer — the contract's own message.
 */
export function isBarangayField(value: string): value is BarangayField {
  return FIELD_SET.has(value);
}
