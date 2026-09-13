import { and, asc, count, desc, eq, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import type { SchemaDatabase } from "@/db/client";
import { barangays, civilStatus, residents, residentSex } from "@/db/schema";
import { actorScoped, actorScopedBarangays } from "@/db/tenant-scope";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import {
  residentDayRange,
  residentsArchived,
  residentsBornWithin,
  residentsInCirculation,
  type CivilStatus,
  type ResidentSex,
} from "@/modules/residents";
import {
  birthDateRangeForAgeGroup,
  type AgeGroup,
  type BirthDateRange,
  type ResidentClassificationBasis,
} from "@/modules/residents/classification";

import type { RecentActivityWindow } from "./recent-activity";

/**
 * §48's figures, as SQL (PRD §22.1, §47, §48, §49, §61, §79, §82; #116, #119,
 * #121).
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

/**
 * §40's three groups, each with its count — the shape §48's age-group widget
 * renders and the one `countResidentsByAgeGroup` answers with.
 *
 * A total record over the pure module's own tuple rather than a list of
 * `{ ageGroup, total }` pairs: a group §40 grew would be a compile error at
 * every reader, and no caller has to decide what an absent key means. A group
 * nobody falls into is `0`, which is a figure a dashboard shows.
 */
export type AgeGroupCounts = Readonly<Record<AgeGroup, number>>;

/**
 * §48's age-group figures: how many of this caller's scope are minors, adults
 * and senior citizens on the day of the request, under this municipality's own
 * thresholds (§40, §48; #117).
 *
 * **The arithmetic is `birthDateRangeForAgeGroup`'s and not this file's.** Each
 * group is asked of the database as the range of dates of birth it covers,
 * exactly as §52's age-group filter asks it
 * (`residentAgeGroupFilter` in `@/modules/residents/repository`) — so the
 * figure, the list that figure links to and the group printed on a resident's
 * own page are three readings of one function against one basis, and cannot
 * disagree about a resident on a boundary (ADR-0020). A second copy of §40's
 * boundary rule, in SQL or in TypeScript, is the failure this ticket exists to
 * prevent: it would drift the first time §40's rule moved or a municipality
 * changed a threshold (#76).
 *
 * **A range, never a function applied to the column.** The comparisons are
 * against the bare `date_of_birth`, so §83's `(municipality_id,
 * date_of_birth)` can serve them; an `age(date_of_birth)` or an
 * `extract(year …)` would be unindexable and would put §40 in the database as
 * well as in the pure module. Nothing is materialised and no row is classified
 * here — at §82's scale, reading a municipality's residents to sort them into
 * three buckets is exactly what CODING_STANDARDS 4.7 forbids.
 *
 * **One statement and one pass, rather than three counts.** The three ranges
 * partition the calendar, so three separate queries would read the same index
 * entries in three round trips — and, more importantly, against three
 * snapshots. A registration landing between them would leave the figures
 * summing to something no total ever was. Conditional aggregates over one
 * `where` make "the three figures sum to the total" a property of the
 * statement rather than of the timing (#117's acceptance criterion).
 *
 * **The basis is the caller's, resolved once and compiled in.** It is a
 * parameter for the reason `listResidents`'s is: the request already resolves
 * exactly one, and resolving a second here would let two figures on one page be
 * counted against different thresholds or — across midnight — different days
 * (`ResidentClassificationBasis`). Changing a threshold therefore changes these
 * figures on the next read, because the next read resolves the basis again.
 *
 * The scope and the lifecycle are `countResidentsInCirculation`'s, unchanged:
 * `actorScoped` over `residentsInCirculation()`, which is why these three
 * figures add up to that one and to §50's own total.
 *
 * An overlapping pair of thresholds — `minorMaxAge` at or above `seniorMinAge`
 * — is the one case where they do not, and it is `classifyAge`'s documented
 * degenerate rather than this function's: #76 refuses to *write* such a pair,
 * the adult range is then empty and the minor and senior ranges overlap. These
 * figures follow the ranges, as §52's filter does, so the dashboard and the
 * list still agree with each other.
 */
export async function countResidentsByAgeGroup(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  basis: ResidentClassificationBasis,
): Promise<AgeGroupCounts> {
  const born = (ageGroup: AgeGroup) =>
    countBornWithin(birthDateRangeForAgeGroup(ageGroup, basis.thresholds, basis.asOf));

  const [counted] = await db
    .select(
      // Total over §40's own tuple, so a fourth age group is a compile error
      // here rather than a figure silently missing from the card.
      {
        MINOR: born("MINOR"),
        ADULT: born("ADULT"),
        SENIOR: born("SENIOR"),
      } satisfies Record<AgeGroup, SQL<number>>,
    )
    .from(residents)
    // The same predicate the total is counted under, so the parts and the whole
    // are one row set narrowed three ways (§22.1, §47, §61).
    .where(actorScoped(context, residents, residentsInCirculation()));

  // An aggregate with no `group by` always answers with a row; the fallback is
  // what says so without an assertion, and it is a municipality with no
  // residents read from the other side.
  return counted ?? NO_RESIDENTS;
}

/** What the three figures are for a scope holding nobody at all. */
const NO_RESIDENTS = { MINOR: 0, ADULT: 0, SENIOR: 0 } satisfies AgeGroupCounts;

/**
 * One group's count, as a conditional aggregate over the range of dates of
 * birth it covers.
 *
 * **The range becomes SQL through the registry's own fragment**,
 * `residentsBornWithin` — the same one §52's age-group filter narrows a page
 * with. So a figure and the list it links to cannot disagree about an open end
 * any more than they can about a boundary: both readings are one function's
 * (#117).
 *
 * `count(*) filter (where …)` rather than `sum(case …)`: it is the same one
 * pass, and it says what it is. A range open at both ends is every date of
 * birth and therefore no condition — §40's groups never produce one, and the
 * honest reading of it is a count of everything rather than `undefined`
 * interpolated into the statement.
 */
function countBornWithin(range: BirthDateRange): SQL<number> {
  const within = residentsBornWithin(range);

  return within === undefined
    ? sql<number>`count(*)`.mapWith(Number)
    : sql<number>`count(*) filter (where ${within})`.mapWith(Number);
}

/**
 * §49's two registry distributions, each keyed by the whole of its column's
 * declared value set (PRD §39, §47, §48, §49, §61, §82; #119).
 *
 * **Every declared value is a key, including the ones nobody holds.** That is
 * the acceptance criterion and it is bought by the *type*: a total record over
 * the column's own `enumValues`, so a value §39 adds is a compile error at
 * every reader rather than a segment that silently stops being charted. A
 * `GROUP BY` answers with a row per value somebody holds and with nothing at
 * all for the rest, and a chart rendered from those rows cannot tell *nobody
 * here is widowed* from *nobody recorded it* — a reader looking at six
 * instruments and finding five has learnt nothing about the sixth.
 *
 * **The fold is what closes that gap, and it is a fold and not a second
 * query.** The counts come back grouped, and are folded onto the declared tuple
 * — every value starting at zero and only the ones the database reported moving
 * off it. The alternative, a conditional aggregate per value as
 * `countResidentsByAgeGroup` uses, would be six `count(*) filter (...)` over an
 * unindexed column where one `GROUP BY` already does the same single pass;
 * §40's groups are conditional aggregates because they are *ranges* derived at
 * request time and are not a column at all.
 *
 * **One statement, so the segments sum to the total.** The whole distribution
 * is one `GROUP BY` over one `where`, which is the same predicate
 * `countResidentsInCirculation` composes — so the parts and the whole are one
 * row set cut several ways, against one snapshot, and a registration landing
 * mid-read cannot leave them summing to something no total ever was. Both
 * columns are `not null` (`src/db/schema/residents.ts`), so there is no
 * unattributed remainder for the sum to lose.
 *
 * **There is deliberately no index for either column and that is not an
 * oversight**: the sex divides a municipality in two and the civil status into
 * six, which the planner is right to answer with a scan of the rows the tenant
 * predicate already narrowed to. `src/db/schema/residents.ts` argues it where
 * the indexes are declared, and #80 is what checked the plans.
 */

/** §39's sex, with the count of this caller's scope holding each (#119). */
export type ResidentSexCounts = Readonly<Record<ResidentSex, number>>;

/** §39's civil status, likewise — all six instruments, at zero when unheld. */
export type CivilStatusCounts = Readonly<Record<CivilStatus, number>>;

/**
 * §49's population by sex: both of §39's values, whatever this scope holds
 * (§39, §47, §48, §49).
 */
export async function countResidentsBySex(
  context: ScopedRequestContext,
  db: SchemaDatabase,
): Promise<ResidentSexCounts> {
  return countScopedResidentsByValue(context, db, residents.sex, residentSex.enumValues);
}

/**
 * §49's population by civil status: all six of §39's instruments, whatever this
 * scope holds (§39, §47, §48, §49).
 *
 * `ANNULLED` and `DIVORCED` are distinct instruments and are charted as two
 * segments rather than one, because they are two different things in Philippine
 * law — the column's own docstring is where that is argued, and this counts
 * whatever it declares.
 */
export async function countResidentsByCivilStatus(
  context: ScopedRequestContext,
  db: SchemaDatabase,
): Promise<CivilStatusCounts> {
  return countScopedResidentsByValue(
    context,
    db,
    residents.civilStatus,
    civilStatus.enumValues,
  );
}

/**
 * The shape both distributions above are: the caller's scope in circulation,
 * grouped by one column, folded onto that column's declared values.
 *
 * **Private, and for `countScopedResidents`' reason.** It takes a column and a
 * value set, which is exactly the generality a caller must not have: the
 * exported figures name their own column, so nothing a request can reach
 * chooses what is being grouped — and neither takes a scope, so nothing widens
 * the rows being grouped either.
 *
 * **The tuple is the column's own `enumValues` and not a hand-written list.**
 * It comes from the `pgEnum`, so "every declared value" means the values the
 * column can actually hold rather than a second opinion about them, and the
 * returned record is total over the type derived from that same tuple.
 *
 * The widget that draws the result walks §39's *contract* tuple instead —
 * `RESIDENT_SEXES` and `CIVIL_STATUSES`, which the contract declares separately
 * so a `"use client"` form may read it without pulling the driver into the
 * browser bundle (CODING_STANDARDS 6.6). The two must be the same set, and
 * nothing about the types makes them so: a value added to the column and not to
 * the contract leaves this record a *superset* of the widget's, which is
 * assignable, so the chart would quietly draw one bar fewer.
 * `tests/unit/resident-contract.test.ts` pins them equal for that reason.
 *
 * The `Object.hasOwn` guard is not defensive padding: `values` types the
 * accumulator, and a row whose value is outside it would otherwise add a key
 * the type says is not there. It cannot happen while both sides are the one
 * `pgEnum` — which is the point, because the day they are not, this drops the
 * stray rather than corrupting the record. It also keeps `__proto__` out of the
 * accumulator, which a bare assignment from a database value would not.
 *
 * `count()` arrives as a string over the wire, as it does above; `Number` is
 * safe at §82's magnitudes.
 */
async function countScopedResidentsByValue<Value extends string>(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  column: PgColumn,
  values: readonly Value[],
): Promise<Readonly<Record<Value, number>>> {
  const rows = await db
    .select({ value: column, total: count() })
    .from(residents)
    // The tenant and the actor's barangay first, the lifecycle second, as every
    // figure above: the grouping narrows inside that predicate and never past
    // it (§61, CODING_STANDARDS 1.2).
    .where(actorScoped(context, residents, residentsInCirculation()))
    .groupBy(column);

  // Every declared value, at zero — then only what the database reported moves.
  const counts = Object.fromEntries(values.map((value) => [value, 0])) as Record<
    Value,
    number
  >;

  for (const row of rows) {
    const value = row.value as Value;

    if (Object.hasOwn(counts, value)) {
      counts[value] = Number(row.total);
    }
  }

  return counts;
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
