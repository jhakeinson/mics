import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  isNotNull,
  isNull,
  lt,
  lte,
  or,
  // The class as a value as well as a type: `cursorCondition` asks whether an
  // order term is a bare column or a computed expression, and `instanceof` is
  // how drizzle itself tells those apart (#131).
  SQL,
  sql,
} from "drizzle-orm";
import { alias, type PgColumn, type SelectedFields } from "drizzle-orm/pg-core";

import type { SchemaDatabase } from "@/db/client";
import {
  DEFAULT_CITIZENSHIP,
  barangays,
  residentAddressText,
  residentActive,
  residentCodeCounters,
  residentInCirculation,
  residents,
  users,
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
  type BirthDateRange,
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
  /**
   * §47's archival, as **one nullable fact rather than three columns** (#97).
   *
   * `deleted_at`, `deleted_by` and `deletion_reason` are written together or
   * not at all (CODING_STANDARDS 4.5), and a type with three independent
   * nullable fields would be a type in which two of them can disagree — a
   * record archived by nobody, or a reason attached to a record in
   * circulation. Grouped, "is this record archived" is one check and "who,
   * when and why" is what the group holds, which is exactly what §47 says the
   * columns mean.
   *
   * `null` is the registry in circulation, and is what every read answered
   * before this ticket, because `findResident` excluded the soft-deleted
   * altogether.
   */
  archived: ResidentArchival | null;
  /**
   * §44's merge, as the record this one was absorbed into (#96, ADR-0006).
   *
   * `null` for every record the registry circulates and for every archived
   * one. Set exactly when `status` is `MERGED` — the column's own check
   * constraint holds the two together — and it is what turns a withdrawn
   * record's id into an answer rather than a 404: `findResidentOrSurvivor`
   * follows it, the resident's page redirects along it, and the API answers
   * with the record at the end of it (§53).
   *
   * An id and not the survivor's record, deliberately. Reading the survivor is
   * a second scoped query with a second answer — it may be outside this
   * actor's reach — so it belongs to the caller that needs it rather than to
   * every read of every resident.
   */
  mergedIntoId: string | null;
};

/**
 * Who removed a record from circulation, when, and why (§47; #97).
 *
 * `by` is the archiver's **Clerk user id** and not the mirror row's uuid. The
 * mirror carries no name (§16.2's users table is a membership and a scope, not
 * a profile), so the Clerk id is the identifier this platform has for a person
 * — the same one §56's roster prints — and a uuid nobody can look anybody up
 * by would answer "by whom" with a value that cannot be acted on. `null` when
 * the archiver's membership has since gone away, which `deleted_by`'s
 * `set null` makes reachable and §46's trail still holds the detail of.
 *
 * `reason` is nullable because the column is, not because an archive may omit
 * one: `archiveResidentInput` refuses a blank one at the boundary and
 * `archiveResident` is the only writer. The nullability is what a `text`
 * column that predates the operation looks like from here.
 */
export type ResidentArchival = {
  at: Date;
  by: string | null;
  reason: string | null;
};

/**
 * The mirror row `residents.deleted_by` points at, aliased because this query
 * is about a resident and the table it joins is about the actor who archived
 * them — an unaliased `users` here would read as the resident's own.
 */
const archivedBy = alias(users, "archived_by");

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
  /*
    §47's three columns, flat here and grouped on the way out
    (`residentRecord`). The archiver is the *Clerk* id from the joined mirror
    row rather than `residents.deleted_by`, for the reason `ResidentArchival`
    gives: the mirror holds no name, so the id §56's roster prints is the
    identifier "by whom" can honestly answer with.
  */
  deletedAt: residents.deletedAt,
  deletedBy: archivedBy.clerkUserId,
  deletionReason: residents.deletionReason,
  mergedIntoId: residents.mergedIntoId,
};

/** `RECORD_COLUMNS` as the driver returns it: §47's three columns flat. */
type ResidentRow = Omit<ResidentRecord, "archived"> & {
  deletedAt: Date | null;
  deletedBy: string | null;
  deletionReason: string | null;
};

/**
 * One row as the module's own record: §47's three columns collapsed into the
 * single fact they are (#97).
 *
 * `deleted_at` is the discriminator and not `status`. The two agree — they are
 * written together (CODING_STANDARDS 4.5) — but `deleted_at` is the column the
 * lifecycle predicate and §47 are defined over, and reading the group off
 * `status` instead would make a `MERGED` record that Phase 7's other tickets
 * write look archived here.
 */
function residentRecord(row: ResidentRow): ResidentRecord {
  const { deletedAt, deletedBy, deletionReason, ...record } = row;

  return {
    ...record,
    archived:
      deletedAt === null
        ? null
        : { at: deletedAt, by: deletedBy, reason: deletionReason },
  };
}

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
 * **Soft-deleted rows are included, and #79's recorded asymmetry is what that
 * closes** (#97). This read excluded them until Phase 7, because §52's status
 * filter could name an archived resident in a list while their own page
 * answered §85's `NOT_FOUND` — a table of names that all led to a 404. The
 * reasoning #79 recorded still holds and is what makes this a decision rather
 * than a relaxation: reading *that* a record was archived off a list is a
 * smaller disclosure than reading the record, so the record's page opens to
 * **exactly the readers who could already list it** and to nobody else. The
 * predicate here is `actorScoped` and nothing was removed from it — the
 * municipality and the actor's barangay still decide which rows exist for this
 * caller (§15, §61, CODING_STANDARDS 1.2).
 *
 * What an archived record is *not* is editable, and that is not enforced here:
 * a lifecycle refusal belongs to the operation, so `editResident`,
 * `archiveResident` and `restoreResident` each read `archived` off the locked
 * record and refuse for their own reason (§47). A predicate here would have
 * made all three refusals indistinguishable from "no such resident", which is
 * the wrong answer for a record the same caller is looking at.
 *
 * The barangay join is inner, which costs nothing and states something:
 * `residents.barangay_id` is `notNull` and references a row of the same
 * municipality, so a resident with no barangay is not a row this table can
 * hold. The archiver join is *left* for the opposite reason: almost no row has
 * one, and `deleted_by` is `set null`, so an inner join would hide every
 * record in circulation and every record whose archiver has since left.
 */
export async function findResident(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  id: string,
): Promise<ResidentRecord | null> {
  const [row] = await residentById(context, db, id);

  return row === undefined ? null : residentRecord(row);
}

/**
 * How far a chain of merges is followed before the registry calls it broken.
 *
 * Generous rather than tight: a resident consolidated and then consolidated
 * again is ordinary — three records of one person arriving over five years is
 * exactly what §44 exists for — and each step is one indexed lookup by primary
 * key. What the bound is actually for is the state the schema says cannot
 * exist: a cycle. A `MERGED` record can never return to `ACTIVE` (§47's
 * restore requires a soft-deleted row and a merged one is not), and a merge
 * refuses a survivor that is not in circulation, so the chain always advances
 * to a record merged later than the last. The constraint is the argument; this
 * is what happens if the argument is ever wrong.
 */
const MAX_RESIDENT_MERGE_DEPTH = 16;

/**
 * The record a resident id resolves to today: itself, or the record it was
 * merged into (§44, §53; ADR-0006; #96).
 *
 * **This is what "nothing is destroyed" means at the read boundary.** §44's
 * merge withdraws the absorbed record from the registry's lists, counts,
 * searches and reports (`residentInCirculation`) but keeps the row whole, so
 * an old resident code on a form, an audit entry from last year or a
 * colleague's bookmark still names a real row. Answering §85's `NOT_FOUND` for
 * it would be the registry losing history when it tidies itself, which is
 * precisely the outcome ADR-0006 chose against. Following the pointer instead
 * is the contract: the resident's page redirects to the survivor and the API
 * answers with the survivor.
 *
 * **The chain is followed, not the first hop.** A record merged into one that
 * was later merged again has to resolve to the record in circulation today,
 * because the whole promise is that an old id keeps pointing at the person it
 * was always about — and one hop would point it at another withdrawn record.
 *
 * **Every hop is `findResident`, so every hop is scoped.** The survivor of a
 * cross-barangay merge can be a record this actor may not read, and a chain
 * that walked past the scope predicate would be §22.1 undone by a pointer. It
 * answers `null` there — the same `null` an id naming nothing gets, and
 * indistinguishable from it, which is what §79 and CODING_STANDARDS 7.2 ask:
 * a refusal must not tell a caller that the record exists somewhere they
 * cannot see. The cost is real and is the right one: a barangay employee
 * following an old code into another barangay's surviving record is told the
 * same thing they are told about every record that is not theirs.
 *
 * A caller that needs to know *whether* it followed anything compares the
 * answer's id with the id it asked about, which is what the route and the page
 * do — there is no second flag for it to disagree with.
 */
export async function findResidentOrSurvivor(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  id: string,
): Promise<ResidentRecord | null> {
  let resident = await findResident(context, db, id);

  for (let followed = 0; resident?.mergedIntoId != null; followed += 1) {
    if (followed >= MAX_RESIDENT_MERGE_DEPTH) {
      // Not an `AppError`: the caller did nothing wrong and there is no
      // contract failure to report, so it is §85's `INTERNAL_ERROR` — and it
      // is loud, because a chain this long is a cycle the schema is supposed
      // to have made unreachable.
      throw new Error(
        `Resident ${id} resolves through more than ${MAX_RESIDENT_MERGE_DEPTH} merges`,
      );
    }

    resident = await findResident(context, db, resident.mergedIntoId);
  }

  return resident;
}

/**
 * The same resident, with the row's write lock held until the caller's
 * transaction ends (#74).
 *
 * `findResident`'s query and not a second one, so the scope predicate and the
 * projection cannot drift between the read a caller browses with and the read
 * a mutation is computed from — including §47's `archived`, which is what each
 * of the three mutations below reads to decide whether the record is in a
 * state its own operation applies to (#97). What differs is the lock, and it
 * is what makes a patch safe to compute in application code:
 * `normalized_name` is derived from four columns, so an edit reads the record,
 * merges its patch over it and writes the normalization of the result. Two
 * concurrent edits to *different* name parts would otherwise both read the
 * pre-edit row under READ COMMITTED and the second would write a normalization
 * that never saw the first — leaving a resident whose page is correct and
 * whose §51 search value is a name nobody has. Serialising the pair here costs
 * one lock on one row already about to be updated.
 *
 * `of: residents` is not a detail, and it does two things. Without it the lock
 * covers every table in the statement, and the joins mean that includes the
 * `barangays` row — so an edit would block barangay administration for the
 * length of its transaction, and two edits in one barangay would serialise on
 * the barangay rather than on the resident. It is also what keeps the archiver
 * join legal: PostgreSQL refuses `FOR UPDATE` against the nullable side of an
 * outer join, and naming the table to lock means the left-joined mirror row is
 * never one of them (#97).
 *
 * It must be called inside a transaction; outside one the statement commits on
 * its own and the lock is released before the update that depends on it.
 * Nothing outside `./editing.ts` and `./archival.ts` calls it, and the
 * module's barrel exports the mutations rather than this.
 */
export async function lockResident(
  context: ScopedRequestContext,
  tx: SchemaDatabase,
  id: string,
): Promise<ResidentRecord | null> {
  const [row] = await residentById(context, tx, id).for("update", { of: residents });

  return row === undefined ? null : residentRecord(row);
}

/**
 * The one scoped lookup by id, shared by the plain read and the locked one.
 *
 * No lifecycle condition: which rows this caller may reach is the scope's
 * answer and the whole of it, and whether an archived record is a legal
 * *subject* of an operation is that operation's (see `findResident`).
 */
function residentById(context: ScopedRequestContext, db: SchemaDatabase, id: string) {
  return db
    .select(RECORD_COLUMNS)
    .from(residents)
    .innerJoin(barangays, eq(barangays.id, residents.barangayId))
    // The tenant predicate on the joined side as well as on the resident's,
    // although `deleted_by` can only name a member of the record's own
    // municipality: a join condition is a query over a tenant-owned table, and
    // one written without it is the one that leaks the day the column gains a
    // second writer (§61, CODING_STANDARDS 1.2).
    .leftJoin(
      archivedBy,
      and(
        eq(archivedBy.id, residents.deletedBy),
        eq(archivedBy.municipalityId, residents.municipalityId),
      ),
    )
    .where(actorScoped(context, residents, eq(residents.id, id)))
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
  readonly columns: readonly ResidentOrderColumn[];
  readonly inverted?: boolean;
};

/**
 * One column an order is over, paired with the field of the answered row that
 * carries its value (#131).
 *
 * The pairing is what makes a *cursor* possible without a second description
 * of the order. §54's streamed export resumes each page from the last row it
 * yielded, so every term of the `ORDER BY` needs a value **in the row** to
 * resume from — and the obvious way to arrange that is a second table mapping
 * sort keys to row fields, which is the same order written twice and drifts
 * the first time a sort key changes column. Here there is one declaration: a
 * key that moved moved for both readers at once.
 *
 * `keyof ResidentListRow` rather than `string`, so a key naming a field §50's
 * row does not carry is a compile error — rather than a cursor that resumes
 * from `undefined`, compares against null, and quietly re-reads the registry
 * from the beginning on every page.
 */
type ResidentOrderColumn = {
  readonly column: PgColumn;
  readonly key: keyof ResidentListRow;
};

/**
 * §50's sortable columns, mapped to the order each one is. Total over the
 * contract's closed set, so a key added there is a compile error here rather
 * than a silent fallback to whatever order the database returned.
 *
 * **Every column named here is `notNull`**, and the cursor below depends on
 * it: a keyset comparison over a nullable column needs to know which end
 * `NULLS FIRST` put them at, and nothing here has to. `last_name`,
 * `first_name`, `date_of_birth`, `sex`, `status` and `barangays.name` are all
 * declared not-null in `@/db/schema`; `middle_name` and `suffix` are nullable
 * and are deliberately not sort keys.
 */
const RESIDENT_ORDERINGS: Readonly<Record<ResidentSort, ResidentOrdering>> = {
  name: {
    columns: [
      { column: residents.lastName, key: "lastName" },
      { column: residents.firstName, key: "firstName" },
    ],
  },
  dateOfBirth: { columns: [{ column: residents.dateOfBirth, key: "dateOfBirth" }] },
  age: {
    columns: [{ column: residents.dateOfBirth, key: "dateOfBirth" }],
    inverted: true,
  },
  sex: { columns: [{ column: residents.sex, key: "sex" }] },
  barangay: { columns: [{ column: barangays.name, key: "barangayName" }] },
  status: { columns: [{ column: residents.status, key: "status" }] },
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
const RESIDENT_TIEBREAK: readonly ResidentOrderTerm[] = [
  { expression: residents.lastName, direction: "asc", key: "lastName" },
  { expression: residents.firstName, direction: "asc", key: "firstName" },
  { expression: residents.id, direction: "asc", key: "id" },
];

/**
 * The field a relevance term's value is read back under (#131).
 *
 * §51's relevance is not a stored column — it is `similarity(normalized_name,
 * <term>)`, computed per row — so a cursor that resumes from it has to have
 * *selected* it. This is the name it is selected under, and it is deliberately
 * not a field of `ResidentListRow`: nothing outside this file's paging reads
 * it, and the streamed export strips it back off before it yields a row, so a
 * relevance score cannot reach a payload or a CSV cell.
 */
const RELEVANCE_KEY = "relevance";

/**
 * One term of an `ORDER BY`, in the form a cursor can also be built from
 * (#131).
 *
 * Three facts, and all three are needed twice. The **expression** is what the
 * order sorts on and what the cursor compares against. The **direction**
 * decides `asc`/`desc` in the one and `>`/`<` in the other. The **key** is
 * where the value comes from in the row the cursor resumes after.
 *
 * Keeping them together is what makes "the streamed export is the list's rows
 * in the list's order" structural. A keyset predicate written separately from
 * the `ORDER BY` it resumes is the classic way to produce an export that skips
 * a page under one sort and repeats one under another — silently, because
 * every row in it is a real row the filters admit.
 *
 * `expression` is a `PgColumn` for every §50 sort key and an `SQL` only for
 * §51's relevance; `cursorCondition` is the one place that tells them apart,
 * and it does so because a column can be compared through drizzle's own
 * operators (which bind the value through the column's type) and an expression
 * has to say what it is comparing against.
 */
type ResidentOrderTerm = {
  readonly expression: PgColumn | SQL;
  readonly direction: "asc" | "desc";
  readonly key: keyof ResidentListRow | typeof RELEVANCE_KEY;
};

/** The terms as drizzle's `orderBy` takes them. The one place a direction
 * becomes an `asc`/`desc`, so the cursor's `>`/`<` below cannot be derived
 * from a different reading of it. */
function residentOrderBy(terms: readonly ResidentOrderTerm[]): SQL[] {
  return terms.map((term) =>
    term.direction === "asc" ? asc(term.expression) : desc(term.expression),
  );
}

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
function residentOrderTerms(
  query: ResidentListQuery,
  search: ResidentSearch | undefined,
): readonly ResidentOrderTerm[] {
  if (search !== undefined) {
    return [...relevance(search), ...RESIDENT_TIEBREAK];
  }

  const { columns, inverted = false } = RESIDENT_ORDERINGS[query.sort];
  const ascending = (query.direction === "asc") !== inverted;
  const direction = ascending ? ("asc" as const) : ("desc" as const);

  return [
    ...columns.map(({ column, key }) => ({ expression: column, direction, key })),
    // The id ascending whichever way the key runs, exactly as before: it is
    // the tiebreak that makes the order *total*, not part of the reader's
    // chosen direction. It is also what makes the order a valid keyset — the
    // cursor's last term is unique, so "everything after this row" names a
    // single boundary rather than a set of them (#131).
    { expression: residents.id, direction: "asc" as const, key: "id" as const },
  ];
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
function relevance(search: ResidentSearch): ResidentOrderTerm[] {
  return search.kind === "TEXT"
    ? [
        {
          expression: nameSimilarity(search.normalizedName),
          direction: "desc",
          key: RELEVANCE_KEY,
        },
      ]
    : [];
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
     * `mobileNumberPermitted`.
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
 * Whether this caller may reach the mobile number at all (§51, §54, §21.3;
 * #78, #128).
 *
 * Named for the grant rather than for either use, because it decides two: §51's
 * term reaches the column only for a caller who holds it (`listResidents`), and
 * §54's export selects the column only for the same caller
 * (`streamResidentExport`) — a reader without it is answered a literal `null`
 * and the number never
 * leaves the database. One predicate, because seeing a number and confirming
 * one by search are the same disclosure; a name saying only "searchable" would
 * read as a search-only rule at the call site where it decides what is
 * disclosed.
 *
 * Asked here rather than taken from the boundary, exactly as §82's page-size
 * ceiling is re-applied below: which columns a term may reach is a property of
 * the query, so a later caller that reached `listResidents` by another road is
 * governed too (CODING_STANDARDS 1.6, 4.7). The permission is the one
 * `maySeeMobileNumber` reads for the payload — `./contact.ts` holds the single
 * spelling of it — because seeing a number and confirming one by search are
 * the same disclosure.
 */
function mobileNumberPermitted(context: ScopedRequestContext): boolean {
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
 * The translation from a range to SQL is `residentsBornWithin`'s, below, for
 * the reason the boundary arithmetic is `birthDateRangeForAgeGroup`'s: §48's
 * age-group figures ask the same question of the same column, and a second
 * reading of an open end would be a figure and the list it links to disagreeing
 * about which residents a group holds (#117).
 */
function residentAgeGroupFilter(
  query: ResidentListQuery,
  basis: ResidentClassificationBasis,
): SQL | undefined {
  if (query.ageGroup === undefined) {
    return undefined;
  }

  return residentsBornWithin(
    birthDateRangeForAgeGroup(query.ageGroup, basis.thresholds, basis.asOf),
  );
}

/**
 * A range of dates of birth as a condition on the column (#79, #117).
 *
 * Two comparisons against the bare `date_of_birth`, so §83's
 * `(municipality_id, date_of_birth)` index can serve them — which is the whole
 * reason §40's groups are translated into ranges rather than classified per
 * row, and what keeps `age(date_of_birth)` out of the registry's SQL.
 *
 * **Exported because two callers ask it, and one reading is the point.** §52's
 * age-group filter above and §48's age-group figures
 * (`countResidentsByAgeGroup` in `@/modules/dashboard`) are one question asked
 * of a page and of a count; composing this fragment is what makes the figure
 * and the list it opens unable to disagree, exactly as composing
 * `residentsInCirculation` does for §47's lifecycle.
 *
 * Either end may be open — the minors have no earliest date of birth and the
 * senior citizens no latest — which `BirthDateRange`'s `null` says and the
 * missing comparison expresses. A range open at *both* ends is every date of
 * birth and therefore no condition at all, which is what `undefined` means to
 * `and()` and to a `where`; §40's three groups never produce one, and a caller
 * that needs a condition rather than a filter has to say what it wants of that
 * case rather than assume it away.
 *
 * `from` after `to` is a legitimate range meaning "no dates of birth at all" —
 * the adult range of an overlapping pair of thresholds — and the two
 * comparisons are then unsatisfiable, which is the answer `classifyAge` gives.
 */
export function residentsBornWithin(range: BirthDateRange): SQL | undefined {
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
 * Exported for the reason `residentsInCirculation` is (#120): §48's activity
 * figures count the registrations and the edits inside a window and link that
 * count at this list over the same window, so the aggregate and the list have
 * to read the two days identically — including whether the closing day is in.
 * A second spelling in the dashboard's repository would be the one that wrote
 * `<=` against the closing midnight and quietly lost everybody edited after
 * breakfast.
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
export function residentDayRange(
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
 * **The population the registry counts** — §47's lifecycle with nothing
 * filtered on top of it: the rows that are in circulation and not soft-deleted
 * (#116).
 *
 * Exported because it is the one predicate the registry and the figures *about*
 * the registry have to agree on. §48's dashboard counts a municipality's
 * residents and links that count at §50's list; if the two spelled the
 * exclusion separately, a figure and the page it opens could disagree about how
 * many people live in the municipality, and neither would be wrong on its own
 * terms. So the count composes this and `actorScoped`, exactly as the list's
 * own total does below (`src/modules/dashboard/repository.ts`).
 *
 * It is `residentLifecycle`'s absent-filter arm rather than a second reading of
 * it, which is what makes that agreement structural: a state reclassified in
 * `RESIDENT_STATUS_IN_CIRCULATION` moves the list and every figure at once.
 *
 * The fragment is also the one
 * `residents_municipality_id_barangay_id_in_circulation_idx` is partial on
 * (#81), and `tests/unit/resident-circulation.test.ts` holds the two to the
 * same text — so the count reaches that index rather than the sequential scan
 * #80 found.
 */
export function residentsInCirculation(): SQL {
  // `and()` is only undefined when every argument is; neither of these is.
  return and(isNull(residents.deletedAt), residentInCirculation(residents.status))!;
}

/**
 * **The records §47 has withdrawn** — the other half of the registry's
 * lifecycle, and the one §52 offers as a filter (#121).
 *
 * Exported for `residentsInCirculation`'s reason and no other: §48's
 * archived-records figure counts this set and links at the list filtered to it,
 * so the count and the page it opens have to be one predicate read from two
 * files rather than two spellings that agree today.
 *
 * **The status alone, with no `deleted_at is null` beside it** — deliberate,
 * and the one predicate in this module that reaches past that column. §47's
 * archive *is* the soft delete — `markResidentArchived` writes the status and
 * the timestamp in one transaction (CODING_STANDARDS 4.5) — so a predicate that
 * excluded the soft-deleted here would be a filter that can never match
 * anything. `residentLifecycle`'s `ARCHIVED` arm says the same at greater
 * length and is now this function, so the two cannot drift.
 *
 * Not the complement of `residentsInCirculation`: §44's `MERGED` records are
 * out of circulation and are not archived, and a municipality's figures should
 * not report a consolidated record as one somebody filed away.
 *
 * `residents_municipality_id_status_idx` is what answers a count over it.
 */
export function residentsArchived(): SQL {
  return eq(residents.status, "ARCHIVED");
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
 *   may read that a resident was archived. Since #121 it is
 *   `residentsArchived` above rather than a condition written here, for the
 *   reason the absent arm became `residentsInCirculation` in #116: §48 counts
 *   this set and links at the list filtered to it, so the figure and the page
 *   it opens must be the same predicate rather than two spellings of it.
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
 * **The ACTIVE arm has an index of its own now, and it is not this module's**
 * (#125). `residents_municipality_id_id_barangay_id_active_idx` was added for
 * §48's duplicates card, whose `pairInCirculation` asks the same question, and
 * it is partial on exactly that arm's two clauses — so §52's status filter
 * narrowed to ACTIVE is answered from it rather than by the sequential scan of
 * the whole table it was before. That index is built from `residentActive`
 * and so is the arm, for the reason above: two spellings that agree today are
 * how the proof stops being provable later.
 *
 * **`findResident` no longer excludes the soft-deleted, and #97 is where the
 * asymmetry #79 recorded was closed.** It was deliberate rather than an
 * oversight: this list could name an archived resident while
 * `/residents/<id>` answered one with §85's `NOT_FOUND`, because the record's
 * own page, its restoration and who may do it were Phase 7's. The reasoning
 * still stands and is what bounded the change — reading *that a record was
 * archived* off a list is a smaller disclosure than reading the record, so the
 * page opens to exactly the readers who could already list it and to nobody
 * wider. §50's table links such a row's name again for that reason
 * (`ResidentTable`).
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
      return residentsInCirculation();
    case "ACTIVE":
      /*
        `residentActive` and not `eq(residents.status, "ACTIVE")`, for the
        reason that function exists (#91, #125). This arm is word for word
        `residents_municipality_id_id_barangay_id_active_idx`'s predicate —
        #125 added that index for §48's duplicates card and found this filter
        served by it too, which is why the index has two documented readers
        rather than one. An index-*only* scan needs PostgreSQL to prove the
        index's `WHERE` from the query's, and `eq()` binds the status as `$n`:
        a `Param` the proof cannot match against the index's `Const`. It held
        only while the statement was planned as a custom plan with the value
        folded back in — a property of *when* it is planned, not of the query,
        and one a `.prepare()` or a pooler reusing a named statement takes
        away silently, leaving §52's ACTIVE total back on a sequential scan of
        the whole table with the gate green.
      */
      return and(residentActive(residents.status), isNull(residents.deletedAt));
    case "ARCHIVED":
      return residentsArchived();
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
 * What a registry query selects and in what order — the `where` and the
 * `ORDER BY`, built once and read by both §50's page and §54's export (#77,
 * #78, #79, #128).
 *
 * **One function rather than two that agree**, and that is the whole of what
 * makes "the rows in the file are the rows on the screen, in the same order" a
 * structural claim instead of a pair of implementations to keep in step. The
 * export cannot acquire a filter the list does not apply, cannot lose one the
 * list does apply, and cannot be ordered differently — because there is
 * nothing separate to change. A second copy of this would drift the first time
 * §52 grows a filter, and the symptom would be a file quietly holding rows the
 * reader was not looking at.
 *
 * `actorScoped` is still the outermost thing here, so every argument about the
 * tenant and the actor's barangay carries unchanged to the export: the
 * predicate is applied from the context before any of the caller's conditions,
 * and `ResidentListQuery` has no field naming a municipality or a scope (§14,
 * §22.1, §61, CODING_STANDARDS 1.1, 1.2). An export is not a wider read than a
 * list; it is the same read, written to a file.
 */
type ResidentSelection = {
  readonly where: SQL;
  /**
   * The order, as terms rather than as `asc`/`desc` expressions (#131).
   *
   * `residentOrderBy` is one call away and is what both readers pass to
   * drizzle. The terms are richer than what an `ORDER BY` needs because §54's
   * streamed export needs the same order *twice* — once to sort by and once to
   * resume from — and deriving a cursor from an already-built `SQL[]` is not
   * possible: `asc(column)` has thrown away which field of the row carries the
   * value.
   */
  readonly terms: readonly ResidentOrderTerm[];
};

function residentSelection(
  context: ScopedRequestContext,
  query: ResidentListQuery,
  basis: ResidentClassificationBasis,
): ResidentSelection {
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
          mayMatchMobileNumber: mobileNumberPermitted(context),
        });

  return {
    where: actorScoped(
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
    ),
    terms: residentOrderTerms(query, search),
  };
}

/**
 * Where a streamed export resumes: the last row it yielded, read down to the
 * values the order is over (#131).
 *
 * A record keyed by the terms' own keys rather than a positional tuple,
 * because the terms are what both write it and read it — a tuple would be an
 * order the two have to agree on separately, which is the drift this whole
 * arrangement exists to remove.
 */
type ResidentCursor = Readonly<Record<string, unknown>>;

/**
 * Whether this term's value is before, at, or after the cursor's — one
 * comparison, written once for the two kinds of expression a term can be
 * (#131).
 *
 * **A column goes through drizzle's operators** (`gt`, `lte`, `eq`) rather
 * than through `sql`, and that is not a style preference: those bind the value
 * *through the column*, so a `date` is bound as a date and `resident_status`
 * as its enum. A hand-written `sql\`${column} > ${value}\`` binds an untyped
 * parameter and leaves PostgreSQL to infer the type from context, which works
 * until the column is an enum and then fails at runtime with an operator
 * resolution error — on the second page of an export, which is exactly the
 * place nobody runs by hand.
 *
 * **An expression says what it compares against**, because there is no column
 * to bind through. §51's relevance is the only one, and the `::real` cast is
 * load-bearing rather than tidy: `similarity()` answers a `real`, the driver
 * hands it back as a JavaScript number (a double), and comparing that double
 * against the column expression would widen the `real` to a double that is
 * *not* the same value — so the `=` arm of the lexicographic comparison below
 * would never be true and every row tied on relevance would be dropped at a
 * page boundary. Narrowing the parameter back to `real` makes the round trip
 * exact.
 */
function cursorCondition(
  term: ResidentOrderTerm,
  value: unknown,
  comparison: "equal" | "after" | "atOrAfter",
): SQL {
  const ascending = term.direction === "asc";

  if (term.expression instanceof SQL) {
    const operator =
      comparison === "equal"
        ? sql`=`
        : comparison === "after"
          ? ascending
            ? sql`>`
            : sql`<`
          : ascending
            ? sql`>=`
            : sql`<=`;

    return sql`${term.expression} ${operator} ${value}::real`;
  }

  const column = term.expression;

  switch (comparison) {
    case "equal":
      return eq(column, value);
    case "after":
      return ascending ? gt(column, value) : lt(column, value);
    case "atOrAfter":
      return ascending ? gte(column, value) : lte(column, value);
  }
}

/**
 * **Every row that comes after the cursor in this order** — §54's keyset, and
 * the reason the streamed export is not `OFFSET` paging (#131, §82).
 *
 * ## Why not `OFFSET`
 *
 * `LIMIT n OFFSET k` makes the database find and discard `k` rows before it
 * answers, so walking a municipality of ten thousand residents in pages costs
 * a sum that grows with the square of the page count — which is precisely the
 * shape `pnpm test:scale` exists to catch (#80). Worse, `OFFSET` is a *count*
 * and not a position: a registration committed between two pages shifts every
 * later row down one, so one resident is answered twice and one is never
 * answered at all, and nothing in the file says so.
 *
 * A keyset asks "after this row" instead, which is a position. A row inserted
 * behind the cursor is missed — it was not in the set when the export began —
 * and a row inserted ahead of it is included; neither is duplicated. The one
 * case that remains is a row whose *sort key* is edited mid-export, which can
 * move it across the cursor in either direction. That is a strictly smaller
 * hazard than `OFFSET`'s, it needs somebody editing exactly the surname being
 * streamed past, and it is the price of an export that completes at all.
 *
 * ## The comparison
 *
 * Lexicographic, built from the right: *after on the first term*, or *equal on
 * the first and after on the rest*. Written as nested `or`/`and` rather than
 * as PostgreSQL's row-value comparison `(a, b, id) > ($1, $2, $3)`, and that
 * is forced rather than chosen: a row-value comparison requires every term to
 * run the same way, and §50.1's descending sorts end with `id` ascending
 * (`residentOrderTerms`). A row comparison would be silently wrong for
 * `?sort=name&direction=desc`.
 *
 * Every sort column is `notNull` (see `RESIDENT_ORDERINGS`), so there is no
 * `NULLS FIRST` end to reason about and no three-valued logic to get wrong.
 *
 * ## The redundant leading bound
 *
 * The first conjunct repeats the leading term as a non-strict bound —
 * `last_name >= $1` beside the lexicographic condition. It is **implied** by
 * that condition and therefore removes no row; it is there because the planner
 * cannot derive it. A bare `(a > $1 or (a = $1 and …))` is a *filter*: the
 * index scan starts at the beginning of the tenant's entries and skips its way
 * to the cursor, so page `k` walks `k` pages' worth of index and the paging is
 * quadratic after all. The non-strict bound is an index *condition*, so the
 * scan starts at the cursor.
 *
 * Emitted only for a term that is a column, because an expression term has no
 * index to seek: §51's relevance is computed per row whatever is asked of it,
 * so a bound on it would be one more thing to evaluate and nothing saved.
 */
function residentsAfterCursor(
  terms: readonly ResidentOrderTerm[],
  cursor: ResidentCursor,
): SQL {
  let after: SQL | undefined;

  for (let index = terms.length - 1; index >= 0; index -= 1) {
    const term = terms[index]!;
    const value = cursor[term.key];

    /*
      A cursor missing a term's value cannot happen — every sort column is
      `notNull`, the keys are `keyof ResidentListRow` so the projection carries
      them, and `cursorColumns` selects the one that is not a column. It is
      checked anyway because of what it would do rather than how likely it is:
      `null` compares to nothing in SQL, so the page after it would match no
      rows, the walk would conclude the set was exhausted, and the file would
      end early. That is a truncated export nobody can detect from the file —
      the failure #128's ceiling refused to produce and the failure this
      function must not reintroduce at the other end.
    */
    if (value === undefined || value === null) {
      throw new Error(`the export's cursor has no value for ${term.key}`);
    }

    const strictly = cursorCondition(term, value, "after");

    after =
      after === undefined
        ? strictly
        : or(strictly, and(cursorCondition(term, value, "equal"), after))!;
  }

  const leading = terms[0]!;

  // `terms` is never empty — `residentOrderTerms` always ends with the id — so
  // `after` is always defined by here.
  return leading.expression instanceof SQL
    ? after!
    : and(cursorCondition(leading, cursor[leading.key], "atOrAfter"), after!)!;
}

/**
 * The value each term needs selected, for the terms that are not already a
 * column of the row (#131).
 *
 * Only §51's relevance, today. It is selected rather than recomputed in
 * JavaScript because it is PostgreSQL's `similarity()` and the cursor has to
 * resume from the number the *database* computed, not from an approximation of
 * it — and because the expression is already in the query's `order by`, so
 * naming it in the select list costs nothing.
 */
function cursorColumns(
  terms: readonly ResidentOrderTerm[],
): Record<string, SQL> {
  return Object.fromEntries(
    terms
      .filter((term) => term.expression instanceof SQL)
      .map((term) => [term.key, term.expression as SQL]),
  );
}

/**
 * The registry's rows, as every read of §50's table starts them: the columns
 * asked for, from `residents`, with the barangay joined on (#128).
 *
 * Extracted for `residentSelection`'s reason, one level up. The predicate and
 * the order are shared so the page and §54's file cannot disagree about *which*
 * residents; this is shared so they cannot disagree about *what a resident row
 * is* either. An inner join in one and a left join in the other would be two
 * different row sets from two identical-looking `where` clauses — a divergence
 * no filter test would catch, because both would still apply every filter.
 *
 * **Inner, as `findResident`'s is, and for the same reason:**
 * `residents.barangay_id` is `notNull` and references a barangay of the same
 * municipality, so a resident with no barangay is not a row this table can
 * hold. The join names the barangay and gives `sort=barangay` a column to order
 * by; it narrows nothing.
 *
 * The columns are the caller's because the two reads want different ones —
 * §50's page has no contact detail on it and §54's file may — and that is the
 * one axis on which they are *supposed* to differ.
 */
function residentRows<Columns extends SelectedFields>(db: SchemaDatabase, columns: Columns) {
  return db
    .select(columns)
    .from(residents)
    .innerJoin(barangays, eq(barangays.id, residents.barangayId));
}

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
  // The predicate and the order, built by the function `streamResidentExport` calls
  // too — which is what makes §54's file and this page the same rows in the
  // same sequence rather than two spellings that agree today (#128).
  const { where, terms } = residentSelection(context, query, basis);
  // Re-applied rather than trusted from the boundary, as `listMunicipalityUsers`
  // re-applies it: §82's ceiling is a property of the query, not of the
  // request, so a caller that reached this function by another road is bounded
  // too (CODING_STANDARDS 4.7).
  const limit = Math.min(query.limit, MAX_RESIDENT_PAGE_SIZE);

  const [rows, [counted]] = await Promise.all([
    residentRows(db, LIST_COLUMNS)
      .where(where)
      .orderBy(...residentOrderBy(terms))
      .limit(limit)
      .offset(query.offset),
    // No join and no order: the join exists to name the barangay and to order
    // by its name, and both are properties of a row rather than of the set.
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
 * How many residents one statement of a streamed export reads (#131, §82).
 *
 * **This is a page of the read, not a ceiling on the file.** #128's export was
 * a single statement bounded by `MAX_RESIDENT_EXPORT_ROWS = 50_000`, which
 * this ticket removes: the whole set was materialised into an array, projected
 * into an array of records and concatenated into one string before a byte
 * reached the caller, so the ceiling was the honest statement of how much the
 * function could hold. A cursor holds one page, so there is nothing left to
 * cap — a municipality larger than any number somebody would have written down
 * simply takes longer.
 *
 * A thousand, and the figure is a balance of three things measured rather than
 * guessed (`docs/runbooks/scale-proof.md`):
 *
 * - **Small enough that the first rows leave early.** The reader's browser
 *   starts saving a file after one page, not after ten thousand residents.
 * - **Small enough to hold.** A thousand registry rows is a few hundred
 *   kilobytes, which is a page of a read rather than a copy of the register.
 * - **Large enough that the planner keeps walking the index.** This is the one
 *   that had to be measured. A `LIMIT` the planner thinks is a large fraction
 *   of the matching rows stops being worth an ordered index walk, and it
 *   switches to reading the tenant and sorting it — per page, which is the
 *   quadratic cost the keyset exists to avoid. At ten thousand residents a
 *   page of a thousand still plans as an index scan; the scale proof asserts
 *   that by index name rather than trusting it.
 *
 * Exported so `tests/scale/resident-export-scale.test.ts` measures the page
 * size the route actually uses, rather than one chosen to make a plan look
 * good.
 */
export const RESIDENT_EXPORT_PAGE_SIZE = 1_000;

/**
 * A resident as §54's file holds one: §50's list row, and the contact detail
 * only some readers may have (#128).
 *
 * `ResidentListRow` extended rather than restated, so a column added to §50's
 * table is a column the export gains — the two are the same seven columns by
 * construction, which is what "exactly what they were looking at" means at the
 * level of the row (§50, §54).
 *
 * `mobileNumber` is `null` for a caller who may not read it *and* for a
 * resident who has none. The file tells those apart in the only place where it
 * matters and where a reader can act on it: the column is absent from the
 * header entirely for the first (`residentExportColumns` in
 * `@/modules/reports`), so a `null` that reaches a cell can only ever be the
 * second.
 */
export type ResidentExportRow = ResidentListRow & {
  readonly mobileNumber: string | null;
};

/**
 * The row as the cursor needs it: §54's columns, and whatever extra value the
 * order is over (#131).
 *
 * `Record<string, unknown>` because the extra keys are the terms' and the
 * terms are decided per query. `withoutCursorColumns` below is what takes them
 * off again, so nothing outside this file ever sees one.
 */
type CursorRow = ResidentExportRow & Record<string, unknown>;

/** The row with the paging's own columns removed, which is the row §54's file
 * is written from. A relevance score is how this query found the resident and
 * not a fact about them, so it does not reach a payload — and a test comparing
 * a streamed export against an unpaged one compares two rows of the same
 * shape. */
function withoutCursorColumns(row: CursorRow, extra: readonly string[]): ResidentExportRow {
  if (extra.length === 0) {
    return row;
  }

  const projected: Record<string, unknown> = { ...row };

  for (const key of extra) {
    delete projected[key];
  }

  return projected as unknown as ResidentExportRow;
}

/**
 * **Every resident §50's list would show this caller for this query, yielded
 * as the database answers them** (§54, §82; #128's rows, #131's cursor).
 *
 * ## It is the list's row set, not a wider one
 *
 * The predicate and the order are `residentSelection`'s — the same function
 * `listResidents` calls, with the same context, the same `ResidentListQuery`
 * and the same `ResidentClassificationBasis`. So §52's filters narrow it
 * identically, §51's term narrows and orders it identically, the tenant
 * predicate and the actor's barangay are applied before any of them, and §47's
 * archived and §44's merged records are out of it through
 * `residentLifecycle` — the registry's own lifecycle predicate, whose
 * `residentsInCirculation` fragment `tests/unit/resident-circulation.test.ts`
 * pins to the partial index a hand-written `status = 'ACTIVE'` would lose
 * (#80, #81, #91).
 *
 * **The paging adds to that predicate and never replaces it.** Each page after
 * the first is `where` *and* `residentsAfterCursor(...)`, in that order — one
 * more condition on the composition `actorScoped` already closed, exactly as
 * §51's term and §52's filters are. There is no second `where` anywhere in
 * this function, which is what makes "the paging walks the registry's own
 * lifecycle predicate" a property of the code rather than a claim: the
 * predicate is built once, before the loop, and the loop only ever conjoins a
 * position onto it.
 *
 * **Nothing in the request can widen it**, for exactly the reasons
 * `listResidents` gives and one more of this function's own: an export that
 * built its own `where` would be a second road to the same table, and the
 * second road is where a tenant predicate gets forgotten. There is no second
 * road.
 *
 * ## The window is dropped, deliberately, and that cannot widen anything
 *
 * `ResidentListQuery` carries `limit` and `offset` because it is the *list's*
 * contract and the list is paged. §54 asks for a file of the whole filtered
 * set — a person who filtered to two hundred residents and pressed *Export*
 * means the two hundred, not the twenty they can see — so this function
 * ignores both fields.
 *
 * Ignoring them is safe in the one direction that matters: `LIMIT` and
 * `OFFSET` can only ever *remove* rows from a set the `WHERE` already decided,
 * so dropping them cannot reach a row the predicate excluded. Every rule that
 * governs *which* residents — the tenant, the actor's barangay, §52's filters,
 * the lifecycle — is in `where` and is untouched. A caller who appends
 * `?limit=100000` to the export's address is appending a field this function
 * does not read, which is the same nothing that `?municipalityId=…` is to the
 * contract (§14, §80).
 *
 * The contract is reused **unchanged** rather than forked into an
 * export-shaped one without a window, and that is the point: a schema that
 * differed from the list's by even one field would be the beginning of the two
 * disagreeing about a filter.
 *
 * ## Why it is a generator, and what that buys
 *
 * #128 read the whole set into an array and #128 said why that had to stop:
 * at §82's scale the process holds every row before a single byte reaches the
 * caller, which is both the memory limit and the time limit of a serverless
 * function spent before the reader sees anything. `MAX_RESIDENT_EXPORT_ROWS`
 * was the honest statement of that bound and is gone with it.
 *
 * An `AsyncGenerator` rather than a callback or a `ReadableStream`, because
 * this is the *repository* and a repository answers rows: back-pressure comes
 * for free (the next page is not asked for until the consumer has taken the
 * last), cancellation comes for free (an abandoned download runs the `return`
 * path and no further statement is sent), and `@/modules/reports/csv`'s
 * encoder stays a pure function of strings. The `ReadableStream` is built one
 * layer out, in the route's own `payload.ts`, from an `AsyncIterable` — which
 * is what lets the encoder be unit-tested against a hand-written iterable with
 * no database at all.
 *
 * ## Several statements, and what that costs
 *
 * One statement per page instead of #128's single one, and the trade is
 * recorded rather than glossed. Reads run on the pooled client and open no
 * transaction (CODING_STANDARDS 4.3) — `neon-http` cannot open one in
 * production anyway (`src/db/client.ts`) — so the pages are several snapshots
 * and not one. `residentsAfterCursor` documents exactly what that can and
 * cannot do: a keyset cannot duplicate or drop a row because of a concurrent
 * *insert* the way `OFFSET` does, and the residual case is a row whose sort
 * key is edited while the export is streaming past it.
 *
 * That is a deliberate exchange of a small, bounded inconsistency for an
 * export that finishes. #128's single snapshot was perfect and could not be
 * delivered at §82's scale.
 *
 * ## The contact detail is never selected for a caller who may not read it
 *
 * `mobileNumberPermitted` is the same question `maySeeMobileNumber` asks of a
 * payload and the same constant §51's search reaches the column under —
 * `RESIDENT_CONTACT_PERMISSION`, declared once in `./contact.ts`. A caller
 * without it is answered a literal `null`, so the number does not leave the
 * database, and `residentExportColumns` independently omits the heading (§73,
 * CODING_STANDARDS 1.3, 1.6). Two mechanisms reading one grant, which is
 * defence in depth rather than the parallel check CODING_STANDARDS 1.8
 * forbids.
 *
 * It is resolved **once**, before the loop, for the reason the classification
 * basis is resolved once for the whole request: a permission re-read per page
 * is a file whose columns could change halfway down (ADR-0020's argument, one
 * level along).
 */
export async function* streamResidentExport(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: ResidentListQuery,
  basis: ResidentClassificationBasis,
  options: {
    /**
     * Rows per statement. Defaults to `RESIDENT_EXPORT_PAGE_SIZE`, which is
     * what the route uses and what the scale proof measures.
     *
     * A parameter only so a test can drive the page boundary itself: the
     * property worth asserting is that a file paged at two rows is the same
     * file as one paged at ten thousand, and a fixture of ten thousand rows in
     * the integration suite would be a different test. Production never passes
     * it (`src/app/api/residents/export/route.ts`).
     */
    readonly pageSize?: number;
  } = {},
): AsyncGenerator<ResidentExportRow, void, undefined> {
  const { where, terms } = residentSelection(context, query, basis);
  const order = residentOrderBy(terms);
  /*
    At least one row per statement whatever a caller asks for: a page size of
    zero would answer nothing, conclude the export was complete, and produce an
    empty file — the silent truncation `MAX_RESIDENT_EXPORT_ROWS` refused to
    produce at the other end of the scale.
  */
  const pageSize = Math.max(1, Math.trunc(options.pageSize ?? RESIDENT_EXPORT_PAGE_SIZE));
  const cursorOnly = cursorColumns(terms);
  const columns = {
    ...LIST_COLUMNS,
    // A literal rather than an omitted key, so the row's shape is one shape
    // whoever asks: a conditional column would make `ResidentExportRow` depend
    // on a permission, and every caller would then have to narrow it.
    mobileNumber: mobileNumberPermitted(context)
      ? residents.mobileNumber
      : sql<string | null>`null::text`,
    ...cursorOnly,
  };
  const extra = Object.keys(cursorOnly);

  let cursor: ResidentCursor | undefined;

  for (;;) {
    const page = (await residentRows(db, columns)
      .where(cursor === undefined ? where : and(where, residentsAfterCursor(terms, cursor))!)
      .orderBy(...order)
      .limit(pageSize)) as CursorRow[];

    for (const row of page) {
      yield withoutCursorColumns(row, extra);
    }

    /*
      A short page is the end of the set, which is what saves the export a
      final statement that answers nothing — the common case, since a registry
      is rarely an exact multiple of the page size. A page that is exactly full
      is ambiguous, so the loop asks once more and stops on the empty answer.
    */
    if (page.length < pageSize) {
      return;
    }

    /*
      The cursor is the last row of the page *as the database answered it* —
      `page[page.length - 1]`, before `withoutCursorColumns` took the paging's
      own values off. Reading it from the yielded row instead would work for
      every sort key except the one that needs it, §51's relevance, which is
      the value that is not a column.
    */
    cursor = page[page.length - 1]!;
  }
}

/**
 * **How many residents the export the next call opens will hold** (§54, §46;
 * #132's count, over #131's set).
 *
 * ## It is the streamed set counted, not a set that resembles it
 *
 * The predicate is `residentSelection`'s, built from the same
 * `ScopedRequestContext`, the same `ResidentListQuery` and the same
 * `ResidentClassificationBasis` that `streamResidentExport` builds its own
 * from — the *same function*, not a second spelling that agrees today. So
 * §52's filters, §51's term, the tenant predicate, the actor's barangay and
 * §47's and §44's lifecycle exclusions narrow the count exactly as they narrow
 * the file, and a filter added to §52 lands in both on the same day. There is
 * no second road to the table here either.
 *
 * `residentsInCirculation` and its partial index come with that predicate
 * rather than being restated, so this count cannot be the place a
 * hand-written `status = 'ACTIVE'` loses #81's index (#80, #91).
 *
 * **The window is dropped for the same reason the stream drops it**, and by
 * the same argument: §54's file is the whole filtered set, `LIMIT` and
 * `OFFSET` can only remove rows from a set the `WHERE` already decided, and
 * neither is read here.
 *
 * No join and no order, exactly as `listResidents`'s total takes neither: the
 * barangay join exists to name a barangay and to order by its name, and both
 * are properties of a row rather than of the set. This is §50's own total
 * asked of the export's query — an index-only scan on a vacuumed table, per
 * `docs/runbooks/scale-proof.md`.
 *
 * ## What the number means, and where it stops being exact
 *
 * It is **the size of the filtered set at the moment the export opened**. That
 * is what #132 records, and the honesty of the label depends on reading this
 * paragraph rather than the field name.
 *
 * A streamed export cannot know how many rows it holds until it has sent them,
 * and §46 wants the entry written *before* the first byte — an export that
 * fell over halfway is still a release of everything already sent, and an
 * entry written on success only is missing exactly when it is wanted. The two
 * cannot both be satisfied exactly, and the deeper reason is that **the server
 * never observes "rows received" at any instant**: a completed generator means
 * the rows were enqueued into a `ReadableStream`, and delivery, save and write
 * are the client's. Counting afterwards would be a different approximation,
 * not an exact figure, and it would record *nothing at all* for the cancelled
 * download — which is the case the entry exists for.
 *
 * So the count runs first and the entry is written first. For an export that
 * runs to completion the figure equals the data rows in the file exactly, and
 * `tests/integration/resident-export-audit.test.ts` asserts that as a real
 * equality against the parsed CSV. For a reader who cancelled or a page that
 * failed, it **over-reports** — at the limit, an export whose very first page
 * fails is recorded as a release that sent nothing at all. Over-reporting is
 * the safe direction for a trail of data releases: "up to this many left" is a
 * defensible record, and silence about a release that happened is not. §46's
 * criterion is that a failed export writes no *second* entry, not that it
 * writes none.
 *
 * ## What it costs, and what does not yet measure it
 *
 * One statement, and it is §50's own total asked of the export's query — an
 * index-only scan over the tenant's own entries on a vacuumed table (#81's
 * partial index, `docs/runbooks/scale-proof.md`). It is paid **before the
 * first byte**, which is the position the entry requires and also the position
 * where a reader is waiting.
 *
 * **`tests/scale/resident-export-scale.test.ts` does not measure it.** That
 * suite drives `streamResidentExport` and the route's encoder directly rather
 * than the handler, so `EXPORT_MS` still budgets the pre-#132 path and a
 * regression here would not fail it. The case worth watching is §51's term:
 * the runbook records that a bulk load costs the `pg_trgm` indexes their place
 * in the plan until the table is `VACUUM`ed, so a counted term-search on a
 * freshly loaded table is a sequential scan paid before anything is sent.
 * Extending the scale proof to the counted path is #132's own follow-up, noted
 * here because this is where somebody will be standing when they wonder.
 *
 * The count and the pages are separate statements and therefore separate
 * snapshots, which is the bounded inconsistency `streamResidentExport` already
 * accepts for the keyset walk itself — a registry that changes under a running
 * export has no single true answer, and reads open no transaction
 * (CODING_STANDARDS 4.3; `neon-http` cannot open one at all).
 */
export async function countResidentExport(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: ResidentListQuery,
  basis: ResidentClassificationBasis,
): Promise<number> {
  // Destructured to `where` alone: the order is the file's and has nothing to
  // say about how many rows are in it.
  const { where } = residentSelection(context, query, basis);

  const [counted] = await db.select({ total: count() }).from(residents).where(where);

  return Number(counted?.total ?? 0);
}

/**
 * **The export with its first page already read** — which is what makes a
 * failure on that page a refusal rather than an empty file (#131, §85).
 *
 * `streamResidentExport` above is a generator, so calling it sends nothing: the
 * first statement goes out when the response's stream is first pulled, which is
 * after the route handler has returned and after `apiRoute`'s `catch` has gone
 * out of scope. `csvDocumentStream` has by then already enqueued the mark and
 * the header, so a database failure on the very first page would reach the
 * reader as **HTTP 200, `text/csv`, and a file containing only a header row** —
 * byte-identical to the legitimate export of a filter that matched nobody.
 *
 * That is the worst failure this ticket could have shipped. A consolidator
 * opens the file, sees a header and no residents, and files "nobody matched" as
 * a fact. It is the same silent-truncation hazard `MAX_RESIDENT_EXPORT_ROWS`
 * refused to produce at the other end of the scale, and #128 did not have it
 * because #128 read every row inside the handler.
 *
 * So the first page is read **here**, inside the handler, before anything is
 * committed to: a failure on it throws where `apiRoute` can still map it to
 * §85's JSON, and the response is only built once the registry has answered at
 * least once. What remains exposed is a failure on a *later* page, which
 * truncates a file that already has residents in it — a reader can see that
 * something is wrong, and `apiDownload` logs it against the correlation id the
 * response already carries (§86).
 *
 * **It does not un-stream the export.** One page of a walk that takes ten is
 * read before the first byte; the other nine are read as the reader takes them,
 * which is the whole of §82's requirement and what
 * `tests/integration/resident-export.test.ts` measures — the page count at the
 * moment the reader holds a chunk against the count at the end.
 *
 * Returns an `AsyncIterable` rather than the generator, because the first row
 * has been taken out of it and has to be put back in front: the iterable below
 * yields the row that was already read and then delegates. `yield*` propagates
 * a consumer's cancellation into the underlying generator, and the `finally` is
 * for the reader who cancels before taking even that first row.
 */
export async function openResidentExport(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: ResidentListQuery,
  basis: ResidentClassificationBasis,
  options: { readonly pageSize?: number } = {},
): Promise<AsyncIterable<ResidentExportRow>> {
  const rows = streamResidentExport(context, db, query, basis, options);
  // The first statement, sent here and awaited here. A rejection leaves this
  // function rather than the stream.
  const first = await rows.next();

  return {
    async *[Symbol.asyncIterator]() {
      try {
        if (first.done === true) {
          return;
        }

        yield first.value;
        yield* rows;
      } finally {
        await rows.return(undefined);
      }
    },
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
 * absent for a different reason: §47's archival is `markResidentArchived`'s
 * and its own permission's, and an edit is not the place a resident becomes
 * `ARCHIVED` (#97).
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
        // The lifecycle condition the lock no longer carries, kept here on
        // purpose: `lockResident` reaches an archived record now (#97), and
        // this statement must not. `editResident` refuses one before reaching
        // this line and says why; this is the second answer, so an edit that
        // arrived by some later road still cannot rewrite a record §47 has
        // taken out of circulation (§47, §61, CODING_STANDARDS 1.2).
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

/**
 * Takes one of the tenant's residents out of circulation — §47's soft delete,
 * as the one statement it has to be (§47, CODING_STANDARDS 4.5; #97).
 *
 * **The four columns are set together in one `set` clause**, which is what
 * makes "written together or not at all" structural rather than a rule to
 * remember: there is no intermediate statement in which `status` is `ARCHIVED`
 * and `deleted_at` is null, and no way to reach this function with a reason
 * the boundary has not already refused as blank.
 *
 * `deleted_by` is the mirrored actor (§16.2) and is taken from the context
 * rather than from an argument, exactly as `insertResident` takes
 * `created_by`: who archived a record is who made the request, and a parameter
 * for it would be a way to attribute an archive to somebody else.
 *
 * `updated_by` moves too, and `updated_at` moves on its own through the
 * column's `$onUpdate`. An archive *is* a change to the record, and a row
 * whose "last changed by" still named the last person to correct a street
 * would be the registry's own summary disagreeing with its trail (§39's
 * system data).
 *
 * `current` is the row the caller locked, and the `where` is `actorScoped`
 * again rather than the id alone: the update must reach exactly the row the
 * lock reached (§61, CODING_STANDARDS 1.2). `isNull(deletedAt)` is on it for
 * `updateResident`'s reason — the lock reaches an archived record, this
 * statement must not, and `archiveResident` has already refused one with a
 * message that says so. Which makes "no row matched" a state worth raising
 * rather than reading past; see `refuseUnwrittenLifecycle`.
 */
export async function markResidentArchived(
  context: ScopedRequestContext,
  tx: SchemaDatabase,
  current: ResidentRecord,
  reason: string,
): Promise<ResidentRecord> {
  const written = await tx
    .update(residents)
    .set({
      status: "ARCHIVED",
      deletedAt: new Date(),
      deletedBy: context.actorId,
      deletionReason: reason,
      updatedBy: context.actorId,
    })
    .where(
      actorScoped(
        context,
        residents,
        eq(residents.id, current.id),
        isNull(residents.deletedAt),
      ),
    )
    .returning({ id: residents.id });

  refuseUnwrittenLifecycle(written, current.id, "archive");

  // Read back through the scoped read, as every other write in this file does,
  // so the caller is handed the record that same caller could fetch by id a
  // moment later — including the archiver's identifier, which is the left
  // join's and is the thing the archived record's page reports.
  const archived = await findResident(context, tx, current.id);

  return archived!;
}

/**
 * Puts an archived record back into circulation (§47; #97).
 *
 * The mirror image of the archive and written as one: all three of §47's
 * columns are cleared in the same statement that returns the status to
 * `ACTIVE`, because a row left carrying a reason it is no longer archived for
 * is the half-written state the pairing exists to rule out. It is not an edit
 * that happens to blank a column — the permission, the route and the audit
 * event are all its own.
 *
 * `deletion_reason` is cleared rather than kept. §46's trail is where the
 * history lives: the restore's own audit row records the reason the archive
 * gave as the previous value, so nothing is lost by the column stating the
 * record's *current* condition, which is that it is in circulation.
 *
 * `isNotNull(deletedAt)` is the counterpart of the archive's predicate, and it
 * is why restoring twice concurrently restores once: the second statement
 * matches no row. `restoreResident` refuses a record that is not archived
 * before reaching here, under the lock, and says so.
 */
export async function markResidentRestored(
  context: ScopedRequestContext,
  tx: SchemaDatabase,
  current: ResidentRecord,
): Promise<ResidentRecord> {
  const written = await tx
    .update(residents)
    .set({
      status: "ACTIVE",
      deletedAt: null,
      deletedBy: null,
      deletionReason: null,
      updatedBy: context.actorId,
    })
    .where(
      actorScoped(
        context,
        residents,
        eq(residents.id, current.id),
        isNotNull(residents.deletedAt),
      ),
    )
    .returning({ id: residents.id });

  refuseUnwrittenLifecycle(written, current.id, "restore");

  const restored = await findResident(context, tx, current.id);

  return restored!;
}

/**
 * Withdraws a record from the registry into the one it was consolidated with —
 * §44's merge, as the one statement it has to be (§44, §53; ADR-0006;
 * CODING_STANDARDS 4.5; #96).
 *
 * **Nothing is deleted and nothing is blanked.** The row keeps its own
 * `resident_code`, its own barangay, its own field values and every audit
 * entry ever written against it. What changes is two columns: the status the
 * registry's reads exclude (`residentInCirculation`) and the pointer that
 * makes the withdrawal resolvable rather than final (`findResidentOrSurvivor`).
 * A merge that overwrote the absorbed record's values with the survivor's
 * would destroy the very thing an auditor asks for six months later — what
 * the other record actually said.
 *
 * **The two are set in one `set` clause**, which is what makes the column's
 * check constraint satisfiable at all and "written together or not at all"
 * structural rather than a rule to remember: there is no intermediate
 * statement in which the status is `MERGED` and the pointer is null.
 *
 * It is deliberately **not** a soft delete. §47's three columns stay untouched
 * and `deleted_at` stays null, because a merged record was not removed by
 * anybody for a reason — it was consolidated, and §46's entry the merge writes
 * is where that is explained. Writing `deleted_at` here would make the record
 * answer §52's archived filter, which is the one place the registry would then
 * show it (`residentLifecycle`).
 *
 * `updated_by` moves and `updated_at` moves on its own through the column's
 * `$onUpdate`, as they do on an archive: the merge *is* a change to this row,
 * and a "last changed by" still naming the clerk who corrected a street would
 * be the row disagreeing with its own trail.
 *
 * The predicate is `actorScoped` plus the two conditions that say the record
 * is still in circulation, for `markResidentArchived`'s reason: the update must
 * reach exactly the row the lock reached, and a record that left circulation
 * between the lock and this statement must match nothing rather than be merged
 * twice. `mergeDuplicateCandidate` refuses both cases under the lock and says
 * which; this is the statement's own answer.
 */
export async function markResidentMerged(
  context: ScopedRequestContext,
  tx: SchemaDatabase,
  current: ResidentRecord,
  survivorId: string,
): Promise<ResidentRecord> {
  const written = await tx
    .update(residents)
    .set({
      status: "MERGED",
      mergedIntoId: survivorId,
      updatedBy: context.actorId,
    })
    .where(
      actorScoped(
        context,
        residents,
        eq(residents.id, current.id),
        eq(residents.status, "ACTIVE"),
        isNull(residents.deletedAt),
      ),
    )
    .returning({ id: residents.id });

  refuseUnwrittenLifecycle(written, current.id, "merge");

  const merged = await findResident(context, tx, current.id);

  return merged!;
}

/**
 * Fails the transaction when §47's write matched no row.
 *
 * Both statements above carry a lifecycle condition beside the id, so a row
 * whose `deleted_at` moved between the lock and the update matches nothing —
 * and the read-back that follows would then hand the caller the *unchanged*
 * record, which `archiveResident` and `restoreResident` would go on to append
 * an audit entry for. §46's trail claiming a transition that did not happen is
 * the one failure §84's transaction exists to make impossible, so the absence
 * of a returned row is raised rather than asserted away.
 *
 * It is unreachable while the caller holds the row's write lock, which both do
 * — but "unreachable" is an argument about the callers and this is the
 * statement's own answer. A bare `Error` and not an `AppError`: there is no
 * contract failure to report, because a caller did nothing wrong, so it is
 * §85's `INTERNAL_ERROR` and the transaction rolls back with nothing written.
 */
function refuseUnwrittenLifecycle(
  written: readonly { id: string }[],
  id: string,
  action: string,
): void {
  if (written.length === 0) {
    throw new Error(
      `The ${action} matched no resident: ${id} left the state its lock was taken in`,
    );
  }
}
