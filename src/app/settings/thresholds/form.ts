import type { ZodError } from "zod";

import type { ClassificationThresholdsPayload } from "@/app/api/settings/thresholds/payload";
import {
  updateClassificationThresholdsInput,
  type UpdateClassificationThresholdsInput,
} from "@/modules/residents/classification";

/**
 * What the thresholds editor holds, and what it sends (PRD §40; #76, story 8).
 *
 * Pure, and separate from the component for the reason every seam in this
 * repository is: the two things a form actually decides — what the inputs
 * start at, and what the stored rows become when they are submitted — are
 * arithmetic, and asserting them through a rendered input would be asserting
 * them through the slowest available lens.
 *
 * Nothing here restates a rule. The refusals are the shared contract's
 * (`@/modules/residents/classification`), which the route parses again on
 * arrival, so the message an administrator reads beside an input and the
 * message the server would have answered with are the same string
 * (CODING_STANDARDS 1.6, 2.4, §63).
 *
 * Client-safe: zod and types only, no database and no request
 * (CODING_STANDARDS 6.6).
 */

/** §40's two numbers, in the order the page shows them (youngest bound first). */
export const THRESHOLD_FIELDS = ["minorMaxAge", "seniorMinAge"] as const;

export type ThresholdField = (typeof THRESHOLD_FIELDS)[number];

const FIELD_SET: ReadonlySet<string> = new Set(THRESHOLD_FIELDS);

/**
 * Narrows a key the server blamed to one of this form's inputs.
 *
 * The route's `fieldErrors` arrive over HTTP, so they are untrusted input like
 * any other body: a key from a newer deployment must not become an input this
 * build has no home for (CODING_STANDARDS 2.1).
 */
export function isThresholdField(value: string): value is ThresholdField {
  return FIELD_SET.has(value);
}

/**
 * The editor's state: a string per input, because that is what an input holds.
 *
 * The stored value is a number and the input is not — an emptied input is
 * `""`, which no threshold can be. That translation is the whole reason this
 * type is not the payload's.
 */
export type ThresholdFormValues = Readonly<Record<ThresholdField, string>>;

export type ThresholdFormErrors = Partial<Record<ThresholdField, string>>;

/** The resolved pair as the inputs show it, whichever layer decided each. */
export function thresholdFormValues(
  thresholds: ClassificationThresholdsPayload,
): ThresholdFormValues {
  return {
    minorMaxAge: String(thresholds.minorMaxAge.value),
    seniorMinAge: String(thresholds.seniorMinAge.value),
  };
}

export type ThresholdSubmission =
  | { readonly ok: true; readonly input: UpdateClassificationThresholdsInput }
  | { readonly ok: false; readonly errors: ThresholdFormErrors };

/**
 * A typed number, or `NaN` for an input that does not hold one.
 *
 * `NaN` and not a refusal here, because the refusal is the contract's: `NaN`
 * fails `z.number()` and is reported against the field it came from, so an
 * administrator who typed a word reads the same message whichever end refused
 * it. An empty input parses to `NaN` too rather than to `0`, which `Number("")`
 * would give — and `0` is a threshold the contract would happily accept, so
 * that coercion would turn "I cleared this" into "every resident is an adult".
 */
function numeric(value: string): number {
  return value.trim() === "" ? Number.NaN : Number(value);
}

/**
 * A zod failure as one message per input.
 *
 * The overlap refinement carries `path: ["minorMaxAge"]`, so it lands on an
 * input like every other issue this schema raises. An issue with no path would
 * have no input to be shown against and is dropped rather than promoted to a
 * banner nobody can act on.
 */
function fieldMessages(error: ZodError): ThresholdFormErrors {
  return Object.fromEntries(
    error.issues
      .filter((issue) => typeof issue.path[0] === "string")
      .map((issue) => [issue.path[0], issue.message]),
  );
}

/**
 * What the form sends, or which inputs are stopping it.
 *
 * Both fields, always: the contract takes the pair and never one of them,
 * because the coherence rule is a property of two numbers (ADR-0021).
 *
 * The browser's parse is a courtesy and not the check: the route parses this
 * same schema again on arrival (CODING_STANDARDS 1.6, §63).
 */
export function thresholdSubmission(values: ThresholdFormValues): ThresholdSubmission {
  const parsed = updateClassificationThresholdsInput.safeParse({
    minorMaxAge: numeric(values.minorMaxAge),
    seniorMinAge: numeric(values.seniorMinAge),
  });

  return parsed.success
    ? { ok: true, input: parsed.data }
    : { ok: false, errors: fieldMessages(parsed.error) };
}
