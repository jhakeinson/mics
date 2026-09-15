import type { PotentialDuplicatesQuery } from "@/modules/reports/potential-duplicates";

/**
 * §53's potential-duplicates report, as a query string (PRD §50.1, §53, §82;
 * CODING_STANDARDS 6.5; ticket 130).
 *
 * **A sibling of `../query.ts` rather than a use of it**, because this report's
 * address is not a report ordering at all: the rows come back in §44's own
 * highest-score-first order, and what travels instead is the set of stages and
 * the queue's page window. Passing this query through `reportParams` would
 * write a `sort` the endpoint does not parse and drop the two things it does.
 *
 * **Nor `duplicateQueueParams` from `@/app/duplicates/query`**, which is the
 * near miss worth naming: it builds the same `limit`/`offset` and would
 * silently drop `status`, leaving the second page of a report showing a
 * different set of stages from the first. §44's queue has one stage by
 * definition and no parameter for it, so its builder has no reason to carry
 * one — this is a different address that happens to share two fields.
 *
 * Pure, importing only the contract's type, so the links the server renders
 * and any control a later ticket adds build the same address.
 */
export function potentialDuplicatesParams(
  query: PotentialDuplicatesQuery,
): string {
  const params = new URLSearchParams();

  // Repeated rather than joined: the contract parses `getAll`, so a set is
  // several occurrences of one name and never one comma-separated value.
  for (const status of query.status) {
    params.append("status", status);
  }

  params.set("limit", String(query.limit));

  // Omitted at zero, for `duplicateQueueParams`' reason: the first page's
  // address is the bare report, so a link in a navigation and the link a
  // "first page" control would produce are the same URL.
  if (query.offset > 0) {
    params.set("offset", String(query.offset));
  }

  return `?${params.toString()}`;
}
