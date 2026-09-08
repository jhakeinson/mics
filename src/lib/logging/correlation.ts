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

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Reads the id the middleware set, or the sentinel when it is absent or not
 * the shape we mint.
 *
 * The shape check is defence in depth. The matcher in `src/middleware.ts`
 * skips static-looking paths, so a route handler under one of those would
 * otherwise read the client's raw header and stamp it on every line. The
 * invariant that a client cannot choose the id should not rest on a regex in
 * the matcher (CODING_STANDARDS 2.2).
 */
export function readCorrelationId(headers: Headers): string {
  const inbound = headers.get(CORRELATION_HEADER)?.trim().toLowerCase();

  return inbound && UUID_PATTERN.test(inbound) ? inbound : UNKNOWN_CORRELATION_ID;
}
