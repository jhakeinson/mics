import { count, sql, type SQL } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import { residents } from "@/db/schema";
import { actorScoped } from "@/db/tenant-scope";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { residentsBornWithin, residentsInCirculation } from "@/modules/residents";
import {
  birthDateRangeForAgeGroup,
  type AgeGroup,
  type BirthDateRange,
  type ResidentClassificationBasis,
} from "@/modules/residents/classification";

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
