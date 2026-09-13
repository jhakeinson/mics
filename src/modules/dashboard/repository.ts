import { and, asc, count, desc, eq } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import { barangays, residents } from "@/db/schema";
import { actorScoped, actorScopedBarangays } from "@/db/tenant-scope";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { residentsInCirculation } from "@/modules/residents";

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
 * §48's coverage figure: how many of this caller's barangays are **active**
 * (PRD §47, §48, §55; #118).
 *
 * **An inactive barangay is not coverage.** §47 keeps a deactivated unit's row
 * and every record already attributed to it, so `barangays` holds the merged
 * and renamed units alongside the operating ones and a bare `count(*)` would
 * report a municipality as covering more ground than it does
 * (`src/db/schema/barangays.ts`). The status is the whole of the difference,
 * and it is compared against the column's own enum — so a misspelling, or a
 * state §55 stops declaring, is a compile error here rather than a predicate
 * that matches nothing. A state §55 *adds* is not, and could not be: `ACTIVE`
 * is named because coverage is what accepts records, and a third state would be
 * a decision about whether it does.
 *
 * **The scope is the caller's, exactly as every other figure's is**, and it is
 * `actorScopedBarangays` rather than `actorScoped` because a barangay row is
 * not attributed to a barangay — it is one (`src/db/tenant-scope.ts`). So a
 * municipality-wide reader is answered about the municipality and a barangay
 * reader about their own unit, with no parameter distinguishing them and §49's
 * barangay dashboard reusing the widget unchanged.
 *
 * It reaches `barangays_municipality_id_idx`, which §83 declares for exactly
 * the predicate every read of this table carries.
 */
export async function countActiveBarangays(
  context: ScopedRequestContext,
  db: SchemaDatabase,
): Promise<number> {
  const [counted] = await db
    .select({ total: count() })
    .from(barangays)
    .where(actorScopedBarangays(context, eq(barangays.status, "ACTIVE")));

  return Number(counted?.total ?? 0);
}

/** One barangay's share of the population §48 counts (#118). */
export type BarangayPopulation = {
  readonly barangayId: string;
  readonly name: string;
  readonly total: number;
};

/**
 * §48's distribution: how the register is spread across this caller's
 * barangays (PRD §22.1, §47, §48, §61, §82; #118).
 *
 * **A `LEFT JOIN` from `barangays`, and that is the acceptance criterion
 * rather than a style choice.** The obvious query is a `GROUP BY
 * residents.barangay_id`, and it answers with one row per barangay *that has
 * residents* — so a barangay which has registered nobody is absent from the
 * chart entirely. That is precisely the entry a consolidator is looking for: a
 * unit reporting zero is a unit to chase, and a missing row reads as a unit
 * that does not exist. Driving from `barangays` is what puts it on the chart,
 * at zero.
 *
 * **The residents' predicate is in the `ON` clause and not the `WHERE`, and
 * moving it would silently undo that.** A `LEFT JOIN` whose right-hand side is
 * then filtered in the `WHERE` is an inner join written the long way: the
 * unmatched barangay's row survives the join with nulls and is dropped by the
 * filter. So the tenant predicate, the actor's scope and §47's lifecycle
 * exclusion all narrow *which residents join*, while the `WHERE` narrows only
 * which barangays are listed.
 *
 * **Both sides are scoped, and both are the caller's.** `actorScoped` over
 * `residents` is the same fragment `countResidentsInCirculation` composes, so
 * the entries sum to §48's total-residents figure by construction rather than
 * by inspection — one predicate, read from two places. `actorScopedBarangays`
 * is the same rule over the units, so a barangay reader's chart has their own
 * barangay on it and not a row per unit of the municipality with everyone
 * else's population blanked to zero — which would be a worse answer than a
 * refusal, because it looks like a fact.
 *
 * **Every barangay, whatever its status — unlike the coverage figure above.**
 * The asymmetry is deliberate and load-bearing: §47 leaves a deactivated
 * unit's residents attributed to it, so excluding `INACTIVE` barangays here
 * would drop those people from the chart while the total-residents figure went
 * on counting them, and the two would disagree. An inactive barangay is not
 * *coverage*; its residents are still the register's.
 *
 * `count(residents.id)` and not `count()`: the unmatched row carries a null
 * resident, which `count(*)` reports as one person and `count(<column>)`
 * reports as none.
 *
 * **What the sum rests on, said out loud.** The entries add up to
 * `countResidentsInCirculation` only while every resident of the tenant is
 * attributed to a barangay *of that tenant*: a row pointing at another
 * municipality's barangay would be counted by the total and joined by nothing
 * here, and the two figures would disagree with neither being wrong on its own
 * terms. `residents.barangay_id` is a single-column reference to
 * `barangays.id` (`src/db/schema/residents.ts`), so the database does not
 * forbid that row — the *write* does, and structurally: registration has no
 * barangay field in its body at all and files the record into the actor's own
 * scope (`src/app/api/residents/authorize.ts`), which the membership webhook
 * resolved within one municipality. So the assumption holds by construction at
 * the only place a `barangay_id` is ever set, rather than by a constraint. A
 * later phase that lets a municipality-wide role choose the barangay is the
 * change that would need the composite foreign key
 * `duplicate_candidates` already carries for the same reason.
 *
 * Ordered largest first, as §48 reads it, then by name and then by id so the
 * order is total — two barangays with the same population must not swap places
 * between two loads of the same page.
 *
 * Unpaginated, for `listBarangays`' reason: a Philippine municipality has tens
 * of barangays and the largest city under two hundred, so the whole roster is
 * the chart, and every entry is one the actor's scope reaches.
 *
 * The join's own predicate is the one
 * `residents_municipality_id_barangay_id_in_circulation_idx` is partial on,
 * with both of its columns bound — the tenant to the context and the barangay
 * to the row being joined — which is the shape #81 built it for (#80, #124).
 */
export async function residentsByBarangay(
  context: ScopedRequestContext,
  db: SchemaDatabase,
): Promise<BarangayPopulation[]> {
  const population = count(residents.id);

  const rows = await db
    .select({
      barangayId: barangays.id,
      name: barangays.name,
      total: population,
    })
    .from(barangays)
    .leftJoin(
      residents,
      and(
        eq(residents.barangayId, barangays.id),
        // In the join and not the `where`: this decides which residents count,
        // never which barangays are listed. See the docstring.
        actorScoped(context, residents, residentsInCirculation()),
      ),
    )
    .where(actorScopedBarangays(context))
    .groupBy(barangays.id, barangays.name)
    .orderBy(desc(population), asc(barangays.name), asc(barangays.id));

  return rows.map((row) => ({ ...row, total: Number(row.total ?? 0) }));
}
