import { z } from "zod";

/**
 * Which slice of the trail to answer with (PRD §46, §82; #106).
 *
 * Pure — zod and nothing else — for the reason `./contract.ts` gives: §46's
 * viewer renders its pagination links from the window it was served, and
 * reaching this through `@/modules/audit` would pull the repository and the
 * `pg` driver into the browser bundle (CODING_STANDARDS 6.6,
 * `tests/unit/client-server-boundary.test.ts`).
 *
 * Separate from `./contract.ts` because the two describe different things.
 * That one is the *vocabulary* an entry is rendered in and has no request
 * behind it; this is what one reader asked the trail for. §44's queue draws the
 * same line between `./contract.ts` and `./review-contract.ts`, for the same
 * reason.
 *
 * **A window and no order.** §46's trail has exactly one order — newest
 * first, which is the order `audit_logs_municipality_id_created_at_idx` exists
 * for (§83) — so an order in the address would be a parameter offering a
 * reader the oldest events of a trail that only grows.
 *
 * **The filter seam is here** (#107). Filters are further *fields* on this
 * object and further *conditions* in the repository's `where`, never a
 * replacement for the predicate that is already there: the tenant and the
 * actor's barangay are applied before anything a caller sends and cannot be
 * removed by it (§61, CODING_STANDARDS 1.2). `auditTrailParams` in
 * `src/app/audit/query.ts` is what puts a field back into the address.
 *
 * There is no `municipalityId` and no `barangayId` here, and both absences are
 * load-bearing. The tenant is the hostname's (§14, CODING_STANDARDS 1.1) and
 * the difference between a municipal reader's trail and a barangay
 * administrator's falls out of the *scope* the repository applies, never out
 * of something a client sends (§22.1, §61). zod strips what the schema does
 * not name, so either appended to the query string takes no part in the answer.
 */

/** One page, at the size the trail's rows are laid out for. */
export const DEFAULT_PAGE_SIZE = 20;

/**
 * §82's ceiling on one page.
 *
 * Enforced here **and again in the repository**, as every other paged read in
 * this codebase enforces its own: the ceiling is a property of the query
 * rather than of the request, so a caller reaching `listAuditLogs` by another
 * road — a report job, a later module — is bounded too.
 */
export const MAX_PAGE_SIZE = 100;

const auditTrailFields = z.object({
  /**
   * A page size above the ceiling falls back to the default rather than being
   * clamped to it, which is the answer every other unusable value gets here —
   * and the payload echoes back the window the query actually used, so the
   * caller can see what they were served.
   */
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).catch(DEFAULT_PAGE_SIZE),
  offset: z.coerce.number().int().min(0).catch(0),
});

/**
 * The same fields, and **total**: there is no input at all that makes this
 * throw.
 *
 * Individually forgiving and total, exactly as §50's registry and §44's queue
 * are: each field carries its own `.catch` and the object carries one, so a
 * hand-edited or stale address yields the first page rather than an error
 * boundary (CODING_STANDARDS 2.1). An investigation nobody can be locked out
 * of by a colleague's paste is the point — the address is the state, and a
 * shared link that no longer parses should still open the trail.
 *
 * The fallback re-parses the empty object rather than restating the defaults,
 * so there is one declaration of what the first page is.
 */
export const auditTrailQuery = auditTrailFields.catch(() => auditTrailFields.parse({}));

export type AuditTrailQuery = z.infer<typeof auditTrailQuery>;
