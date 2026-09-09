import { z } from "zod";

import { UNKNOWN_CORRELATION_ID } from "@/lib/logging/correlation";

import { ERROR_MESSAGES, GENERIC_ERROR_CODE, ERROR_CODES, type ErrorCode } from "./codes";

/**
 * The body every failing endpoint returns, and the only shape a caller has to
 * know: a machine code, a message safe to show a person, and the id that
 * links the two to the server log (PRD §85, §86).
 */
export type ApiErrorBody = {
  error: {
    code: ErrorCode;
    message: string;
    correlationId: string;
    /**
     * Which inputs need correcting, and what to say about each (PRD §85,
     * ADR-0014).
     *
     * Absent from most failures, and that is the normal case: a form parses the
     * same zod contract the route parses, so it already knows what it could have
     * known before sending. This carries the refusals it could not — a
     * uniqueness constraint only the database can answer (§60) — so the message
     * lands on the field instead of in a toast the user cannot act on.
     *
     * The keys are field names in the request body's own vocabulary, which is
     * the form's; a caller shows the value against the matching input and falls
     * back to `message` for anything it does not recognise.
     */
    fieldErrors?: Record<string, string>;
  };
};

/** The mirror-image success body, so one parser can tell them apart. */
export type ApiSuccessBody<T> = {
  data: T;
};

export type ApiErrorPayload = ApiErrorBody["error"];

/**
 * Parsed rather than cast, because the body is arriving over HTTP: a proxy
 * error page, a truncated response or a handler from a newer deployment can
 * all put something else on the wire. An unrecognised code is degraded to the
 * generic one so a caller's switch over the closed union stays exhaustive.
 */
const errorBodySchema = z.object({
  error: z.object({
    code: z.enum(ERROR_CODES),
    message: z.string().min(1),
    correlationId: z.string().min(1),
    // Optional, because every handler that blames no input answers without it.
    fieldErrors: z.record(z.string(), z.string()).optional(),
  }),
});

export function parseApiErrorBody(
  value: unknown,
  fallbackCorrelationId: string = UNKNOWN_CORRELATION_ID,
): ApiErrorPayload {
  const parsed = errorBodySchema.safeParse(value);

  if (parsed.success) {
    return parsed.data.error;
  }

  return {
    code: GENERIC_ERROR_CODE,
    message: ERROR_MESSAGES[GENERIC_ERROR_CODE],
    correlationId: fallbackCorrelationId,
  };
}
