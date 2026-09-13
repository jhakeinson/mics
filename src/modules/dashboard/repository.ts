import { count } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import type { SchemaDatabase } from "@/db/client";
import { residents } from "@/db/schema";
import { actorScoped } from "@/db/tenant-scope";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { residentDayRange, residentsInCirculation } from "@/modules/residents";

import type { RecentActivityWindow } from "./recent-activity";

/**
 * §48's figures, as SQL (PRD §22.1, §47, §48, §61, §79, §82; #116).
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
 * **The lifecycle exclusion is the registry's own, imported rather than
 * restated** (`residentsInCirculation`). That is what makes a figure and the
 * list it links to unable to disagree: both are `actorScoped` over the same
 * fragment, so a record is out of both or out of neither.
 *
 * The fragment is two conditions and it is worth being exact about which does
 * what. `residentInCirculation` is what drops §44's merged records — `MERGED`
 * is the one state `RESIDENT_STATUS_IN_CIRCULATION` classifies as out. §47's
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
 * (#80, #81).
 */

/**
 * How many residents this caller's scope holds, in circulation (§47, §48).
 *
 * The figure §48 opens with, and the one §50's list answers with as its total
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

/**
 * **§48's two activity figures** — how many residents this caller's scope
 * registered inside a window, and how many of its records were changed inside
 * it (§48, §52; #120).
 *
 * **Two questions, never a partition of one.** A resident registered on the
 * 3rd and corrected on the 9th is inside *both* windows and is counted twice,
 * once by each figure, because the two answer different questions: how much the
 * register grew, and how much of it was touched. They do not sum to anything, a
 * record is not in one or the other, and neither is a share of the total — which
 * is why they are two functions returning two integers rather than one grouped
 * query returning a breakdown, and why nothing here or on the widgets divides
 * either by `countResidentsInCirculation`. A later reader tempted to "fix" the
 * double counting should read this paragraph first: it is the specification.
 *
 * **The window reaches SQL as two bound instants against a bare column.** That
 * is the requirement #80 and §83 put on every predicate here, and it is what
 * lets `residents_municipality_id_created_at_idx` and
 * `residents_municipality_id_updated_at_idx` answer these counts instead of a
 * scan of the tenant's rows. A predicate written as `date(created_at) >= …`, or
 * as an interval computed in SQL, would be a function applied to the column and
 * would cost exactly that.
 *
 * **The range is `residentDayRange`'s and not a second reading of it.** Both
 * bounds come from §52's own filter — the same inclusive-both-ends rule the
 * list applies to `registeredFrom`/`registeredTo` — so the figure and the list
 * it links at cannot disagree about whether the closing day is in
 * (`src/app/dashboard/metric-links.ts` carries the same two days into the
 * address).
 *
 * The lifecycle exclusion and the scope are the ones above: `actorScoped` over
 * `residentsInCirculation()`, so an archived or merged record is out of these
 * figures exactly as it is out of the total, and a barangay reader's activity
 * is their barangay's.
 */

/**
 * How many residents this caller's scope registered inside the window (§48).
 *
 * `created_at`, which is when the row was written — §50's own "registered"
 * column and the one §52's `registeredFrom`/`registeredTo` filter.
 */
export async function countResidentsRegisteredWithin(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  window: RecentActivityWindow,
): Promise<number> {
  return countResidentsWithin(context, db, residents.createdAt, window);
}

/**
 * How many of this caller's scope's records were changed inside the window
 * (§48).
 *
 * `updated_at`, which every write to the row moves. A record registered inside
 * the window and never touched again still has an `updated_at` inside it, so
 * this figure includes the new registrations rather than excluding them — see
 * the note above on why that is the intended reading and not an error.
 */
export async function countResidentsUpdatedWithin(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  window: RecentActivityWindow,
): Promise<number> {
  return countResidentsWithin(context, db, residents.updatedAt, window);
}

/**
 * The two figures' one query, over whichever timestamp the figure is about.
 *
 * Written once for both columns for the reason `residentDayRange` is: "how many
 * inside this window" is one rule read against two columns, and two spellings
 * of it would eventually disagree about the scope, the lifecycle or the closing
 * day. The column is a parameter rather than a flag, so the predicate stays a
 * bare column against a bound instant either way.
 */
async function countResidentsWithin(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  column: PgColumn,
  window: RecentActivityWindow,
): Promise<number> {
  const [counted] = await db
    .select({ total: count() })
    .from(residents)
    // The tenant and the actor's barangay first, as above: the window and the
    // lifecycle can only narrow inside `actorScoped`'s predicate (§61,
    // CODING_STANDARDS 1.2).
    .where(
      actorScoped(
        context,
        residents,
        residentsInCirculation(),
        residentDayRange(column, window.from, window.to),
      ),
    );

  return Number(counted?.total ?? 0);
}
