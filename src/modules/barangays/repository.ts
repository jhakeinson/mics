import { asc, eq } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import { barangays, type BarangayStatus } from "@/db/schema";
import { tenantOwned } from "@/db/tenant-scope";
import {
  isUniqueViolation,
  uniqueViolationConstraint,
} from "@/db/unique-violation";
import type { PlatformContext } from "@/lib/api/platform-route";
import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import { AppError } from "@/lib/errors/app-error";

import type { CreateBarangayInput, UpdateBarangayInput } from "./contract";

/**
 * Re-exported so the rest of the module can name a status without importing
 * `@/db/schema` — which would make every such file one that *could* write a
 * tenant predicate, and `tests/unit/tenant-repository-contract.test.ts` keeps
 * that list to the repositories that do (CODING_STANDARDS 1.2, §61).
 */
export type { BarangayStatus };

/**
 * The municipality's barangays (PRD §55), read and written.
 *
 * Every function takes a `TenantRequestContext` first, so a call without a
 * tenant fails to compile (ADR-0002), and the predicate is applied here through
 * `tenantOwned` rather than by a caller (§61, CODING_STANDARDS 1.2). The tenant
 * is the hostname-resolved one; no function here has a parameter that could
 * name another, which is why a `municipalityId` in a body, a query string or an
 * `x-mics-*` header takes no part in any of this (§14,
 * CODING_STANDARDS 1.1).
 *
 * The predicate is on the *writes* as well as the reads, and that is the part
 * worth saying out loud: an `UPDATE … WHERE id = $1` would be correct for as
 * long as ids are unguessable and wrong the moment one leaks, so every mutation
 * below is narrowed by the tenant too and an id belonging to another
 * municipality simply matches no row.
 *
 * The scope is not narrowed further, and there is no `barangay_id` on this
 * table to narrow by: a barangay is the *municipality's* record, not any single
 * barangay's. That the actor's scope must be a municipality-wide one is decided
 * at the route boundary, where the permission is checked
 * (CODING_STANDARDS 1.3).
 */

/** A barangay as its municipality's administrator sees it (§55). */
export type BarangayRecord = {
  id: string;
  name: string;
  psgcCode: string | null;
  status: BarangayStatus;
  address: string | null;
  contactInformation: string | null;
  createdAt: Date;
  updatedAt: Date;
};

const RECORD_COLUMNS = {
  id: barangays.id,
  name: barangays.name,
  psgcCode: barangays.psgcCode,
  status: barangays.status,
  address: barangays.address,
  contactInformation: barangays.contactInformation,
  createdAt: barangays.createdAt,
  updatedAt: barangays.updatedAt,
};

/**
 * The municipality's barangays, by name.
 *
 * By name and not newest-first, unlike the platform's municipality register:
 * that screen exists to surface the row that stopped halfway through
 * provisioning, while this one is a roster an administrator scans for a unit
 * they already have in mind. `INACTIVE` rows are listed among them rather than
 * hidden — §47 keeps them, and a merged unit an administrator cannot see is one
 * they cannot reinstate.
 *
 * Unpaginated, and that is a decision rather than an oversight of
 * CODING_STANDARDS 4.7: a Philippine municipality has tens of barangays and the
 * largest city has under two hundred, so the whole roster is the page, and every
 * row is one the actor is entitled to — the predicate is the tenant's own.
 */
export async function listBarangays(
  context: TenantRequestContext,
  db: SchemaDatabase,
): Promise<BarangayRecord[]> {
  return (
    db
      .select(RECORD_COLUMNS)
      .from(barangays)
      .where(tenantOwned(context, barangays))
      // The tiebreak is the id, which is UUID v7 and so orders by mint time
      // (ADR-0003); the unique constraint makes a tie impossible today, and the
      // order stays total if it ever stops being.
      .orderBy(asc(barangays.name), asc(barangays.id))
  );
}

/**
 * One named municipality's barangays, for the platform surface that invites
 * into it (§21.4, §56.1; #68).
 *
 * The tenant is an argument rather than a context, and `PlatformContext` is
 * what makes that safe: a platform request resolves to no tenant at all
 * (§20.2), so there is no `TenantRequestContext` to take a predicate from, and
 * a caller that has not passed `platformRoute`'s §21.4 check cannot construct
 * the first argument (ADR-0002). The predicate is still written — the rows
 * answered with are one municipality's and no other's (CODING_STANDARDS 1.2) —
 * it simply cannot be derived from a hostname here, exactly as
 * `src/modules/domains/repository.ts` explains for its own table.
 *
 * The same order and the same columns as `listBarangays`, so the platform's
 * picker and the municipality's own roster show one municipality one way. The
 * inactive rows travel too, and the picker filters them for the same reason the
 * municipal one does: an inactive barangay accepts no records (§47) and the
 * invitation refuses one, so offering it would be offering a choice that fails.
 * Filtering them out *here* would instead make an inactive barangay
 * indistinguishable from one that never existed, which is a worse answer to a
 * screen than to a query.
 */
export async function listMunicipalityBarangays(
  context: PlatformContext,
  db: SchemaDatabase,
  municipalityId: string,
): Promise<BarangayRecord[]> {
  return db
    .select(RECORD_COLUMNS)
    .from(barangays)
    .where(eq(barangays.municipalityId, municipalityId))
    .orderBy(asc(barangays.name), asc(barangays.id));
}

/**
 * One of the tenant's barangays, or `null`.
 *
 * `null` for an id that names nothing *and* for one that names another
 * municipality's row, indistinguishably, because the predicate does not
 * separate them: the caller reports both as §85's `NOT_FOUND`, which is what
 * §15 and CODING_STANDARDS 7.2 ask of a cross-tenant request — refused without
 * confirming the target.
 */
export async function findBarangay(
  context: TenantRequestContext,
  db: SchemaDatabase,
  id: string,
): Promise<BarangayRecord | null> {
  const [row] = await db
    .select(RECORD_COLUMNS)
    .from(barangays)
    .where(tenantOwned(context, barangays, eq(barangays.id, id)))
    .limit(1);

  return row ?? null;
}

/**
 * The same read, taking the row's write lock (`SELECT … FOR UPDATE`).
 *
 * A mutation that audits a before-and-after has to read the before value and
 * write the after one without a second transaction slipping between them: under
 * READ COMMITTED two concurrent edits would otherwise both see the same
 * `previous`, and the second audit row would name values that were never
 * current (§46). Only inside a transaction is that true, which is why every
 * caller is one.
 */
export async function lockBarangay(
  context: TenantRequestContext,
  db: SchemaDatabase,
  id: string,
): Promise<BarangayRecord | null> {
  const [row] = await db
    .select(RECORD_COLUMNS)
    .from(barangays)
    .where(tenantOwned(context, barangays, eq(barangays.id, id)))
    .limit(1)
    .for("update");

  return row ?? null;
}

/**
 * Adds a barangay to the caller's own municipality (§55).
 *
 * `municipalityId` comes from the resolved context and is written here rather
 * than taken from `input`, which has no such field: this is the only place the
 * column is set, so a barangay cannot be created in a municipality the caller
 * is not on the hostname of (§14, CODING_STANDARDS 1.1).
 *
 * The status is left to the column default. A new barangay accepts records; the
 * state machine is `./administration.ts`'s and there is no reason to create a
 * unit that is already deactivated.
 */
export async function insertBarangay(
  context: TenantRequestContext,
  db: SchemaDatabase,
  input: CreateBarangayInput,
): Promise<BarangayRecord> {
  try {
    const [row] = await db
      .insert(barangays)
      .values({ ...input, municipalityId: context.municipalityId })
      .returning(RECORD_COLUMNS);

    // A returning insert of one row returns one row; the assertion narrows the
    // array type rather than assuming anything about the database.
    return row!;
  } catch (cause) {
    throw fieldErrorOrCause(cause, {
      name: input.name,
      psgcCode: input.psgcCode,
    });
  }
}

/**
 * §55's editable details, applied as a patch and narrowed by the tenant.
 *
 * The patch is passed to Drizzle as it arrived: a key the caller did not send
 * is absent, and Drizzle leaves the column alone — the same reading
 * `buildAuditDiff` gives it, which is why the module hands one object to both.
 * `status` is not reachable from here, because deactivation is its own
 * operation.
 *
 * Returns `null` for an id this tenant has no row for, rather than throwing:
 * the caller decides what a missing barangay means, and for the route it is
 * §85's `NOT_FOUND`.
 */
export async function applyBarangayPatch(
  context: TenantRequestContext,
  db: SchemaDatabase,
  id: string,
  patch: UpdateBarangayInput,
): Promise<BarangayRecord | null> {
  try {
    const [row] = await db
      .update(barangays)
      .set(patch)
      .where(tenantOwned(context, barangays, eq(barangays.id, id)))
      .returning(RECORD_COLUMNS);

    return row ?? null;
  } catch (cause) {
    throw fieldErrorOrCause(cause, {
      name: patch.name,
      psgcCode: patch.psgcCode,
    });
  }
}

/**
 * Moves a barangay between accepting new records and not (§47, §55).
 *
 * An `UPDATE` of the status and nothing else. No row of the barangay's own and
 * no record attributed to it is touched, because deactivation is how a merged
 * or renamed unit is retained rather than removed (CODING_STANDARDS 4.5) —
 * Phase 6's residents will keep pointing at a barangay that no longer accepts
 * new ones. Nothing cascades, in either direction, which is also what makes it
 * reversible.
 *
 * Which transitions are allowed is `setBarangayActivation`'s decision, made
 * under the lock it holds; this writes the state it is told to.
 */
export async function markBarangayStatus(
  context: TenantRequestContext,
  db: SchemaDatabase,
  id: string,
  status: BarangayStatus,
): Promise<BarangayRecord | null> {
  const [row] = await db
    .update(barangays)
    .set({ status })
    .where(tenantOwned(context, barangays, eq(barangays.id, id)))
    .returning(RECORD_COLUMNS);

  return row ?? null;
}

/**
 * The two constraints this table declares, mapped to the input each one is
 * about.
 *
 * Recognized by constraint name rather than reported as one conflict, because
 * they are two different corrections to make, and an administrator told only
 * "that conflicts" is left guessing which field to change.
 *
 * Both are scoped to the municipality, so neither answer says anything about
 * another tenant (§60, CODING_STANDARDS 7.2) — the reasoning is on the
 * constraints in `src/db/schema/barangays.ts`.
 */
/** The two inputs a unique constraint can be about — not every field §55 has. */
type ConstrainedField = "name" | "psgcCode";

const CONSTRAINT_FIELDS: Readonly<Record<string, ConstrainedField>> = {
  barangays_municipality_id_name_key: "name",
  barangays_municipality_id_psgc_code_key: "psgcCode",
};

/**
 * The correction each conflict asks for. Both say *this municipality*,
 * deliberately: the administrator has not chosen an illegal name or an illegal
 * code, they have chosen one their own municipality already uses — and the
 * message could not truthfully say more than that without describing another
 * tenant's rows (§60, CODING_STANDARDS 7.2).
 */
const CONFLICT_MESSAGES: Readonly<Record<ConstrainedField, string>> = {
  name: "This municipality already has a barangay with this name.",
  psgcCode: "This municipality already has a barangay with this PSGC code.",
};

/**
 * A unique violation as the field-level answer a form can show (§85), or the
 * thrown value untouched when it was not one — so the caller's `throw` reports
 * whichever it was, and the name says that both are possible.
 *
 * `VALIDATION_FAILED` and not `CONFLICT`: the administrator has to change what
 * they typed, which is what the validation code and its 422 mean, whereas
 * `CONFLICT`'s own message tells them to reload and try again — advice that
 * would not help and is not true here. The refusal therefore reaches the form
 * as a message against the offending input rather than as a toast, and never as
 * a 500.
 *
 * A unique violation this file does not recognize is re-thrown as it arrived,
 * so a constraint added to the table without a message here becomes a visible
 * `INTERNAL_ERROR` in the log rather than a wrong field quietly blamed.
 */
function fieldErrorOrCause(
  cause: unknown,
  values: { name?: string; psgcCode?: string },
): AppError | unknown {
  if (!isUniqueViolation(cause)) {
    return cause;
  }

  const constraint = uniqueViolationConstraint(cause);
  const field = constraint === null ? undefined : CONSTRAINT_FIELDS[constraint];

  if (field === undefined) {
    return cause;
  }

  return new AppError("VALIDATION_FAILED", {
    detail: `A barangay violating ${constraint} was refused`,
    // The name and the code are a barangay's public identifiers, not resident
    // data, so an operator reading the log can see which row was refused.
    logFields: { constraint, refusedField: field, ...values },
    fieldErrors: { [field]: CONFLICT_MESSAGES[field] },
    cause,
  });
}
