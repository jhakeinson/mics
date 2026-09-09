import { z } from "zod";

/**
 * What a super administrator supplies to create a municipality (PRD §57), as
 * one zod contract shared by the route handler and the form.
 *
 * Shared rather than restated: CODING_STANDARDS 2.4 wants validation at the
 * boundary and typed values inward, and a second copy in the browser would be
 * the copy that drifts. The browser's parse is a courtesy — the route parses
 * the same schema again, because the server enforces independently of the UI
 * (CODING_STANDARDS 1.6, §63).
 *
 * `id`, `status` and `clerk_org_id` are deliberately absent: the id is minted
 * by the application (ADR-0003), and the other two are ADR-0005's business, not
 * a caller's.
 */

/**
 * The Philippine Standard Geographic Code, digits only. Nine digits is the
 * pre-2021 form and ten the current one, and both are in circulation, so both
 * are accepted rather than the platform deciding which vintage a municipality
 * may quote.
 */
const PSGC_PATTERN = /^\d{9,10}$/;

export const createMunicipalityInput = z.object({
  name: z.string().trim().min(1, "Enter the municipality's name.").max(200),
  province: z.string().trim().min(1, "Enter the province.").max(120),
  region: z.string().trim().min(1, "Enter the region.").max(120),
  psgcCode: z
    .string()
    .trim()
    .regex(PSGC_PATTERN, "A PSGC code is nine or ten digits."),
});

export type CreateMunicipalityInput = z.infer<typeof createMunicipalityInput>;

/** The form's fields, in the order §57 lists them and the form shows them. */
export const CREATE_MUNICIPALITY_FIELDS = [
  "name",
  "province",
  "region",
  "psgcCode",
] as const satisfies readonly (keyof CreateMunicipalityInput)[];

export type CreateMunicipalityField = (typeof CREATE_MUNICIPALITY_FIELDS)[number];
