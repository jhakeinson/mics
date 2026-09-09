import type { ZodError } from "zod";

import type { BrandingPayload } from "@/app/api/branding/payload";
import {
  BRANDING_COLOUR_FIELDS,
  updateBrandingInput,
  type UpdateBrandingInput,
} from "@/modules/branding/contract";

/**
 * What the branding editor holds, and what it sends (PRD §17, §19; stories 1,
 * 4, 5, 7).
 *
 * Pure, and separate from the component for the reason every seam in this
 * repository is: the two things a form actually decides — what the inputs
 * start at, and what the stored row becomes when they are submitted — are
 * arithmetic, and asserting them through a rendered input would be asserting
 * them through the slowest available lens.
 *
 * Nothing here restates a rule. The refusals are the shared contract's
 * (`@/modules/branding/contract`), which the route parses again on arrival, so
 * the message an administrator reads beside an input and the message the
 * server would have answered with are the same string (CODING_STANDARDS 1.6,
 * 2.4, §63).
 *
 * Client-safe: zod and types only, no database and no request
 * (CODING_STANDARDS 6.6).
 */

/** The free-text fields, in the order §19 lists them and the editor shows them. */
const BRANDING_TEXT_FIELDS = ["appName", "headerText", "footerText"] as const;

/**
 * Every input the editor has, colours last — the order §19 lists them in, and
 * the order a refusal is reported in.
 *
 * `logoUrl` and `faviconUrl` are absent because the contract has no place for
 * them: an asset is uploaded and its URL is what the upload returns (#41).
 */
export const BRANDING_FORM_FIELDS = [
  ...BRANDING_TEXT_FIELDS,
  ...BRANDING_COLOUR_FIELDS,
] as const;

export type BrandingFormField = (typeof BRANDING_FORM_FIELDS)[number];

/**
 * The editor's state: a string per input, because that is what an input holds.
 *
 * The stored column is nullable and the input is not — an emptied input is
 * `""`, which the contract reads as "clear it". That translation is the whole
 * reason this type is not `BrandingPayload`.
 */
export type BrandingFormValues = Readonly<Record<BrandingFormField, string>>;

export type BrandingFormErrors = Partial<Record<BrandingFormField, string>>;

/**
 * Derived from the field list rather than written out, so the two cannot
 * disagree about which inputs exist — a hand-written sixth entry missing here
 * would be an input the editor never resets and never clears.
 */
export const EMPTY_BRANDING_VALUES: BrandingFormValues = Object.fromEntries(
  BRANDING_FORM_FIELDS.map((field) => [field, ""]),
) as BrandingFormValues;

/**
 * The stored row as the inputs show it, or empty inputs for a municipality
 * that has never been branded (§64.1, story 12).
 */
export function brandingFormValues(branding: BrandingPayload | null): BrandingFormValues {
  if (branding === null) {
    return EMPTY_BRANDING_VALUES;
  }

  return Object.fromEntries(
    BRANDING_FORM_FIELDS.map((field) => [field, branding[field] ?? ""]),
  ) as BrandingFormValues;
}

export type BrandingSubmission =
  | { readonly ok: true; readonly patch: UpdateBrandingInput }
  | { readonly ok: false; readonly errors: BrandingFormErrors };

/**
 * A zod failure as one message per input.
 *
 * Every issue this schema raises has a field path except the "change at least
 * one detail" refine, and that one cannot fire here: the editor shows the
 * whole row and therefore submits the whole row, so the patch always names six
 * fields. An issue with no path would have no input to be shown against, which
 * is why it is dropped rather than promoted to a banner nobody can act on.
 */
function fieldMessages(error: ZodError): BrandingFormErrors {
  return Object.fromEntries(
    error.issues
      .filter((issue) => typeof issue.path[0] === "string")
      .map((issue) => [issue.path[0], issue.message]),
  );
}

/**
 * What the form sends, or which inputs are stopping it.
 *
 * Every field, always. §46 reads a key the patch does not name as *not
 * supplied* rather than as a clearing, so an editor that sent only what looked
 * changed would leave an emptied input's stored value in place — and the
 * administrator would watch the field they cleared come back on the next load.
 *
 * The browser's parse is a courtesy and not the check: the route parses this
 * same schema again on arrival (CODING_STANDARDS 1.6, §63).
 */
export function brandingSubmission(values: BrandingFormValues): BrandingSubmission {
  const parsed = updateBrandingInput.safeParse(values);

  return parsed.success
    ? { ok: true, patch: parsed.data }
    : { ok: false, errors: fieldMessages(parsed.error) };
}
