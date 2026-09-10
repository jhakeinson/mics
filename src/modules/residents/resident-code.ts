/**
 * The human-readable resident code (ADR-0003, PRD §43) — how it is spelled,
 * and nothing about how it is allocated.
 *
 * Pure and dependency-free, so the browser can recognise one in a search box
 * without importing the repository (CODING_STANDARDS 6.6, 8.1). Where the
 * number comes from is `./repository.ts`'s counter, which is transactional and
 * cannot be a client's business.
 */

/**
 * `RES-000123`, which is §43's own worked example and therefore the format the
 * duplicate-review dialog, the printed slip and the person reading it over the
 * phone all already expect.
 */
const PREFIX = "RES-";

/**
 * Six digits, zero-padded. Enough for the largest Philippine city's population
 * several times over, and fixed-width so codes sort and read alike.
 *
 * A municipality that somehow exceeds it keeps counting — the code grows a
 * digit rather than wrapping or failing, because a registry that refused a
 * registration over the width of its own display identity would be refusing it
 * for no reason a resident could understand.
 */
const DIGITS = 6;

/** The code for a counter value, which is what the allocator stores on the row. */
export function formatResidentCode(value: number): string {
  return `${PREFIX}${String(value).padStart(DIGITS, "0")}`;
}
