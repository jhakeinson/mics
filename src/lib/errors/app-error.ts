import { type ErrorCode } from "./codes";

export type AppErrorOptions = {
  /**
   * Technical detail for the server log — the query that failed, the id that
   * did not resolve. Never reaches the caller (CODING_STANDARDS 7.1).
   */
  detail?: string;
  /** Extra structured fields for the log line (PRD §86). */
  logFields?: Record<string, unknown>;
  cause?: unknown;
};

/**
 * A failure a handler intends: the code says which contract failure it is, and
 * the mapper reports it as that code rather than as the generic one.
 *
 * There is deliberately no per-throw user message. `ERROR_MESSAGES` owns the
 * plain-language text for every code; a message chosen at the throw site would
 * make the wording a property of the call rather than of the contract, and a
 * caller's own copy could then contradict ours.
 *
 * Anything else that reaches the mapper — a driver error, a `TypeError` — is
 * by definition unexpected and becomes `INTERNAL_ERROR`.
 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly logFields: Record<string, unknown> | undefined;

  constructor(code: ErrorCode, options: AppErrorOptions = {}) {
    super(options.detail ?? code, { cause: options.cause });
    this.name = "AppError";
    this.code = code;
    this.logFields = options.logFields;
  }
}
