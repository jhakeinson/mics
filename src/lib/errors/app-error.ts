import { type ErrorCode } from "./codes";

export type AppErrorOptions = {
  /**
   * Internal diagnostic context, never a user message. The logger deliberately
   * emits only a safe category/code summary, not this potentially sensitive
   * text or a driver's SQL parameters (#13, §73, CODING_STANDARDS 7.1).
   */
  detail?: string;
  /** Extra structured fields for the log line (PRD §86). */
  logFields?: Record<string, unknown>;
  /**
   * The correction to make, against the input that needs it — one message per
   * form field (PRD §85).
   *
   * The one thing in a failure written at the throw site rather than owned by
   * `ERROR_MESSAGES`, and the exception is narrow on purpose. A code's message
   * says which *kind* of failure this is, which is all a code can know; a field
   * answer has to name the correction, and only the check that failed knows what
   * it was. §60's duplicate barangay name is the case that needs it: the browser
   * parses the same zod contract the route does, so the only refusals it cannot
   * produce for itself are the ones that took a database to discover, and
   * reporting those as a bare 409 leaves a form with a message it cannot attach
   * to anything (ADR-0015).
   *
   * Still safe to show a person, and still nothing about another tenant: a key
   * is a field name the caller sent, and the message is copy written here
   * (CODING_STANDARDS 7.1, 7.2). Technical detail belongs in `detail`.
   */
  fieldErrors?: Record<string, string>;
  cause?: unknown;
};

/**
 * A failure a handler intends: the code says which contract failure it is, and
 * the mapper reports it as that code rather than as the generic one.
 *
 * There is deliberately no per-throw user message. `ERROR_MESSAGES` owns the
 * plain-language text for every code; a message chosen at the throw site would
 * make the wording a property of the call rather than of the contract, and a
 * caller's own copy could then contradict ours. `fieldErrors` is the one
 * exception, and its reasoning is on the option.
 *
 * Anything else that reaches the mapper — a driver error, a `TypeError` — is
 * by definition unexpected and becomes `INTERNAL_ERROR`.
 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly logFields: Record<string, unknown> | undefined;
  readonly fieldErrors: Record<string, string> | undefined;

  constructor(code: ErrorCode, options: AppErrorOptions = {}) {
    super(options.detail ?? code, { cause: options.cause });
    this.name = "AppError";
    this.code = code;
    this.logFields = options.logFields;
    this.fieldErrors = options.fieldErrors;
  }
}
