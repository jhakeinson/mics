import type { DuplicateQueueQuery } from "@/modules/duplicates/review-contract";

/**
 * The queue's state, as a query string (PRD §50.1, §82,
 * CODING_STANDARDS 6.5; #95).
 *
 * The window lives in the URL and nowhere else, which is what "manual mode"
 * means: the candidates on screen are the server's answer to the address, so a
 * page of the backlog can be linked and reloaded, and a decision followed by a
 * refresh comes back to the same place in the queue rather than to the top of
 * everything.
 *
 * Pure, and importing only the contract, so the server-rendered links here and
 * the `"use client"` controls build the same address (CODING_STANDARDS 6.6,
 * 8.1).
 *
 * **Much smaller than `src/app/residents/query.ts`**, and deliberately not
 * built on it: §44's queue has one order and no filters, so there is nothing
 * here to reset when something changes and no `…Address(query, overrides)`
 * second function. A shared generic between two addresses that agree only on
 * the window would buy one deduplication and pay for it in a flag per screen.
 */
export function duplicateQueueParams(query: DuplicateQueueQuery): string {
  const params = new URLSearchParams();

  params.set("limit", String(query.limit));

  // Omitted at zero: the first page's address is the bare screen, so a link in
  // a navigation and the link a "first page" control produces are the same URL.
  if (query.offset > 0) params.set("offset", String(query.offset));

  return `?${params.toString()}`;
}
