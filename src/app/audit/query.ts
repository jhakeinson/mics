import {
  AUDIT_FILTER_FIELDS,
  withoutAuditFilters,
  type AuditTrailQuery,
} from "@/modules/audit/list-contract";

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
 * **#107's filters are written here too**, in the same shape as the window:
 * set when they narrow, omitted when they do not, so the unfiltered trail's
 * address stays the bare screen. They are walked from the contract's own list
 * rather than enumerated — see the loop below for why that matters.
 */
export function auditTrailParams(query: AuditTrailQuery): string {
  return `?${auditTrailSearchParams(query).toString()}`;
}

/**
 * The same address as the parameters themselves, for a caller that has one
 * more to add (#133).
 *
 * §54's export control links to a different path carrying this same query plus
 * ADR-0004's scope key, and it needs somewhere to put the key. Taking the
 * string above and cutting the `?` back off it would make the leading
 * character of `auditTrailParams`'s answer part of this file's contract — a
 * dependency nothing states and a refactor would not notice breaking. So the
 * object is what is built and the string is derived from it, rather than the
 * reverse; `src/app/residents/query.ts` made the same split for the registry's
 * export.
 *
 * A fresh `URLSearchParams` each call: the caller mutates it.
 */
export function auditTrailSearchParams(query: AuditTrailQuery): URLSearchParams {
  const params = new URLSearchParams();

  /*
    Always spelled, even at the default. The page size is what "Newer" and
    "Older" step by, so an address that left it out would move by whatever the
    contract's default happened to be on the day it was opened rather than by
    the window the reader was served (§82's ceiling makes the two differ). The
    cost is that `/audit` and `/audit?limit=20` are two addresses for one page
    — they render identically, and `src/app/duplicates/query.ts` makes the same
    trade.
  */
  params.set("limit", String(query.limit));

  /*
    §46's filters, every one of them, written by walking the contract's own
    list rather than by six lines that each have to be remembered (#107).

    Walked rather than enumerated because the enumeration is what goes wrong: a
    filter added to the contract and forgotten here would parse, narrow the
    trail once, and then silently stop travelling the moment the reader turned
    a page — a page two quietly holding entries page one did not, on the one
    screen in the application whose whole value is that it can be trusted about
    what happened. `AUDIT_FILTER_FIELDS` is
    `satisfies readonly (keyof AuditTrailQuery)[]`, so the two cannot drift.

    Absent when unset, so an unfiltered trail has one address rather than one
    carrying six empty parameters.
  */
  for (const field of AUDIT_FILTER_FIELDS) {
    const value = query[field];

    if (value !== undefined) params.set(field, value);
  }

  // The offset is omitted at zero, so the first page of the trail is the
  // shortest address that names it.
  if (query.offset > 0) params.set("offset", String(query.offset));

  return params;
}

/**
 * The address one of the viewer's controls asks for: the parsed query with
 * some of it replaced (#107).
 *
 * An override of `undefined` **clears** the field rather than leaving it
 * alone, which is how a select's "any" option drops a filter — spreading an
 * explicit `undefined` over the parsed query removes it. `Partial` is what
 * allows a key to be omitted instead, and an omitted key is what "leave it
 * alone" is spelled as.
 *
 * **Changing a filter resets the window**, and it is this line rather than six
 * controls each remembering to: page three of one narrowing is not page three
 * of another, and keeping the offset is how a re-filtered trail comes back
 * looking like it skipped the beginning — or, worse on this screen, like there
 * is nothing there. The other half of the rule is `auditTrailParams` above,
 * which writes every filter it was given: the pager says `offset` explicitly,
 * and then it is honoured and the filters travel unchanged.
 *
 * `src/app/residents/query.ts` has the same pair for the registry and the two
 * are deliberately not shared: that address carries §51's term and a sort this
 * one has no equivalent of (§46's trail has one order), so a common helper
 * would be a shape with a flag for each screen.
 */
export function auditTrailAddress(
  query: AuditTrailQuery,
  overrides: Partial<AuditTrailQuery>,
): string {
  return auditTrailParams({
    ...query,
    ...overrides,
    offset: overrides.offset ?? 0,
  });
}

/**
 * Where *Clear filters* goes: this trail, unnarrowed, from the beginning
 * (ticket 107).
 *
 * Written once because it is offered twice — beside the controls, and in the
 * sentence an empty result renders — and two spellings of one address is how a
 * screen ends up with two controls that mean subtly different things.
 *
 * `href` is a parameter for `AuditTrailPagination`'s reason: ticket 108's
 * platform trail is a different address, and a *Clear filters* link hard-coded
 * to `/audit` would send its reader to a municipality's trail instead of back
 * to their own.
 */
export function clearedFiltersAddress(href: string, query: AuditTrailQuery): string {
  // `auditTrailParams` and not `auditTrailAddress`: `withoutAuditFilters` has
  // already put the window back to the first page, so an overrides-free call
  // to the other would only say so a second time.
  return `${href}${auditTrailParams(withoutAuditFilters(query))}`;
}
