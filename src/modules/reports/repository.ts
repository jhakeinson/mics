import { and, asc, count, desc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import type { SchemaDatabase } from "@/db/client";
import { barangays, residents } from "@/db/schema";
import { actorScoped, actorScopedBarangays } from "@/db/tenant-scope";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import type { BarangayPopulation } from "@/modules/dashboard";
import { residentDayRange, residentsInCirculation } from "@/modules/residents";

import {
  ADDRESS_BLANK_CHARACTERS,
  RESIDENT_ADDRESS_FIELDS,
  type ResidentAddressField,
} from "./incomplete-address";
import {
  PLACEHOLDER_DAY,
  PLACEHOLDER_MONTH,
  type SuspectDateOfBirthRule,
} from "./suspect-date-of-birth";
import type { ReportWindow } from "./window";

/**
 * The aggregates §53's advanced reports are, as SQL (PRD §22.1, §41, §47,
 * §48, §53, §61, §79, §82; #118, #120, #130).
 *
 * **Why these are here and not in `@/modules/dashboard/repository.ts`.** That
 * file is §48's figures, and two of them — `countResidentsRegisteredWithin`
 * and `countResidentsUpdatedWithin` — already answer "how many inside this
 * window" over exactly these two columns. It was tempting to widen them, and
 * it would have been wrong twice over:
 *
 * - They are **scope-wide counts**, not grouped. §48 asks "how much activity
 *   has there been"; §53's report asks "*where*", which is a `GROUP BY` and a
 *   `LEFT JOIN` from `barangays` so that a unit with no activity is a row
 *   saying zero rather than a row that is absent. Turning a count into a
 *   distribution is a different query, not a parameter.
 * - Their window is §48's fixed thirty days and the widget states it. Pushing
 *   a caller-supplied range into them would make the *dashboard's* figures
 *   parameterised by a report's query string, which is precisely the objection
 *   `orderedReportRows` already makes about pushing `sort` into
 *   `residentsByBarangay` (`./query-contract.ts`): a shared aggregate widened
 *   for one of its callers, whose pinned plan (#118) then belongs to nobody.
 *
 * So the *window* is shared and the *query* is not. `RecentActivityWindow` is
 * §48's own type (`./window.ts` explains why that matters) and
 * `residentDayRange` is the registry's own exported fragment, so the report
 * and the widget read the two days identically — including whether the closing
 * day is in. What differs between them is the shape of the answer, which is
 * the thing that actually differs.
 *
 * **The scope is the caller's and arrives as the context.** Every function
 * takes a `ScopedRequestContext` and narrows through `actorScoped` /
 * `actorScopedBarangays`, and none takes a municipality or a barangay id — the
 * property `@/modules/dashboard`'s barrel argues at length, kept here because
 * a report is a wider disclosure than a widget rather than a narrower one.
 *
 * **The lifecycle is `residentsInCirculation()` and never a hand-written
 * status clause** (§47; #81, #91). `tests/unit/resident-circulation.test.ts`
 * pins that fragment's text to the partial index
 * `residents_municipality_id_barangay_id_in_circulation_idx`, and a second
 * spelling here would lose the index with nothing in the gate failing — the
 * exact regression #80 found.
 *
 * Reads only, on the pooled connection, in no transaction
 * (CODING_STANDARDS 4.3).
 */

/**
 * Which of the two timestamps an activity report is about.
 *
 * A closed tuple rather than a `PgColumn` parameter, although the column is
 * what ends up in the predicate: a caller-supplied column reaching a `WHERE`
 * is untrusted input choosing one, and the two reports that call this are
 * asking a question with two answers rather than supplying a column.
 */
export const REPORT_ACTIVITY_SUBJECTS = ["REGISTERED", "MODIFIED"] as const;

export type ReportActivitySubject = (typeof REPORT_ACTIVITY_SUBJECTS)[number];

const ACTIVITY_COLUMN: { readonly [S in ReportActivitySubject]: PgColumn } = {
  /** §39's registration instant: when the record was first written. */
  REGISTERED: residents.createdAt,
  /**
   * Every write to the row moves this, so a record registered inside the
   * window and never touched again is in *both* reports. That is the intended
   * reading rather than an error, and it is §48's too
   * (`countResidentsUpdatedWithin` says so): "modified" means the register
   * heard from this record, and a registration is the first time it did.
   */
  MODIFIED: residents.updatedAt,
};

/**
 * How much of this caller's activity happened in each barangay they can see,
 * over the window they chose (§53; #130).
 *
 * **`residentsByBarangay` with a window, and structurally its answer**, which
 * is what lets the two activity reports reuse §48's `BarangayPopulation` and
 * the report module's `ReportRow` ordering unchanged. The differences from
 * that aggregate are the window in the join and the ordering, which is applied
 * by the report rather than pinned here.
 *
 * **Driven from `barangays` through a `LEFT JOIN`, for the reason §48's
 * distribution is**: a barangay that registered nobody this quarter is the row
 * a consolidator is looking for, and a missing row reads as a unit that does
 * not exist. So every barangay in scope is a row, at zero if that is the
 * truth.
 *
 * **The window and the lifecycle are in the join and not the `WHERE`**, which
 * is the same care `residentsByBarangay` takes and is what keeps them deciding
 * *which residents count* rather than *which barangays are listed*. Moved to
 * the `WHERE` they would silently drop the zero rows, which is the one thing
 * this report's shape exists to prevent.
 *
 * `count(residents.barangayId)` and not `count(*)`: the latter counts the
 * `LEFT JOIN`'s phantom row and would answer one for every empty barangay.
 */
export async function residentActivityByBarangay(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  subject: ReportActivitySubject,
  window: ReportWindow,
): Promise<BarangayPopulation[]> {
  const activity = count(residents.barangayId);

  const rows = await db
    .select({ barangayId: barangays.id, name: barangays.name, total: activity })
    .from(barangays)
    .leftJoin(
      residents,
      and(
        eq(residents.barangayId, barangays.id),
        actorScoped(
          context,
          residents,
          residentsInCirculation(),
          residentDayRange(ACTIVITY_COLUMN[subject], window.from, window.to),
        ),
      ),
    )
    .where(actorScopedBarangays(context))
    .groupBy(barangays.id, barangays.name)
    .orderBy(desc(activity), asc(barangays.name), asc(barangays.id));

  return rows.map((row) => ({ ...row, total: Number(row.total ?? 0) }));
}

/**
 * One barangay's share of §53's data-quality work.
 *
 * Three figures rather than one, because the two kinds of problem are
 * corrected by different actions — an address is collected in the field and a
 * date of birth is checked against a document — and a barangay whose whole
 * backlog is one or the other is a different assignment from one whose backlog
 * is both.
 *
 * `total` is the count of **records with at least one issue** and is therefore
 * not the sum of the two columns: a record with an empty address *and* a
 * placeholder birthday is one visit, not two. It is named `total` and not
 * `records` so this row satisfies `ReportRow` and sorts through the report
 * module's one ordering function (`./query-contract.ts`).
 */
export type BarangayDataQuality = {
  readonly barangayId: string;
  readonly name: string;
  readonly incompleteAddress: number;
  readonly suspectDateOfBirth: number;
  /** Records carrying at least one of the two. Not the sum. */
  readonly total: number;
};

/**
 * §53's data-quality issues, by barangay (§41, §53; #130).
 *
 * The shape and the care are `residentActivityByBarangay`'s above: driven from
 * `barangays` so a barangay with a clean register is a row saying zero,
 * lifecycle and scope in the join, and the two rules imported from the pure
 * files that declare them rather than restated in SQL.
 *
 * **`count(residents.id) filter (...)` and not `count(*) filter (...)`, and
 * this is the subtle one.** Both predicates below are satisfiable by `NULL`
 * columns — an empty address is literally three nulls — so on the `LEFT JOIN`'s
 * phantom row for an empty barangay, `purok_sitio is null and …` is *true*.
 * `count(*)` would therefore report one incomplete address in every barangay
 * that has no residents at all. Counting `residents.id` instead ignores the
 * phantom row whatever the filter says, because `count(expr)` skips a null
 * `expr` — so an empty barangay counts zero of everything, which is the truth.
 *
 * **No index anticipates this report and none should.** It asks "which records
 * are wrong", which is a question about values no index was built over; the
 * tenant and the scope still bound it to this municipality's own register
 * through `actorScoped`, and the report has no page because a municipality has
 * tens of barangays rather than tens of thousands. A partial index over a
 * data-quality rule would have to be rebuilt every time the rule moved, which
 * is the opposite of what a rule that is allowed to move wants.
 */
export async function dataQualityByBarangay(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  rule: SuspectDateOfBirthRule,
): Promise<BarangayDataQuality[]> {
  const address = residentsWithIncompleteAddress();
  const birth = residentsWithSuspectDateOfBirth(rule);
  // `and()` and `or()` are only undefined when every argument is; neither is.
  const either = or(address, birth)!;

  const counted = (predicate: SQL) =>
    sql<number>`count(${residents.id}) filter (where ${predicate})`;

  const affected = counted(either);

  const rows = await db
    .select({
      barangayId: barangays.id,
      name: barangays.name,
      incompleteAddress: counted(address),
      suspectDateOfBirth: counted(birth),
      total: affected,
    })
    .from(barangays)
    .leftJoin(
      residents,
      and(
        eq(residents.barangayId, barangays.id),
        actorScoped(context, residents, residentsInCirculation()),
      ),
    )
    .where(actorScopedBarangays(context))
    .groupBy(barangays.id, barangays.name)
    .orderBy(desc(affected), asc(barangays.name), asc(barangays.id));

  return rows.map((row) => ({
    ...row,
    incompleteAddress: Number(row.incompleteAddress ?? 0),
    suspectDateOfBirth: Number(row.suspectDateOfBirth ?? 0),
    total: Number(row.total ?? 0),
  }));
}

const ADDRESS_COLUMN: { readonly [F in ResidentAddressField]: PgColumn } = {
  purokSitio: residents.purokSitio,
  houseNumber: residents.houseNumber,
  street: residents.street,
};

/**
 * `hasIncompleteAddress` as a predicate the database can apply
 * (`./incomplete-address.ts` is the rule, and the argument for it).
 *
 * **Built by walking `RESIDENT_ADDRESS_FIELDS`**, which is what makes this the
 * same rule rather than a second spelling of it: a fourth column added to that
 * tuple arrives in this `WHERE` without anybody remembering to, and a column
 * removed from it leaves.
 *
 * `and` across the three, mirroring the pure rule's `every`: an address is
 * incomplete when *none* of them locates the resident.
 *
 * **`btrim` is given its character set, and that is not decoration.** Bare
 * `btrim(col)` strips ASCII spaces only, where `String.prototype.trim` strips
 * tabs, newlines and `U+00A0` as well — so the two obvious spellings would
 * disagree about a column holding a single tab, in exactly the imported rows a
 * data-quality report exists to find. `ADDRESS_BLANK_CHARACTERS` is the set,
 * declared once in the pure file and bound as a parameter here, so the two
 * halves are one rule by construction rather than by resemblance.
 *
 * `coalesce(…, '') = ''` is the null half: `btrim(NULL, …)` is `NULL`, and a
 * null column is a column that says nothing.
 *
 * Not sargable, and deliberately — see the aggregate's note on why this report
 * reaches no index.
 */
export function residentsWithIncompleteAddress(): SQL {
  return and(
    ...RESIDENT_ADDRESS_FIELDS.map(
      (field) =>
        sql`coalesce(btrim(${ADDRESS_COLUMN[field]}, ${ADDRESS_BLANK_CHARACTERS}), '') = ''`,
    ),
  )!;
}

/**
 * `suspectDateOfBirth` as a predicate the database can apply
 * (`./suspect-date-of-birth.ts` is the rule, and the argument for it).
 *
 * **Every bound is read off the `rule` value rather than written here**, which
 * is what makes the two one rule: the ceiling on age, today, and the epoch
 * days are all in the argument, so the only thing this function decides is how
 * to say them in SQL. The pure predicate's three arms appear here in the same
 * order as three disjuncts.
 *
 * The comparisons are `date` against `date` — the column's own type — so
 * PostgreSQL compares calendar days and no timezone enters (§78). The
 * placeholder month and day go through `extract`, which is a function on the
 * column and therefore unindexable; that is the report's accepted cost and is
 * argued where the aggregate is.
 *
 * `inArray` guards against an empty placeholder list rendering as
 * `in ()`; drizzle answers a never-true predicate for an empty array, which is
 * the right reading — no exact placeholders means that arm matches nothing.
 */
export function residentsWithSuspectDateOfBirth(rule: SuspectDateOfBirthRule): SQL {
  return or(
    sql`${residents.dateOfBirth} > ${rule.latestPlausible}::date`,
    sql`${residents.dateOfBirth} < ${rule.earliestPlausible}::date`,
    sql`(extract(month from ${residents.dateOfBirth}) = ${PLACEHOLDER_MONTH} and extract(day from ${residents.dateOfBirth}) = ${PLACEHOLDER_DAY})`,
    inArray(residents.dateOfBirth, [...rule.placeholders]),
  )!;
}
