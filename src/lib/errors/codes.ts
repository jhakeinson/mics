/**
 * The closed set of failure codes the API reports (PRD §85). A caller
 * switches on the code; the message beside it is what a person reads.
 *
 * Owned in one place so a handler cannot invent a code the browser has no
 * branch for, and so the mapper can recognise a value that is not one of
 * these and degrade it to the generic failure.
 */
export const ERROR_CODES = [
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "TENANT_NOT_RESOLVED",
  "NOT_FOUND",
  "VALIDATION_FAILED",
  "CONFLICT",
  "FEATURE_DISABLED",
  "INTERNAL_ERROR",
  "NETWORK_ERROR",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/**
 * The code every unrecognised failure becomes. Nothing about the underlying
 * fault reaches the caller (CODING_STANDARDS 7.1).
 */
export const GENERIC_ERROR_CODE = "INTERNAL_ERROR" satisfies ErrorCode;

/**
 * `NETWORK_ERROR` is the one code no handler emits: it is what `apiFetch`
 * reports when the response never arrived, so a caller has a single union to
 * branch on whether the request failed in transit or in the handler.
 */
export type ServerErrorCode = Exclude<ErrorCode, "NETWORK_ERROR">;

export const ERROR_STATUS: Record<ServerErrorCode, number> = {
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  // A hostname that belongs to no tenant is a bad request, not a 404: the
  // route exists, the caller reached us on a name we do not serve (PRD §13).
  //
  // Session resolution deliberately does not report it (#26): at the route
  // handler an unknown hostname has to be indistinguishable from a
  // municipality the caller does not belong to, so both are `NOT_FOUND`
  // (CODING_STANDARDS 7.2, PRD §15). This code is for a surface where no
  // session is involved and there is nothing to disclose — a configuration
  // check, a domain-verification probe (§12).
  TENANT_NOT_RESOLVED: 400,
  NOT_FOUND: 404,
  VALIDATION_FAILED: 422,
  CONFLICT: 409,
  // A capability a tenant does not have is indistinguishable from one that
  // does not exist, so the flag's state is not disclosed (PRD §33).
  FEATURE_DISABLED: 404,
  INTERNAL_ERROR: 500,
};

/**
 * Plain-language default for each code (PRD §85): what happened, what to try,
 * who to contact. No stack trace, no database string, no record identifiers.
 *
 * `NOT_FOUND` says "you don't have access to it" rather than "it does not
 * exist", because a record in another tenant must not be confirmed by the
 * wording of a refusal (CODING_STANDARDS 7.2).
 */
/**
 * Shared by `NOT_FOUND` and `FEATURE_DISABLED` deliberately: the two must read
 * identically, or the wording tells a caller which of the two it hit.
 */
const NOTHING_TO_SEE = "We couldn't find that, or you don't have access to it.";

export const ERROR_MESSAGES: Record<ErrorCode, string> = {
  UNAUTHENTICATED: "Please sign in and try again.",
  FORBIDDEN: "You don't have permission to do that.",
  TENANT_NOT_RESOLVED:
    "This address isn't set up for a municipality. Please check the link you used.",
  NOT_FOUND: NOTHING_TO_SEE,
  VALIDATION_FAILED: "Some of the details you entered need correcting.",
  CONFLICT: "That change conflicts with the current data. Please reload and try again.",
  FEATURE_DISABLED: NOTHING_TO_SEE,
  INTERNAL_ERROR:
    "Something went wrong on our end. Please try again. If the problem continues, contact your system administrator.",
  NETWORK_ERROR:
    "We couldn't reach the server. Please check your connection and try again.",
};

const CODE_SET: ReadonlySet<string> = new Set(ERROR_CODES);

/**
 * Narrows an arbitrary value to a code. Returns a boolean rather than
 * throwing, because the values it is asked about — a code parsed out of a
 * response body, a code held in an `AppError` built by code TypeScript did not
 * check — are untrusted input (CODING_STANDARDS 2.1).
 */
export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && CODE_SET.has(value);
}
