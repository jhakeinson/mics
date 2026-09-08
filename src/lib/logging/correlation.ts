/**
 * The correlation id that ties every log line of one request together
 * (PRD §86, CODING_STANDARDS 7.3), and that §46's audit rows reference.
 *
 * This module is edge-safe on purpose: the middleware imports it, so it may
 * not reach for `next/headers` or `serverEnv()`. The request-time accessor
 * lives in `./server.ts`.
 */

/**
 * Header the middleware republishes the id on. The middleware always deletes
 * an inbound copy before setting it, so a client cannot choose the id that
 * ends up in our logs and audit trail (CODING_STANDARDS 2.2, PRD §80).
 */
export const CORRELATION_HEADER = "x-mics-correlation-id";

/**
 * Stands in for the id when there is no request behind the call — a static
 * asset the matcher skips, a background job, a unit test. Returned rather than
 * thrown because absence is expected input, not a fault (CODING_STANDARDS 2.1).
 */
export const UNKNOWN_CORRELATION_ID = "unknown";

/**
 * A v4 UUID rather than the v7 of ADR 0003: a correlation id is not a primary
 * key, so it gains nothing from being time-ordered and index-friendly.
 */
export function newCorrelationId(): string {
  return crypto.randomUUID();
}

/**
 * Mints an id and republishes it on `headers`, discarding any inbound copy
 * first. Mutates the passed headers and returns the id it set.
 */
export function applyCorrelationId(headers: Headers): string {
  headers.delete(CORRELATION_HEADER);

  const id = newCorrelationId();
  headers.set(CORRELATION_HEADER, id);

  return id;
}

/** Reads the id the middleware set, or the sentinel when it is not there. */
export function readCorrelationId(headers: Headers): string {
  return headers.get(CORRELATION_HEADER)?.trim() || UNKNOWN_CORRELATION_ID;
}
