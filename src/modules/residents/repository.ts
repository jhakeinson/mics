import {
  and,
  asc,
  count,
  desc,
  eq,
  gte,
  isNull,
  lt,
  lte,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import type { SchemaDatabase } from "@/db/client";
import {
  DEFAULT_CITIZENSHIP,
  barangays,
  residentAddressText,
  residentCodeCounters,
  residentInCirculation,
  residents,
  type CivilStatus,
  type ResidentCirculatingStatus,
  type ResidentSex,
  type ResidentStatus,
} from "@/db/schema";
import { actorScoped, tenantOwned } from "@/db/tenant-scope";
import { hasPermission } from "@/lib/authorization/permissions";
import type {
  BarangayScopedRequestContext,
  ScopedRequestContext,
  TenantRequestContext,
} from "@/lib/auth/tenant-request-context";

import {
  RESIDENT_NAME_FIELDS,
  type RegisterResidentInput,
  type UpdateResidentInput,
} from "./contract";
import { calendarDayStart, nextCalendarDayStart } from "./calendar";
import {
  birthDateRangeForAgeGroup,
  type ResidentClassificationBasis,
} from "./classification";
import {
  MAX_RESIDENT_PAGE_SIZE,
  type ResidentListQuery,
  type ResidentListStatus,
  type ResidentSort,
} from "./list-contract";
import { RESIDENT_CONTACT_PERMISSION } from "./contact";
import { normalizePhone, normalizeResidentName } from "./normalization";
import { formatResidentCode } from "./resident-code";
import {
  parseResidentSearch,
  RESIDENT_NAME_SIMILARITY_THRESHOLD,
  type ResidentSearch,
} from "./search";

/**
 * The municipality's residents (PRD §38, §39, §59), read and written.
 *
 * Every function takes a request context first, so a call without a tenant
 * fails to compile (ADR-0002), and the predicate is applied here through
 * `tenantOwned` and `actorScoped` rather than by a caller (§61,
 * CODING_STANDARDS 1.2). The tenant is the hostname-resolved one and the
 * barangay is the actor's own scope; no function below has a parameter that
 * could name either, which is why a `municipalityId` or a `barangayId` in a
 * body, a query string or an `x-mics-*` header takes no part in any of this
 * (§14, §80, CODING_STANDARDS 1.1).
 *
 * The predicate is on the *reads* as well as the write, and the read is where
 * it matters most: a resident id is a UUID v7, so it is not enumerable
 * (ADR-0003), but "unguessable" is not an access rule. An id belonging to
 * another municipality matches no row here and is answered exactly as an id
 * naming nothing at all is (§15, §79, CODING_STANDARDS 7.2).
 */

/** Re-exported so the rest of the module can name a value set without
 * importing `@/db/schema` — which `tests/unit/tenant-repository-contract.test.ts`
 * keeps to the repositories that write tenant predicates (CODING_STANDARDS 1.2). */
export type { CivilStatus, ResidentSex, ResidentStatus };

/**
 * A resident as their own page shows them (§39).
 *
 * `barangayName` rather than only the id, from a join: the id identifies the
 * row and the name is what a person reads, and resolving it in the browser
 * would need a roster read that §21.3 grants a barangay employee no permission
 * for. One query answers both.
 *
 * The normalized columns are deliberately not here. They are search and
 * duplicate-detection machinery (ADR-0007), not facts about the resident, and
 * a payload that carried them would be publishing the shape of the matching
 * rule.
 */
export type ResidentRecord = {
  id: string;
  residentCode: string;
  barangayId: string;
  barangayName: string;
  firstName: string;
  middleName: string | null;
  lastName: string;
  suffix: string | null;
  dateOfBirth: string;
  sex: ResidentSex;
  civilStatus: CivilStatus;
  citizenship: string;
  purokSitio: string | null;
  houseNumber: string | null;
  street: string | null;
  additionalAddress: string | null;
  mobileNumber: string | null;
  email: string | null;
  status: ResidentStatus;
  createdAt: Date;
  updatedAt: Date;
};

const RECORD_COLUMNS = {
  id: residents.id,
  residentCode: residents.residentCode,
  barangayId: residents.barangayId,
  barangayName: barangays.name,
  firstName: residents.firstName,
  middleName: residents.middleName,
  lastName: residents.lastName,
  suffix: residents.suffix,
  dateOfBirth: residents.dateOfBirth,
  sex: residents.sex,
  civilStatus: residents.civilStatus,
  citizenship: residents.citizenship,
  purokSitio: residents.purokSitio,
  houseNumber: residents.houseNumber,
  street: residents.street,
  additionalAddress: residents.additionalAddress,
  mobileNumber: residents.mobileNumber,
  email: residents.email,
  status: residents.status,
  createdAt: residents.createdAt,
  updatedAt: residents.updatedAt,
};

/**
 * One of the tenant's residents, within the actor's scope, or `null`.
 *
 * `null` for an id that names nothing, for one that names another
 * municipality's resident, and for one that names a resident of a barangay
 * this actor's scope does not reach — indistinguishably, because the predicate
 * does not separate them. The caller reports all three as §85's `NOT_FOUND`,
 * which is what §15, §79 and CODING_STANDARDS 7.2 ask: a refusal must not
 * confirm that the record exists somewhere the caller cannot see.
 *
 * Soft-deleted rows are excluded (§47, §61's own example). Phase 7 owns
 * archival and restoration, and it is the surface that will have a reason to
 * ask for one; until then an archived resident is not a resident this read
 * answers with.
 *
 * The join is inner, which costs nothing and states something:
 * `residents.barangay_id` is `notNull` and references a row of the same
 * municipality, so a resident with no barangay is not a row this table can
 * hold.
 */
export async function findResident(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  id: string,
): Promise<ResidentRecord | null> {
  const [row] = await residentById(context, db, id);

  return row ?? null;
}

/**
 * The same resident, with the row's write lock held until the caller's
 * transaction ends (#74).
 *
 * `findResident`'s query and not a second one, so the scope predicate, the
 * soft-delete exclusion and the projection cannot drift between the read a
 * caller browses with and the read an edit is computed from. What differs is
 * the lock, and it is what makes a patch safe to compute in application code:
 * `normalized_name` is derived from four columns, so an edit reads the record,
 * merges its patch over it and writes the normalization of the result. Two
 * concurrent edits to *different* name parts would otherwise both read the
 * pre-edit row under READ COMMITTED and the second would write a normalization
 * that never saw the first — leaving a resident whose page is correct and
 * whose §51 search value is a name nobody has. Serialising the pair here costs
 * one lock on one row already about to be updated.
 *
 * `of: residents` is not a detail. Without it the lock covers every table in
 * the statement, and the join means that includes the `barangays` row — so an
 * edit would block barangay administration for the length of its transaction,
 * and two edits in one barangay would serialise on the barangay rather than on
 * the resident.
 *
 * It must be called inside a transaction; outside one the statement commits on
 * its own and the lock is released before the update that depends on it.
 * Nothing outside `./editing.ts` calls it, and the module's barrel exports the
 * mutation rather than this.
 */
export async function lockResident(
  context: ScopedRequestContext,
  tx: SchemaDatabase,
  id: string,
): Promise<ResidentRecord | null> {
  const [row] = await residentById(context, tx, id).for("update", { of: residents });

  return row ?? null;
}

/** The one scoped lookup by id, shared by the plain read and the locked one. */
function residentById(context: ScopedRequestContext, db: SchemaDatabase, id: string) {
  return db
    .select(RECORD_COLUMNS)
    .from(residents)
    .innerJoin(barangays, eq(barangays.id, residents.barangayId))
    .where(
      actorScoped(
        context,
        residents,
        eq(residents.id, id),
        isNull(residents.deletedAt),
      ),
    )
    .limit(1);
}

/**
 * One row of §50's table.
 *
 * Narrower than `ResidentRecord` on purpose, and the difference is §73's data
 * minimization rather than an optimization: §50's columns are the name, the
 * date of birth, the age, the sex, the barangay, the classification and the
 * status, so the address, the email and the mobile number have no cell to
 * appear in and are not sent. A page of two hundred residents is the last
 * place a contact detail should travel to be discarded by CSS — the resident's
 * own page is where §51's "mobile number where permitted" is answered, one
 * record at a time, and `maySeeMobileNumber` is the question asked there.
 *
 * The derived age and classification are absent too, and for the opposite
 * reason: they are not columns at all. The route resolves one basis per
 * request and derives them on the way out (ADR-0020, #75), which is what
 * keeps a page of rows from becoming a page of queries.
 *
 * `residentCode` travels because §43's identifier is what a person reads a
 * row back by, and `id` because the row links to the resident's own page.
 */
export type ResidentListRow = {
  id: string;
  residentCode: string;
  barangayId: string;
  barangayName: string;
  firstName: string;
  middleName: string | null;
  lastName: string;
  suffix: string | null;
  dateOfBirth: string;
  sex: ResidentSex;
  status: ResidentStatus;
};

const LIST_COLUMNS = {
  id: residents.id,
  residentCode: residents.residentCode,
  barangayId: residents.barangayId,
  barangayName: barangays.name,
  firstName: residents.firstName,
  middleName: residents.middleName,
  lastName: residents.lastName,
  suffix: residents.suffix,
  dateOfBirth: residents.dateOfBirth,
  sex: residents.sex,
  status: residents.status,
};

/**
 * What one of §50's sort keys is an order over.
 *
 * `columns` rather than a column, because a name is two of them and a tie on
 * the surname alone would order two households arbitrarily between reloads.
 * `inverted` is how the derived `age` key reaches a stored column: age is a
 * strictly decreasing function of `date_of_birth` on a given day, so ages
 * ascending is dates of birth descending. Expressed as a flag on the ordering
 * rather than as a separate branch in `residentOrder`, so the arithmetic of
 * §40 stays in `./classification.ts` and this file only knows which way round
 * to read the column (ADR-0020).
 */
type ResidentOrdering = {
  readonly columns: readonly PgColumn[];
  readonly inverted?: boolean;
};

/**
 * §50's sortable columns, mapped to the order each one is. Total over the
 * contract's closed set, so a key added there is a compile error here rather
 * than a silent fallback to whatever order the database returned.
 */
const RESIDENT_ORDERINGS: Readonly<Record<ResidentSort, ResidentOrdering>> = {
  name: { columns: [residents.lastName, residents.firstName] },
  dateOfBirth: { columns: [residents.dateOfBirth] },
  age: { columns: [residents.dateOfBirth], inverted: true },
  sex: { columns: [residents.sex] },
  barangay: { columns: [barangays.name] },
  status: { columns: [residents.status] },
};

/**
 * The registry's resting order, as the terms that end every `ORDER BY` below:
 * surname, then given name, then the id.
 *
 * The id last is not decoration. Every key above has ties — two residents
 * share a surname, a sex, a status, a barangay — and a page boundary falling
 * inside a tie would repeat one row on the next page and drop another
 * entirely, because `LIMIT`/`OFFSET` over an unstable order is not a partition
 * of the rows. The id is UUID v7, so the tiebreak is registration order
 * (ADR-0003) rather than something arbitrary.
 *
 * The name before it is what makes a *relevance* order readable as well as
 * total: two residents equally similar to the term are two residents in
 * alphabetical order, which is how the register reads on paper (§83), rather
 * than in the order they happened to be registered.
 */
const RESIDENT_TIEBREAK: readonly SQL[] = [
  asc(residents.lastName),
  asc(residents.firstName),
  asc(residents.id),
];

/**
 * **The one place the registry decides what order to answer in** (§50.1,
 * §51; #78).
 *
 * Two orders, and which one applies is decided by whether there is a term:
 *
 * **A search orders by relevance**, and the column sort does not apply. For a
 * text term relevance is `pg_trgm`'s similarity between the term and the
 * stored `normalized_name`, computed in the query and descending, so the
 * closest names come first and a row matched only by its address — similarity
 * zero — sits below every row matched by name. For the three exact readings
 * there is nothing to be more or less similar to: every matching row matched
 * completely, so relevance is undifferentiated and the register's own
 * alphabetical order is what is left. Either way the order is *total*, because
 * `RESIDENT_TIEBREAK` ends it, which is what keeps a page boundary inside a
 * group of equally similar rows from repeating one and dropping another.
 *
 * **Clearing the term restores the column sort**, without the sort having gone
 * anywhere: `sort` and `direction` stay in the address while a search is
 * running (the links go quiet rather than disappearing), so this function
 * simply reads them again once `search` is gone. That is what makes a shared
 * address carrying both a term and a sort reload to the rows the sender saw.
 */
function residentOrder(
  query: ResidentListQuery,
  search: ResidentSearch | undefined,
): SQL[] {
  if (search !== undefined) {
    return [...relevance(search), ...RESIDENT_TIEBREAK];
  }

  const { columns, inverted = false } = RESIDENT_ORDERINGS[query.sort];
  const ascending = (query.direction === "asc") !== inverted;
  const term = ascending ? asc : desc;

  return [...columns.map((column) => term(column)), asc(residents.id)];
}

/**
 * How close each row is to the term, for the orders that have an answer —
 * and nothing at all for the ones that do not.
 *
 * Computed in the query rather than scored in the page, which is the same
 * requirement as paging and sorting in SQL (§50.1, CODING_STANDARDS 4.7): a
 * relevance order worked out in application code would need every candidate
 * row in memory to order it, and the candidate set for a common surname in a
 * municipality of hundreds of thousands is not a page.
 */
function relevance(search: ResidentSearch): SQL[] {
  return search.kind === "TEXT" ? [desc(nameSimilarity(search.normalizedName))] : [];
}

/** `similarity(normalized_name, term)`, written once so the `where` and the
 * `order by` cannot disagree about what "close" means. */
function nameSimilarity(normalizedName: string): SQL {
  return sql`similarity(${residents.normalizedName}, ${normalizedName})`;
}

/**
 * The rows a term matches — one predicate per reading, and never more than one
 * (§51; #78).
 *
 * It is only ever *added* to `actorScoped`'s conditions, so whatever it
 * returns can narrow the row set and cannot widen it: the tenant predicate and
 * the actor's barangay came first and are not arguments here. A barangay user
 * searching a name held by another barangay's resident finds nothing for that
 * reason and not because of anything below (§52, §61).
 */
function residentMatching(search: ResidentSearch): SQL {
  switch (search.kind) {
    /**
     * §43's code is exact, and unique within the municipality — so this
     * answers with one row or none. Compared against the padded spelling the
     * column holds, which `parseResidentSearch` produced from whatever the
     * caller typed.
     */
    case "RESIDENT_CODE":
      return eq(residents.residentCode, search.residentCode);
    /**
     * §39's `date_of_birth` is a `date`, which is already its own canonical
     * form — which is why §59's sketched `normalized_dob` does not exist and
     * this is an equality rather than a normalization (see the column).
     */
    case "DATE_OF_BIRTH":
      return eq(residents.dateOfBirth, search.dateOfBirth);
    /**
     * The *normalized* number and not `mobile_number`, so `+63 917 123 4567`,
     * `0917-123-4567` and `9171234567` are one person's one number however
     * the clerk typed it (ADR-0007, §51's "reasonable formatting
     * differences"). Reaching this case at all is a permission: see
     * `mobileNumberSearchable`.
     */
    case "MOBILE_NUMBER":
      return eq(residents.normalizedPhone, search.normalizedPhone);
    /**
     * A name, an address, or a fragment of either — the term carries nothing
     * that says which, so both are asked and the *name* decides the order.
     *
     * Each branch is index-backed, and that is the difference between a search
     * and a scan: `%` reaches `residents_normalized_name_trgm_idx` and the
     * `ilike` reaches `residents_address_trgm_idx`, so the plan is a
     * `BitmapOr` of two GIN scans rather than a sequential pass over the
     * tenant (§82, §83; #80 measures it).
     */
    case "TEXT":
      return or(
        nameSimilar(search.normalizedName),
        // The expression the address index is *on*, from `@/db/schema`, so the
        // predicate and the index are the same text and the planner can use
        // it. `ilike` rather than `lower(...) like`, because `gin_trgm_ops`
        // accelerates both and trigrams are case-folded on the way in anyway.
        //
        // Absent for a term the address index cannot narrow by: an `or` whose
        // second branch scans is the whole tenant scanned however good the
        // first index is, so such a term searches names alone (see
        // `INDEXABLE_ADDRESS_TERM`).
        search.addressPattern === null
          ? undefined
          : sql`${residentAddressText(residents)} ilike ${search.addressPattern}`,
      )!;
    /**
     * A term this caller may not search by (§51's "where permitted"). No rows,
     * said out loud: the alternative — quietly running the term through the
     * name path instead — would match nothing today and something the day a
     * resident is registered with digits in a name field, which is a caller
     * confirming a number they may not read (CODING_STANDARDS 7.2).
     */
    case "NO_MATCH":
      return sql`false`;
  }
}

/**
 * A name close enough to the term to be the same name (ADR-0007, §51).
 *
 * Two conditions over one comparison, and both are load-bearing.
 *
 * `%` is `pg_trgm`'s own operator and the **only** form the GIN index can
 * serve: `similarity(a, b) >= 0.3` alone is a filter the planner has to
 * compute per row, which is a sequential scan of the municipality at §82's
 * scale. Writing the predicate this way is what keeps
 * `residents_normalized_name_trgm_idx` in the plan (§83; #80).
 *
 * The explicit comparison is the cutoff **this application** chose, rather
 * than whatever `pg_trgm.similarity_threshold` happens to be set to on the
 * database — so the constant in `./search.ts` is the number a reader finds
 * and the number that applies. The two agree on an unconfigured PostgreSQL,
 * where the GUC is the same 0.3, and
 * `tests/integration/resident-search.test.ts` asserts that they still do
 * rather than trusting it; see `RESIDENT_NAME_SIMILARITY_THRESHOLD` for what
 * moving it means.
 */
function nameSimilar(normalizedName: string): SQL {
  return and(
    sql`${residents.normalizedName} % ${normalizedName}`,
    sql`${nameSimilarity(normalizedName)} >= ${RESIDENT_NAME_SIMILARITY_THRESHOLD}`,
  )!;
}

/**
 * Whether a term that looks like a mobile number reaches the column, for this
 * caller (§51, §21.3; #78).
 *
 * Asked here rather than taken from the boundary, exactly as §82's page-size
 * ceiling is re-applied below: which columns a term may reach is a property of
 * the query, so a later caller that reached `listResidents` by another road is
 * governed too (CODING_STANDARDS 1.6, 4.7). The permission is the one
 * `maySeeMobileNumber` reads for the payload — `./contact.ts` holds the single
 * spelling of it — because seeing a number and confirming one by search are
 * the same disclosure.
 */
function mobileNumberSearchable(context: ScopedRequestContext): boolean {
  return hasPermission(context, RESIDENT_CONTACT_PERMISSION);
}

/**
 * **§52's filters, as predicates the tenant's own predicate is narrowed by**
 * (#79).
 *
 * One function returning a list of conditions, every one of them `undefined`
 * when the corresponding parameter is absent, all of them handed to
 * `actorScoped` as further arguments. That shape is the whole safety argument
 * and it is structural rather than something to check: the tenant predicate
 * and the actor's barangay are applied by `actorScoped` *before* these and
 * cannot be removed by them, so a filter can only ever narrow the row set
 * (§52, §61, CODING_STANDARDS 1.2). A filter naming another municipality's
 * barangay is not a special case here and needs none — it passes the parse,
 * reaches the `WHERE`, and matches nothing, because the tenant predicate came
 * first (§15, §80).
 *
 * **Every predicate is sargable**, which is the requirement §83 and #80 put on
 * this function: each is a bare column compared against a bound parameter, so
 * the composite indexes beginning `municipality_id` can serve them. In
 * particular the age group is a *range over `date_of_birth`* and not a
 * function applied to it — see `residentAgeGroupFilter` — and the two date
 * ranges compare the timestamp columns against instants computed in
 * TypeScript rather than truncating the column in SQL.
 */
function residentFilters(
  context: ScopedRequestContext,
  query: ResidentListQuery,
  basis: ResidentClassificationBasis,
): (SQL | undefined)[] {
  return [
    residentBarangayFilter(context, query.barangayId),
    residentAgeGroupFilter(query, basis),
    query.sex === undefined ? undefined : eq(residents.sex, query.sex),
    query.civilStatus === undefined
      ? undefined
      : eq(residents.civilStatus, query.civilStatus),
    residentDayRange(residents.createdAt, query.registeredFrom, query.registeredTo),
    residentDayRange(residents.updatedAt, query.updatedFrom, query.updatedTo),
    residentLifecycle(query.status),
  ];
}

/**
 * §52's barangay filter — **for the actors it is a filter for** (#79).
 *
 * `undefined` for an actor whose scope already names one barangay, and that is
 * the acceptance criterion rather than an optimization: their row set stays
 * their barangay's whatever they put in the address. Not *empty* — a barangay
 * employee who follows a colleague's shared link carrying another barangay's
 * id is shown their own barangay's residents rather than a blank page they
 * would read as a fault (§52's "barangay users are automatically restricted to
 * their barangay").
 *
 * It would be safe either way, and saying so is the point: `actorScoped` has
 * already added `barangay_id = <the actor's>`, so intersecting it with another
 * barangay's id could only produce no rows. **Nothing about tenancy rests on
 * this branch** — it decides what an out-of-scope filter *reads* as, not what
 * it can reach. The screen matches it by offering no selector at all
 * (`ResidentFilters`), and the route refuses independently of the screen
 * either way (CODING_STANDARDS 1.6).
 */
function residentBarangayFilter(
  context: ScopedRequestContext,
  barangayId: string | undefined,
): SQL | undefined {
  if (context.scope.kind !== "MUNICIPALITY" || barangayId === undefined) {
    return undefined;
  }

  return eq(residents.barangayId, barangayId);
}

/**
 * §52's age group, as the range of dates of birth it covers on the day of the
 * request (#75, #79).
 *
 * **The arithmetic is `birthDateRangeForAgeGroup`'s and not this file's**,
 * which is what makes the filter and the classification on screen agree by
 * construction: both read §40's boundaries out of the same pure function,
 * against the same basis — the same thresholds and the same day (ADR-0020). A
 * second implementation of the boundary rule in SQL is exactly what that
 * export exists to prevent, and it would drift the first time §40's rule or a
 * municipality's threshold moved (#76).
 *
 * Two comparisons against the bare `date_of_birth` column, so §83's
 * `(municipality_id, date_of_birth)` index can serve them — the other reason
 * the group is translated into a range rather than classified per row. Either
 * end may be open: the minors have no earliest date of birth and the senior
 * citizens no latest, which `BirthDateRange`'s `null` says and the missing
 * comparison expresses.
 */
function residentAgeGroupFilter(
  query: ResidentListQuery,
  basis: ResidentClassificationBasis,
): SQL | undefined {
  if (query.ageGroup === undefined) {
    return undefined;
  }

  const range = birthDateRangeForAgeGroup(
    query.ageGroup,
    basis.thresholds,
    basis.asOf,
  );

  return and(
    range.from === null ? undefined : gte(residents.dateOfBirth, range.from),
    range.to === null ? undefined : lte(residents.dateOfBirth, range.to),
  );
}

/**
 * §52's registration and update dates: an inclusive range of calendar days
 * over a column of instants (#79).
 *
 * Written once for both columns, because "registered between" and "updated
 * between" are one rule read against two columns and two spellings of it would
 * eventually disagree about whether the closing day is included.
 *
 * The lower bound is `>= the opening day's midnight` and the upper is
 * `< the day after the closing day's midnight`. The asymmetry is what makes
 * both ends inclusive over an instant: a resident registered at 14:30 on the
 * closing day is inside the range a reader asked for, and `<=` against that
 * day's midnight would exclude them (see `nextCalendarDayStart`). Both bounds
 * are `Date` parameters and the column is bare, so §83's composite index over
 * it is usable.
 *
 * The days are read on the registry's own calendar rather than the server's,
 * which is the same decision §40's "today" is (§78, CODING_STANDARDS 8.1): a
 * process running in UTC must not answer "registered today" with yesterday's
 * registrations for the first eight hours of every Philippine day.
 */
function residentDayRange(
  column: PgColumn,
  from: string | undefined,
  to: string | undefined,
): SQL | undefined {
  return and(
    from === undefined ? undefined : gte(column, calendarDayStart(from)),
    to === undefined ? undefined : lt(column, nextCalendarDayStart(to)),
  );
}

/**
 * §52's "active or archived", which is §47's lifecycle and therefore also the
 * one filter that decides whether soft-deleted rows are in the answer at all
 * (#79) — and, since #91, the one place §44's merged records are excluded from
 * the registry.
 *
 * Three answers, and the absent filter is not the same as either choice:
 *
 * - **Absent** is the registry in circulation: `deleted_at is null`, and the
 *   states the registry circulates. It stays the default because it is what a
 *   person opening the registry means, and because a filter nobody set must not
 *   start disclosing archived records.
 * - **`ACTIVE`** is the status *and* the soft-delete exclusion. Both, because
 *   they are written together or not at all (§47, CODING_STANDARDS 4.5) and a
 *   row carrying one without the other is a repair job rather than an active
 *   resident.
 * - **`ARCHIVED`** is the status alone. §47's archived record *is* the
 *   soft-deleted one, so this is the one predicate in the module that
 *   deliberately reaches past `deleted_at` — a filter for archived residents
 *   that also excluded the soft-deleted would be a control that can never
 *   answer with anything. `org:resident:read` is what governs it; Phase 7 owns
 *   the archive and restore operations, and an actor who may read a resident
 *   may read that a resident was archived.
 *
 * **Why the absent arm needed `MERGED` saying out loud** (#91, §44). §47's
 * archived record is soft-deleted, so `deleted_at is null` removes it; §44's
 * *merged* one is deliberately not — the absorbed record stays whole and
 * traceable, with `deleted_at` still null — so that clause alone went on
 * counting, listing and searching a record a duplicate review had already
 * resolved into another. The exclusion is `residentInCirculation`'s, built from
 * the status column's own closed set rather than spelled `<> 'MERGED'` here, so
 * a fourth state added to the enum is a compile error in `@/db/schema` rather
 * than a state this arm silently admits.
 *
 * The two named arms need no such clause and deliberately do not carry one:
 * each names a circulating status by equality, and the line above is what keeps
 * that true — a filter value that stopped circulating would stop compiling.
 * Adding a redundant `not in ('MERGED')` beside `status = 'ACTIVE'` would be a
 * second, weaker spelling of the same guarantee and a clause the planner has to
 * carry.
 *
 * **The index moves with this function.** The absent arm is what §50's list
 * total is counted under, and
 * `residents_municipality_id_barangay_id_in_circulation_idx` is partial on
 * exactly this predicate — built by the same `residentInCirculation` call, so
 * the two match by construction and the planner can prove the clauses away and
 * answer the count from the index alone. A clause here the index's `WHERE`
 * does not cover leaves the index usable and stops it being index-*only*:
 * every entry it finds then needs a heap visit to test the clause, which the
 * planner prices above reading the table — so the count becomes #80's
 * sequential scan of the whole table again, with nothing in the gate failing.
 * `pnpm test:scale` and `docs/runbooks/scale-proof.md` are where that is
 * measured.
 *
 * **`findResident` still excludes the soft-deleted, and the asymmetry is
 * deliberate rather than an oversight.** This list can name an archived
 * resident; `/residents/<id>` answers one with §85's `NOT_FOUND`, because the
 * record's own page, its restoration and who may do it are Phase 7's. Reading
 * *that a record was archived* off a list is not the same disclosure as
 * reading the record, and until Phase 7 the set is empty anyway. §50's table
 * renders such a row's name without a link for that reason (`ResidentTable`),
 * so nothing on screen offers a page that is not there.
 *
 * Total over the contract's closed set, and the values are compared against
 * the column's own enum, so a state added to §52's filter that `resident_status`
 * does not hold is a compile error here.
 */
function residentLifecycle(
  /*
    §52's value set, narrowed to the states the registry circulates (#91).

    The intersection is the coupling and not decoration: `RESIDENT_LIST_STATUSES`
    is declared in `list-contract.ts`, which is the client-reachable half of
    this module and has no business importing the database schema, so the check
    that its values are ones the reads below actually answer with has to happen
    here. Adding `"MERGED"` to that tuple would drop it from this intersection
    and stop `residentFilters` compiling — rather than shipping a filter that is
    applied in SQL, matches exactly the rows the absent arm has just removed,
    and answers with an empty page nobody can explain from the address.
  */
  status: (ResidentListStatus & ResidentCirculatingStatus) | undefined,
): SQL | undefined {
  switch (status) {
    case undefined:
      return and(
        isNull(residents.deletedAt),
        residentInCirculation(residents.status),
      );
    case "ACTIVE":
      return and(eq(residents.status, "ACTIVE"), isNull(residents.deletedAt));
    case "ARCHIVED":
      return eq(residents.status, "ARCHIVED");
    default: {
      /*
        The switch is total or this does not compile. The return type admits
        `undefined` — an absent filter is a real answer here — so a state added
        to §52's value set would otherwise fall through it silently as "no
        lifecycle predicate at all", which is the whole registry including the
        soft-deleted. The `never` binding is what makes the omission an error
        instead, and the throw is what a value that reached here at runtime
        anyway gets: louder than returning a bare string into a `where`.
      */
      const unclassified: never = status;

      throw new Error(`unclassified resident lifecycle filter: ${String(unclassified)}`);
    }
  }
}

/**
 * One page of §50's table, and how many rows the query matched (§50, §82).
 *
 * The window is on the answer rather than left implicit, because it is the
 * window that was *used* and not necessarily the one that was asked for. Two
 * things can move it, and they are different: `residentListQuery` refuses a
 * page size above §82's ceiling and falls back to the ordinary page, so a
 * request through the route for a thousand rows is answered with twenty; and
 * the `Math.min` below clamps whatever reaches this function directly, which
 * is depth rather than the path the route takes. Either way the caller is told
 * what it was served, so a screen rendering "showing 21–40 of 137" from the
 * answer cannot end up describing a page nobody was given.
 */
export type ResidentPage = {
  readonly residents: readonly ResidentListRow[];
  /**
   * How many rows the query matched, not how many this page holds — counted
   * in the database beside the window rather than derived from the page,
   * because a page cannot know whether there is another one.
   */
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
};

/**
 * The tenant's residents, within the actor's scope, searched, ordered and
 * paged (§50, §51, §61, §82).
 *
 * **`actorScoped`, and nothing in `query` can widen it.** The tenant is the
 * hostname-resolved municipality and the barangay is the actor's own scope,
 * both applied here from the context rather than by a caller (§14, §22.1,
 * CODING_STANDARDS 1.1, 1.2) — and `ResidentListQuery` has no field naming
 * either, so there is no request-shaped way to reach another municipality's
 * residents or another barangay's. A barangay employee's page is their own
 * barangay's rows because of this predicate, not because anything was hidden
 * after the fact (§50.1's own words, §52).
 *
 * **Everything that shapes the answer happens in SQL**: the predicate, the
 * order and the window (CODING_STANDARDS 4.7). Nothing reads a municipality's
 * residents and slices them, which at §82's scale would be slow and would
 * also mean handing a process rows the caller is not entitled to hold.
 *
 * The predicate composes by construction — `actorScoped` is variadic and the
 * conditions below are just more arguments — which is the seam §51's search
 * was added at and the seam §52's filters were added at. Each is one more
 * `SQL` in that call, and none of them can remove the two that came first, so
 * a term and a filter compose and neither can widen the row set. **A filter
 * narrows a search rather than replacing it**, which is what that composition
 * means in practice: `?q=pena&ageGroup=SENIOR` is the senior citizens among
 * the residents matching "pena", ordered by relevance (#78, #79).
 *
 * **The search happens here or nowhere.** `residentMatching` is a `where`
 * condition and `relevance` an `order by` term, so a term narrows and orders
 * one page of rows in the database; nothing fetches a candidate set and picks
 * through it, which at §82's scale would be slow and would also mean handing a
 * process rows the caller is not entitled to hold (CODING_STANDARDS 4.7).
 * §52's filters are the same rule: `residentFilters` returns `where`
 * conditions, and nothing below reads a municipality's residents and picks the
 * seniors out of them.
 *
 * Which rows §47 has archived is `residentLifecycle`'s answer and no longer a
 * constant (#79). Absent the `status` filter it is the exclusion
 * `findResident` applies — `deleted_at is null` — so a reader who set no
 * filter sees the registry in circulation, exactly as they did before this
 * ticket.
 *
 * The count is its own query over the **same predicate** rather than a window
 * function beside the rows, and it runs concurrently with them. The shared
 * `where` is what makes the total the total the *search* matched, so paging
 * over a search behaves and the screen cannot report a page range against a
 * count of something else. It does not need the barangay join: the join exists
 * to name the barangay and to order by its name, and both are properties of a
 * row rather than of the set. It needs no `order by` either, which is why the
 * relevance term is on the row query alone.
 */
export async function listResidents(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: ResidentListQuery,
  /**
   * §40's thresholds and the day to read them against — the basis §52's
   * age-group filter is translated into a range of dates of birth by (#75,
   * #79).
   *
   * A parameter rather than something resolved here, and required rather than
   * optional, for the reason `ResidentClassificationBasis` gives: the caller
   * already resolves exactly one per request to classify the rows it renders,
   * and resolving a second one here would let the filter and the labels be
   * computed against different thresholds or, across midnight, different days
   * — a page whose senior citizen filter and senior citizen column disagreed.
   * One basis, used by the predicate and by the payload (ADR-0020).
   *
   * It is required even for a query with no age group because the alternative
   * is a caller deciding whether to resolve one, which is a decision that
   * would be got wrong exactly once.
   */
  basis: ResidentClassificationBasis,
): Promise<ResidentPage> {
  /*
    §51's term, read once and used twice — by the predicate and by the order.
    Once, because the classification is a guess about what the caller meant
    ("is this a phone number or a name?") and two readings of it could disagree
    about which column the answer came from and which column it was ordered by.

    `undefined` when there is no term, which is the whole registry: the address
    carries no `q`, or carried one this endpoint cannot use (see the contract).
  */
  const search =
    query.q === undefined
      ? undefined
      : parseResidentSearch(query.q, {
          mayMatchMobileNumber: mobileNumberSearchable(context),
        });
  const where = actorScoped(
    context,
    residents,
    // One more condition and nothing else, which is what makes "a term never
    // widens the row set" structural rather than something to check: the
    // tenant and the actor's barangay were applied before it and cannot be
    // removed by it (§52, §61, CODING_STANDARDS 1.2).
    search === undefined ? undefined : residentMatching(search),
    // §52's filters, likewise: further conditions and nothing else, so the
    // tenant and the actor's barangay survive every one of them (#79).
    ...residentFilters(context, query, basis),
  );
  // Re-applied rather than trusted from the boundary, as `listMunicipalityUsers`
  // re-applies it: §82's ceiling is a property of the query, not of the
  // request, so a caller that reached this function by another road is bounded
  // too (CODING_STANDARDS 4.7).
  const limit = Math.min(query.limit, MAX_RESIDENT_PAGE_SIZE);

  const [rows, [counted]] = await Promise.all([
    db
      .select(LIST_COLUMNS)
      .from(residents)
      // Inner, as `findResident`'s is, and for the same reason:
      // `residents.barangay_id` is `notNull` and references a barangay of the
      // same municipality, so a resident with no barangay is not a row this
      // table can hold.
      .innerJoin(barangays, eq(barangays.id, residents.barangayId))
      .where(where)
      .orderBy(...residentOrder(query, search))
      .limit(limit)
      .offset(query.offset),
    db.select({ total: count() }).from(residents).where(where),
  ]);

  return {
    residents: rows,
    total: Number(counted?.total ?? 0),
    limit,
    offset: query.offset,
  };
}

/**
 * The next resident code for this municipality, taken inside the caller's
 * transaction (ADR-0003, ADR-0019, #73).
 *
 * The whole of the gaplessness guarantee is in the three statements below, and
 * each of them is load-bearing.
 *
 * The **insert** creates the municipality's counter the first time anybody
 * registers there, so nothing has to have provisioned one. `onConflictDoNothing`
 * rather than a read-then-insert, because two first registrations racing would
 * otherwise both read "absent" and one would fail on the primary key; here the
 * loser simply waits for the winner's row and does nothing.
 *
 * The **`SELECT … FOR UPDATE`** takes the row's write lock. That is what makes
 * two concurrent registrations in one municipality get two *consecutive* codes
 * rather than the same one: under READ COMMITTED both would otherwise read the
 * same `next_value`, and the second insert would die on
 * `UNIQUE(municipality_id, resident_code)` — a refusal a clerk did nothing to
 * deserve. The second transaction blocks here instead, and proceeds the moment
 * the first commits.
 *
 * The **update** advances the counter, and it advances it inside the caller's
 * transaction — which is why this is a table rather than a Postgres sequence.
 * `nextval` survives a rollback by design, so a registration that failed its
 * constraint or its audit write would leave a number nobody holds. This one
 * rolls back with everything else, and the next registration takes the code
 * the failed one had.
 *
 * It must be called inside a transaction; outside one every statement commits
 * on its own and the lock is released before the insert that uses the number.
 * Nothing outside `./registration.ts` calls it, and that is enforced by the
 * module's barrel exporting the mutation rather than this.
 */
export async function allocateResidentCode(
  context: TenantRequestContext,
  tx: SchemaDatabase,
): Promise<string> {
  await tx
    .insert(residentCodeCounters)
    .values({ municipalityId: context.municipalityId })
    .onConflictDoNothing();

  const [counter] = await tx
    .select({ nextValue: residentCodeCounters.nextValue })
    .from(residentCodeCounters)
    .where(tenantOwned(context, residentCodeCounters))
    .limit(1)
    .for("update");

  // The insert above either created this row or waited for the transaction
  // that did and then conflicted, so the select finds it — under READ
  // COMMITTED, which is Postgres's default and the isolation level this
  // application runs at. The dependence is real and worth naming: at
  // REPEATABLE READ the select would read the transaction's original snapshot,
  // in which a concurrently-committed counter row does not exist, and this
  // would be a 500 rather than a wait. If a later phase raises the isolation
  // level, this is the code that has to change.
  const value = counter!.nextValue;

  await tx
    .update(residentCodeCounters)
    .set({ nextValue: value + 1 })
    .where(tenantOwned(context, residentCodeCounters));

  return formatResidentCode(value);
}

/**
 * Files a resident in the actor's own barangay (§39, §45).
 *
 * `municipalityId` and `barangayId` are written here from the resolved context
 * and are not in `input`, which has no such fields: this is the only place
 * either column is set, so a resident cannot be filed against a municipality
 * the caller is not on the hostname of, nor against a barangay that is not the
 * one their scope names (§14, §22.1, CODING_STANDARDS 1.1).
 *
 * The normalized columns are computed here rather than accepted, for the same
 * reason: they are what §51's search and §42's detection read, so a caller who
 * could supply them could make a record findable as somebody else — or
 * unfindable altogether (ADR-0007).
 *
 * `createdBy` and `updatedBy` are the mirrored actor (§16.2). Null only where
 * there is no mirror row to point at, which a tenant request does not have
 * (session resolution refuses one before this is reached); the column stays
 * nullable because §46's history has to survive the actor's row going away.
 *
 * `status` and `citizenship` are left to the column defaults — a new resident
 * is `ACTIVE` and Filipino unless the form said otherwise, and a default
 * written twice is one that eventually disagrees with itself.
 */
export async function insertResident(
  context: BarangayScopedRequestContext,
  tx: SchemaDatabase,
  input: RegisterResidentInput,
  residentCode: string,
): Promise<ResidentRecord> {
  const [inserted] = await tx
    .insert(residents)
    .values({
      ...input,
      citizenship: input.citizenship ?? undefined,
      municipalityId: context.municipalityId,
      barangayId: context.scope.barangayId,
      residentCode,
      normalizedName: normalizeResidentName(input),
      normalizedPhone: normalizePhone(input.mobileNumber),
      createdBy: context.actorId,
      updatedBy: context.actorId,
    })
    .returning({ id: residents.id });

  // A returning insert of one row returns one row.
  const created = await findResident(context, tx, inserted!.id);

  // Read back through the scoped read, so the record the caller is handed is
  // the record that same caller could fetch by id a moment later — including
  // the barangay name, which is the join's. The row was just written inside
  // this transaction under this context's own predicate, so it is there.
  return created!;
}

/**
 * Applies a patch to one of the tenant's residents, within the actor's scope
 * (§39, §46; #74).
 *
 * `current` is the row the caller locked, and it is a parameter rather than a
 * read taken here for two reasons: the merge below needs the pre-edit values
 * to renormalize from, and the caller needs them anyway to build §46's diff.
 * Passing it also states the precondition — this runs inside the transaction
 * that holds that row's lock.
 *
 * **`residentCode`, `municipalityId` and `barangayId` are not in `patch` and
 * are not set here.** The contract has no key for any of them, so there is
 * nothing to strip and nothing to ignore: the code is immutable after
 * allocation (ADR-0003) and the other two are the resolved tenant and the
 * record's own barangay (§14, §22.1, CODING_STANDARDS 1.1). A record cannot be
 * moved to another municipality or another barangay through this surface,
 * because the surface has no such move in it. `status` and `deletedAt` are
 * absent for a different reason: §47's archival is Phase 7's, and an edit is
 * not the place a resident becomes `ARCHIVED`.
 *
 * The normalized columns are rewritten from the *merged* record rather than
 * from the patch, and only when the fields behind them moved. A patch that
 * corrects a surname must renormalize the whole name — the columns store
 * sorted tokens of all four identity fields, so recomputing from the patch
 * alone would drop the three it did not mention (ADR-0007). A patch that
 * mentions neither the name nor the number leaves both columns untouched,
 * which keeps the write honest: `changed_fields` in §46's trail then names
 * what actually changed.
 *
 * The predicate is `actorScoped`, so the `update` reaches exactly the rows the
 * lock reached: an id from another municipality, or from a barangay this actor
 * does not reach, matches nothing here as it matched nothing there (§61,
 * §79, CODING_STANDARDS 1.2, 7.2).
 */
export async function updateResident(
  context: ScopedRequestContext,
  tx: SchemaDatabase,
  current: ResidentRecord,
  patch: UpdateResidentInput,
): Promise<ResidentRecord> {
  // Lifted out of the spread rather than overwritten after it, because the
  // column is `notNull` and the contract's own `null` — a clerk clearing the
  // input — would otherwise be a constraint violation and a 500. An untouched
  // input is `undefined` and leaves the column alone; a cleared one restores
  // the default the registration would have written, which is what the form
  // says happens (§39).
  const { citizenship, ...patched } = patch;

  await tx
    .update(residents)
    .set({
      ...patched,
      ...(citizenship === undefined
        ? {}
        : { citizenship: citizenship ?? DEFAULT_CITIZENSHIP }),
      ...renormalized(current, patch),
      // `updated_at` is not set here: the column carries `$onUpdate`, so
      // Drizzle stamps it on every update statement, and setting it again
      // would be a second answer to when the row last moved. `updated_by`
      // has no such default and is the actor's, which is why only one of the
      // pair is written (§39's system data).
      updatedBy: context.actorId,
    })
    .where(
      actorScoped(
        context,
        residents,
        eq(residents.id, current.id),
        // The lock's predicate, written out again rather than narrowed to the
        // id: the update must reach exactly the row the lock reached and no
        // other, and a predicate that agreed only by argument is the one that
        // stops agreeing when Phase 7 gives `deleted_at` a second writer
        // (§47, §61, CODING_STANDARDS 1.2).
        isNull(residents.deletedAt),
      ),
    );

  // Read back through the scoped read, so the caller is handed the record that
  // same caller could fetch by id a moment later — including the barangay
  // name, which is the join's. The row was just updated inside this
  // transaction under this context's own predicate, so it is there.
  const updated = await findResident(context, tx, current.id);

  return updated!;
}

/**
 * ADR-0007's columns for the merged record, or nothing when the patch left the
 * fields behind them alone.
 *
 * Two independent questions, deliberately not one: a patch that corrects a
 * street touches neither, a patch that corrects a surname rewrites only the
 * name, and a patch that clears a mobile number rewrites only the phone.
 *
 * Recomputing both unconditionally would produce the same values — the inputs
 * did not move — so this is not a correctness rule but a statement of one:
 * the columns are written when and only when what they are derived from
 * changes, which is what makes "the normalization follows the correction"
 * checkable rather than incidental (ADR-0007).
 */
function renormalized(
  current: ResidentRecord,
  patch: UpdateResidentInput,
): { normalizedName?: string; normalizedPhone?: string | null } {
  const nameChanged = RESIDENT_NAME_FIELDS.some((field) => patch[field] !== undefined);

  return {
    ...(nameChanged
      ? { normalizedName: normalizeResidentName({ ...current, ...patch }) }
      : {}),
    ...(patch.mobileNumber === undefined
      ? {}
      : { normalizedPhone: normalizePhone(patch.mobileNumber) }),
  };
}
