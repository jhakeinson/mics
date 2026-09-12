import type { AuditTrailQuery } from "@/modules/audit/list-contract";

/**
 * The viewer's state, as a query string (PRD §50.1, §82,
 * CODING_STANDARDS 6.5; #106).
 *
 * The window lives in the URL and nowhere else, which is what "manual mode"
 * means: the entries on screen are the server's answer to the address, so a
 * page of the trail can be linked and reloaded and comes back the same. There
 * is no accumulated client list and no row set in client state — an
 * investigation somebody wants a colleague to look at is a link, not a
 * description of which buttons to press.
 *
 * Pure, and importing only the contract, so the server-rendered links here and
 * the controls #107 adds build the same address (CODING_STANDARDS 6.6, 8.1).
 *
 * **#107's seam.** A filter it adds to `AuditTrailQuery` is written here in
 * the same shape as the window: set when it narrows, omitted when it does not,
 * so the unfiltered trail's address stays the bare screen.
 */
export function auditTrailParams(query: AuditTrailQuery): string {
  const params = new URLSearchParams();

  params.set("limit", String(query.limit));

  // Omitted at zero: the first page's address is the bare screen, so a link in
  // a navigation and the link a "first page" control produces are the same URL.
  if (query.offset > 0) params.set("offset", String(query.offset));

  return `?${params.toString()}`;
}
