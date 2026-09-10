import { asc, count, desc, eq, isNull, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import type { SchemaDatabase } from "@/db/client";
import {
  DEFAULT_CITIZENSHIP,
  barangays,
  residentCodeCounters,
  residents,
  type CivilStatus,
  type ResidentSex,
  type ResidentStatus,
} from "@/db/schema";
import { actorScoped, tenantOwned } from "@/db/tenant-scope";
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
import {
  MAX_RESIDENT_PAGE_SIZE,
  type ResidentListQuery,
  type ResidentSort,
} from "./list-contract";
import { normalizePhone, normalizeResidentName } from "./normalization";
import { formatResidentCode } from "./resident-code";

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
 * **The one place the registry decides what order to answer in** (§50.1).
 *
 * One function rather than an `orderBy` written at the call site, because
 * #78's relevance ordering replaces exactly this: while a search term is
 * present the order is `pg_trgm` similarity to the term and the column sort
 * does not apply, which is a change to what this returns and to nothing else.
 *
 * The last term is always the id, and it is not decoration. Every key above
 * has ties — two residents share a surname, a sex, a status, a status and a
 * barangay — and a page boundary falling inside a tie would repeat one row on
 * the next page and drop another entirely, because `LIMIT`/`OFFSET` over an
 * unstable order is not a partition of the rows. The id is UUID v7, so the
 * tiebreak is registration order (ADR-0003) rather than something arbitrary.
 */
function residentOrder(query: ResidentListQuery): SQL[] {
  const { columns, inverted = false } = RESIDENT_ORDERINGS[query.sort];
  const ascending = (query.direction === "asc") !== inverted;
  const term = ascending ? asc : desc;

  return [...columns.map((column) => term(column)), asc(residents.id)];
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
 * The tenant's residents, within the actor's scope, ordered and paged (§50,
 * §61, §82).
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
 * conditions below are just more arguments — which is the seam #79's filters
 * are added at. Each becomes one more `SQL` in that call, and none of them
 * can remove the two that came first.
 *
 * Soft-deleted rows are excluded, exactly as `findResident` excludes them
 * (§47): Phase 7 owns archival and restoration, and #79 owns the
 * active/archived filter that will make this a choice rather than a
 * constant. Until then an archived resident is not a resident this list
 * answers with.
 *
 * The count is its own query over the same predicate rather than a window
 * function beside the rows, and it runs concurrently with them. It does not
 * need the barangay join: the join exists to name the barangay and to order
 * by its name, and both are properties of a row rather than of the set.
 */
export async function listResidents(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  query: ResidentListQuery,
): Promise<ResidentPage> {
  const where = actorScoped(context, residents, isNull(residents.deletedAt));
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
      .orderBy(...residentOrder(query))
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
