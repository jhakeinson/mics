import { eq, isNull } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import {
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

import type { RegisterResidentInput } from "./contract";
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
  const [row] = await db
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

  return row ?? null;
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
