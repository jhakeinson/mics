import { count, type SQL } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import { residents } from "@/db/schema";
import { actorScoped } from "@/db/tenant-scope";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { residentsArchived, residentsInCirculation } from "@/modules/residents";

/**
 * §48's figures, as SQL (PRD §22.1, §47, §48, §61, §79, §82; #116, #121).
 *
 * **An aggregate is a query, never a page of rows reduced afterwards**
 * (CODING_STANDARDS 4.7). A widget that fetched a municipality's residents to
 * count them would work on the seed and fall over on a municipality of two
 * hundred thousand — and would have pulled every one of those rows through the
 * process to answer with a single integer.
 *
 * **The scope is the caller's, and it reaches the aggregate as the context
 * rather than as something a widget knows.** Every function here takes a
 * `ScopedRequestContext` and narrows through `actorScoped`, so a barangay
 * reader's figure covers their barangay and a municipal reader's covers the
 * municipality — decided by the predicate and not by anything the request said
 * (§22.1, §61, CODING_STANDARDS 1.2). That is what lets §49's barangay
 * dashboard reuse §48's widgets unchanged: the scope differs and the code does
 * not.
 *
 * There is no `municipalityId` and no `barangayId` parameter, and there must
 * not be one: a figure is *computed* under the caller's scope rather than
 * computed widely and filtered afterwards, so no total ever exists in this
 * process that its reader was not entitled to.
 *
 * It matters more here than on a list. A list discloses rows, and a reader
 * notices when one is missing; a count discloses a single number, and a count
 * taken too wide looks exactly like a count taken correctly. The type is what
 * makes that impossible to write by accident.
 *
 * **Every lifecycle predicate here is the registry's own, imported rather than
 * restated** — `residentsInCirculation` for the population, `residentsArchived`
 * for §47's withdrawn records. That is what makes a figure and the list it
 * links to unable to disagree: both are `actorScoped` over the same fragment,
 * so a record is out of both or out of neither.
 *
 * `residentsInCirculation` is two conditions and it is worth being exact about
 * which does what. `residentInCirculation` is what drops §44's merged records
 * — `MERGED` is the one state `RESIDENT_STATUS_IN_CIRCULATION` classifies as
 * out. §47's
 * *archived* records leave through the other condition, `deleted_at is null`,
 * because §47's archive **is** the soft delete: `markResidentArchived` writes
 * the status and the timestamp in one transaction, and `residentLifecycle`'s
 * `ACTIVE` arm pairs them for the same reason (CODING_STANDARDS 4.5). So the
 * card's "excluding merged and archived records" holds on that pairing rather
 * than on the status alone — which is exactly why this composes the registry's
 * fragment instead of writing a status test of its own.
 *
 * It is also the predicate
 * `residents_municipality_id_barangay_id_in_circulation_idx` is partial on, so
 * the count is answered from that index rather than from a scan of the table
 * (#80, #81). `residentsArchived` is one condition and needs no such care — the
 * status alone, because §47's archived record *is* the soft-deleted one, so a
 * `deleted_at is null` beside it would be a predicate that can never match.
 */

/**
 * How many residents this caller's scope holds, in circulation (§47, §48).
 *
 * The figure §48 opens with, and the one §50's list answers with as its total
 * when no filter is set — the same predicate, reached from two places.
 */
export async function countResidentsInCirculation(
  context: ScopedRequestContext,
  db: SchemaDatabase,
): Promise<number> {
  return countScopedResidents(context, db, residentsInCirculation());
}

/**
 * How many records this caller's scope has archived (§47, §48; #121).
 *
 * §48's "Archived records", and the same arrangement as the figure above with
 * one predicate swapped: `actorScoped` decides *whose*, and the registry's own
 * `residentsArchived` decides *which*. So a barangay clerk's card is their
 * barangay's backlog of withdrawn records and a municipal reader's is the
 * municipality's, with nothing in the request choosing between them.
 *
 * **Not the complement of the figure above.** §44's merged records are out of
 * circulation and are not archived, so the two numbers do not add up to the
 * table's row count — deliberately. A record somebody filed away and a record a
 * duplicate review absorbed are different events with different remedies (§47's
 * restore, §44's merge), and a figure that conflated them would send a reader
 * to the wrong screen.
 *
 * **The predicate deliberately does not exclude the soft-deleted**, because
 * §47's archive *is* the soft delete; `residentsArchived` argues it, and this
 * composes that rather than restating it. That is what makes this figure and
 * the list `archivedResidentsHref` opens count the same rows — §52's `ARCHIVED`
 * filter is the same fragment (`residentLifecycle`).
 *
 * Ungated beyond the dashboard's own capability, and that is #121's decision
 * rather than an omission: every tenant archives, §47's soft delete shipped for
 * all of them, and a flag that is on everywhere is a switch nobody will ever
 * throw.
 */
export async function countArchivedResidents(
  context: ScopedRequestContext,
  db: SchemaDatabase,
): Promise<number> {
  return countScopedResidents(context, db, residentsArchived());
}

/**
 * The shape every counting figure here is: the caller's scope, narrowed by one
 * lifecycle predicate, counted by the database.
 *
 * **Private, and that is the whole of why it may take a predicate at all.** The
 * exported figures take no parameter a caller could widen (see above); this
 * takes the fragment because its callers are the two functions in this file and
 * the predicate each passes is the registry's own, chosen here rather than
 * anywhere a request can reach.
 *
 * The order of `actorScoped`'s arguments is the guarantee and is written down
 * once here rather than at each figure: the tenant and the actor's barangay
 * first, the lifecycle second, so a condition can only narrow inside that
 * predicate and never widen past it (§61, CODING_STANDARDS 1.2).
 *
 * `count()` returns a `bigint` over the wire, which the driver hands back as a
 * string; `Number` is safe at these magnitudes and is what `listResidents` does
 * with its own total.
 */
async function countScopedResidents(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  lifecycle: SQL,
): Promise<number> {
  const [counted] = await db
    .select({ total: count() })
    .from(residents)
    .where(actorScoped(context, residents, lifecycle));

  return Number(counted?.total ?? 0);
}
