import type { ApiErrorPayload } from "@/lib/errors/contract";

import { reportApiFailure } from "./report-api-failure";

/**
 * A refused write, put where the person who caused it can fix it: on the input
 * it blamed, or in §85's toast when it blamed no input at all (PRD §85,
 * ADR-0015).
 *
 * Here rather than beside one feature's forms because the third form to need it
 * would have been the third copy, and the copies are how one of them comes to
 * report a duplicate name — or an address that is already invited — as a toast
 * the administrator cannot act on. Every form's refusal shape is the same; only
 * the set of field names it owns differs, and that arrives as the predicate.
 *
 * Not a `"use client"` module itself: it is imported *by* client components,
 * and both of the calls below are function calls rather than component
 * boundaries.
 */

/**
 * The server's field-level answer as messages on one form's inputs, or `null`
 * when nothing it blamed belongs to this form.
 *
 * Keys the form does not recognise are dropped rather than shown: they arrived
 * over HTTP, and a field name from a newer deployment has no input here to
 * attach to (CODING_STANDARDS 2.1).
 */
export function serverFieldMessages<Field extends string>(
  error: ApiErrorPayload,
  isField: (value: string) => value is Field,
): Partial<Record<Field, string>> | null {
  const blamed = Object.entries(error.fieldErrors ?? {}).filter(([field]) => isField(field));

  return blamed.length === 0
    ? null
    : (Object.fromEntries(blamed) as Partial<Record<Field, string>>);
}

/**
 * One report and not both: a message already sitting on the input it is about
 * does not also need a toast, and a failure that blamed no input this form owns
 * has nowhere else to be shown, so it goes to §85's toast carrying the
 * correlation id.
 */
export function reportWriteFailure<Field extends string>(
  error: ApiErrorPayload,
  isField: (value: string) => value is Field,
  setErrors: (errors: Partial<Record<Field, string>>) => void,
): void {
  const blamed = serverFieldMessages(error, isField);

  if (blamed === null) {
    reportApiFailure(error);

    return;
  }

  setErrors(blamed);
}
