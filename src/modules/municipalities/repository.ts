import { and, asc, desc, eq } from "drizzle-orm";

import type { SchemaDatabase } from "@/db/client";
import { municipalities, municipalityDomains, type MunicipalityStatus } from "@/db/schema";
import type { PlatformContext } from "@/lib/api/platform-route";
import { AppError } from "@/lib/errors/app-error";

import type { CreateMunicipalityInput, UpdateMunicipalityInput } from "./contract";

/**
 * The municipalities themselves — the one repository in the system that is not
 * tenant-scoped, and could not be.
 *
 * `municipalities` is the table the tenant predicate is *derived from*, so
 * there is no `municipality_id` to filter by (CODING_STANDARDS 1.2 governs
 * tenant-owned rows, and the tenant register is not one of them). What stands
 * in for it is the context type: every function here takes a `PlatformContext`
 * first, so a caller that has not passed `platformRoute`'s §21.4 check cannot
 * even construct the argument (ADR-0002, §21.1). The tenant-scoped
 * counterpart is `src/modules/audit/repository.ts`.
 */

/** A municipality as the platform administrator sees it (PRD §57). */
export type MunicipalityRecord = {
  id: string;
  name: string;
  province: string;
  region: string;
  psgcCode: string | null;
  clerkOrgId: string | null;
  status: MunicipalityStatus;
  createdAt: Date;
  updatedAt: Date;
};

const RECORD_COLUMNS = {
  id: municipalities.id,
  name: municipalities.name,
  province: municipalities.province,
  region: municipalities.region,
  psgcCode: municipalities.psgcCode,
  clerkOrgId: municipalities.clerkOrgId,
  status: municipalities.status,
  createdAt: municipalities.createdAt,
  updatedAt: municipalities.updatedAt,
};

/**
 * Every municipality, newest first, so a row that stopped halfway through
 * ADR-0005 is the first thing the administrator sees.
 *
 * Unpaginated, and that is a decision rather than an oversight of
 * CODING_STANDARDS 4.7: the row set is the platform's municipalities, which
 * §82 bounds at the low hundreds, and paginating the retry surface would hide
 * the very rows it exists to surface. A page argument arrives with the search
 * and filter §57 does not yet ask for.
 */
export async function listMunicipalities(
  context: PlatformContext,
  db: SchemaDatabase,
): Promise<MunicipalityRecord[]> {
  return db
    .select(RECORD_COLUMNS)
    .from(municipalities)
    // The tiebreak is the id, which is UUID v7 and so orders by mint time
    // (ADR-0003); two rows created in the same millisecond stay ordered.
    .orderBy(desc(municipalities.createdAt), desc(municipalities.id));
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
export async function lockMunicipality(
  context: PlatformContext,
  db: SchemaDatabase,
  id: string,
): Promise<MunicipalityRecord | null> {
  const [row] = await db
    .select(RECORD_COLUMNS)
    .from(municipalities)
    .where(eq(municipalities.id, id))
    .limit(1)
    .for("update");

  return row ?? null;
}

export async function findMunicipality(
  context: PlatformContext,
  db: SchemaDatabase,
  id: string,
): Promise<MunicipalityRecord | null> {
  const [row] = await db
    .select(RECORD_COLUMNS)
    .from(municipalities)
    .where(eq(municipalities.id, id))
    .limit(1);

  return row ?? null;
}

/**
 * A municipality as the surface that invites *into* it needs to see it
 * (§21.4, §56.1; #68).
 *
 * Three columns and a hostname, which is exactly the set of things a platform
 * invitation can be refused for: the status, because an archived municipality
 * has been withdrawn; the organization, because Clerk has nothing to invite
 * anybody to without one; and the hostname, because §56.1's invitee has to set
 * their credentials on the hostname that *is* their tenant, and
 * `invitationLandingUrl` has nowhere to send them without one.
 *
 * The name travels because a refusal and a confirmation both say it, and the
 * platform actor is looking at a register of several.
 */
export type InvitableMunicipality = {
  id: string;
  name: string;
  status: MunicipalityStatus;
  clerkOrgId: string | null;
  /** The hostname a request would resolve this tenant by, or null (§12, §13). */
  hostname: string | null;
};

/**
 * One municipality, with the hostname its own portal answers on.
 *
 * The hostname is picked the way `resolveTenant` picks a tenant — active and
 * verified — rather than by taking whatever row exists, and that is the point
 * rather than a nicety: the invitation's landing URL has to be an origin that
 * actually resolves to this tenant, or the invitee lands on a page that mounts
 * no sign-up form and the ticket sits unread in the address bar. #65 watched
 * exactly that happen from the other end.
 *
 * Primary first among the candidates, because §12 makes the primary the
 * tenant's canonical URL and an invitation is the one thing MICS sends outward
 * naming a whole URL. A municipality with no such row reports `null` and the
 * caller refuses, saying which of the two things is missing — they are
 * different operator actions to fix (assign a subdomain, or finish
 * provisioning).
 *
 * A left join and not an inner one, for that reason: "no hostname yet" has to
 * come back as a municipality without one rather than as no municipality, or
 * the refusal would claim the register's own row does not exist.
 */
export async function findInvitableMunicipality(
  context: PlatformContext,
  db: SchemaDatabase,
  id: string,
): Promise<InvitableMunicipality | null> {
  const [row] = await db
    .select({
      id: municipalities.id,
      name: municipalities.name,
      status: municipalities.status,
      clerkOrgId: municipalities.clerkOrgId,
      hostname: municipalityDomains.hostname,
    })
    .from(municipalities)
    .leftJoin(
      municipalityDomains,
      and(
        eq(municipalityDomains.municipalityId, municipalities.id),
        eq(municipalityDomains.isActive, true),
        eq(municipalityDomains.isVerified, true),
      ),
    )
    .where(eq(municipalities.id, id))
    .orderBy(desc(municipalityDomains.isPrimary), asc(municipalityDomains.hostname))
    .limit(1);

  return row ?? null;
}

/**
 * Postgres' unique-violation SQLSTATE. `psgc_code` is unique platform-wide, so
 * a second municipality quoting the same code is a conflict the caller can act
 * on rather than a driver error and a 500 (CODING_STANDARDS 7.1).
 */
const UNIQUE_VIOLATION = "23505";

/**
 * Walks the `cause` chain, because Drizzle wraps a driver error in a
 * `DrizzleQueryError` and the SQLSTATE is on the error underneath.
 */
function isUniqueViolation(thrown: unknown): boolean {
  for (let error = thrown; error !== undefined && error !== null; ) {
    if ((error as { code?: unknown }).code === UNIQUE_VIOLATION) {
      return true;
    }

    error = (error as { cause?: unknown }).cause;
  }

  return false;
}

/**
 * ADR-0005's first step: the row exists, as `PROVISIONING`, before Clerk is
 * asked for anything.
 *
 * The status is written here rather than left to the column default, because
 * the state machine is this module's statement and a default is the schema's.
 */
export async function insertProvisioningMunicipality(
  context: PlatformContext,
  db: SchemaDatabase,
  input: CreateMunicipalityInput,
): Promise<MunicipalityRecord> {
  try {
    const [row] = await db
      .insert(municipalities)
      .values({ ...input, status: "PROVISIONING" })
      .returning(RECORD_COLUMNS);

    // A returning insert of one row returns one row; the assertion narrows the
    // array type rather than assuming anything about the database.
    return row!;
  } catch (cause) {
    if (isUniqueViolation(cause)) {
      throw new AppError("CONFLICT", {
        detail: "A municipality with that PSGC code already exists",
        logFields: { psgcCode: input.psgcCode },
        cause,
      });
    }

    throw cause;
  }
}

/**
 * ADR-0005's last step: the row becomes usable, carrying the organization that
 * makes it usable.
 *
 * Both columns move together and only in this direction. There is no exported
 * way back to `PROVISIONING`, because a tenant that had an organization and
 * lost it is not a state ADR-0005 describes.
 */
export async function markMunicipalityActive(
  context: PlatformContext,
  db: SchemaDatabase,
  id: string,
  clerkOrgId: string,
): Promise<MunicipalityRecord> {
  let row: MunicipalityRecord | undefined;

  try {
    [row] = await db
      .update(municipalities)
      .set({ status: "ACTIVE", clerkOrgId })
      .where(eq(municipalities.id, id))
      .returning(RECORD_COLUMNS);
  } catch (cause) {
    if (isUniqueViolation(cause)) {
      // `clerk_org_id` is unique: one organization is one municipality, never
      // a hierarchy of them (§16, §91). Adopting another municipality's
      // organization is a conflict, not a fault on our side.
      throw new AppError("CONFLICT", {
        detail: "That Clerk organization already backs another municipality",
        logFields: { municipalityId: id, clerkOrgId },
        cause,
      });
    }

    throw cause;
  }

  if (row === undefined) {
    // The row was there when provisioning read it and is not there now. The
    // transaction rolls back, so no audit row claims an activation that did
    // not happen (CODING_STANDARDS 4.2).
    throw new AppError("NOT_FOUND", {
      detail: "The municipality disappeared between reading it and activating it",
      logFields: { municipalityId: id },
    });
  }

  return row;
}

/**
 * The details §57 lets a super administrator correct, applied as a patch.
 *
 * The patch is passed to Drizzle as it arrived: a key the caller did not send
 * is absent, and Drizzle leaves the column alone — the same reading
 * `buildAuditDiff` gives it, which is why the module hands one object to both.
 * `status` and `clerk_org_id` are not reachable from here, because the state
 * machine is ADR-0005's and an edit is not a step in it.
 *
 * Returns `null` for an id that names nothing, rather than throwing: the caller
 * decides what a missing municipality means, and for the route it is §85's
 * `NOT_FOUND`.
 */
export async function applyMunicipalityPatch(
  context: PlatformContext,
  db: SchemaDatabase,
  id: string,
  patch: UpdateMunicipalityInput,
): Promise<MunicipalityRecord | null> {
  try {
    const [row] = await db
      .update(municipalities)
      .set(patch)
      .where(eq(municipalities.id, id))
      .returning(RECORD_COLUMNS);

    return row ?? null;
  } catch (cause) {
    if (isUniqueViolation(cause)) {
      throw new AppError("CONFLICT", {
        detail: "A municipality with that PSGC code already exists",
        logFields: { municipalityId: id, psgcCode: patch.psgcCode },
        cause,
      });
    }

    throw cause;
  }
}

/**
 * Withdrawing a municipality (§21.4's `municipality.archive`).
 *
 * An `UPDATE` of the status and nothing else: no row of the municipality's own
 * or of any tenant-owned table is touched, because archiving is how tenant data
 * is retained rather than removed (CODING_STANDARDS 4.5, §47). What stops the
 * archived tenant being served is `findTenantByHostname`, not the absence of
 * rows.
 *
 * Which states may be archived is `archiveMunicipality`'s decision, made under
 * the lock it holds; this writes the state it is told to.
 */
export async function markMunicipalityArchived(
  context: PlatformContext,
  db: SchemaDatabase,
  id: string,
): Promise<MunicipalityRecord | null> {
  const [row] = await db
    .update(municipalities)
    .set({ status: "ARCHIVED" })
    .where(eq(municipalities.id, id))
    .returning(RECORD_COLUMNS);

  return row ?? null;
}
