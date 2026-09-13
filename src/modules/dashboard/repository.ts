import { count } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import { residents } from "@/db/schema";
import { actorScoped } from "@/db/tenant-scope";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { residentsInCirculation } from "@/modules/residents";

/**
 * §66's figures, as SQL (PRD §22.1, §47, §61, §66, §79, §82; #116).
 *
 * **An aggregate is a query, never a page of rows reduced afterwards**
 * (CODING_STANDARDS 4.7). A widget that fetched a municipality's residents to
 * count them would work on the seed and fall over on a municipality of two
 * hundred thousand — and would have pulled every one of those rows through the
 * process to answer with a single integer.
 *
 * **The scope is the caller's, and it is an input rather than something a
 * widget knows.** Every function here takes a `ScopedRequestContext` and
 * narrows through `actorScoped`, so a barangay reader's figure covers their
 * barangay and a municipal reader's covers the municipality, decided by the
 * predicate and not by anything the request said (§22.1, §61,
 * CODING_STANDARDS 1.2). There is no `municipalityId` and no `barangayId`
 * parameter for a caller to widen, which is also what keeps aggregation from
 * becoming a side channel: a figure is *computed* under the caller's scope
 * rather than computed widely and filtered afterwards, so no total ever exists
 * in this process that its reader was not entitled to.
 *
 * It matters more here than on a list. A list discloses rows, and a reader
 * notices when one is missing; a count discloses a single number, and a count
 * taken too wide looks exactly like a count taken correctly. The type is what
 * makes that impossible to write by accident.
 *
 * **The lifecycle exclusion is the registry's own, imported rather than
 * restated** (`residentsInCirculation`). That is what makes a figure and the
 * list it links to unable to disagree: both are `actorScoped` over the same
 * fragment, so §44's merged records and §47's archived ones are out of both or
 * out of neither. It is also the predicate
 * `residents_municipality_id_barangay_id_in_circulation_idx` is partial on, so
 * the count is answered from that index rather than from a scan of the table
 * (#80, #81).
 */

/**
 * How many residents this caller's scope holds, in circulation (§47, §66).
 *
 * The figure §66 opens with, and the one §50's list answers with as its total
 * when no filter is set — the same predicate, reached from two places.
 *
 * `count()` returns a `bigint` over the wire, which the driver hands back as a
 * string; `Number` is safe at these magnitudes and is what `listResidents`
 * does with its own total.
 */
export async function countResidentsInCirculation(
  context: ScopedRequestContext,
  db: SchemaDatabase,
): Promise<number> {
  const [counted] = await db
    .select({ total: count() })
    .from(residents)
    // The tenant and the actor's barangay first, the lifecycle second: a
    // condition can only narrow inside `actorScoped`'s predicate, never widen
    // past it (§61, CODING_STANDARDS 1.2).
    .where(actorScoped(context, residents, residentsInCirculation()));

  return Number(counted?.total ?? 0);
}
