import type { SchemaDatabase } from "@/db/client";
import type { PlatformContext } from "@/lib/api/platform-route";
import { AppError } from "@/lib/errors/app-error";
import { requestLogger } from "@/lib/logging/server";
import {
  buildAuditDiff,
  writeAuditLog,
  type AuditRequestContext,
} from "@/modules/audit";
import { SUPER_ADMIN_ROLE } from "@/modules/auth";

import type { CreateMunicipalityInput } from "./contract";
import { ensureMunicipalityOrganization } from "./organizations";
import {
  findMunicipality,
  insertProvisioningMunicipality,
  markMunicipalityActive,
  type MunicipalityRecord,
} from "./repository";

/**
 * ADR-0005, in the order it is written: insert the row `PROVISIONING`, create
 * the Clerk organization, mark the row `ACTIVE` with its `clerk_org_id`
 * (PRD §57).
 *
 * The order is the safety property. A `PROVISIONING` municipality resolves to
 * no tenant — `findTenantByHostname` in `src/modules/tenants/resolution.ts`
 * excludes it — so a Clerk failure leaves a row that is visible on this screen
 * and unusable as a tenant, which is the state an administrator can act on.
 * Clerk-first was rejected because a failure there leaves an organization no
 * MICS screen lists.
 *
 * Neither half is silently discarded, and that is why a Clerk failure is not a
 * failed request: the row committed, it is in the list, and the caller is
 * answered with it. What went wrong is in the log against the request's
 * correlation id (§86, CODING_STANDARDS 7.1, 7.3).
 */

/** §37's event names for the two writes ADR-0005 makes. */
export const MUNICIPALITY_CREATED = "municipality.created";
export const MUNICIPALITY_ACTIVATED = "municipality.activated";

/** §46's entity type, in the PRD's own vocabulary (CODING_STANDARDS 9.3). */
const ENTITY_TYPE = "municipality";

/**
 * The audit context for a platform-scoped write.
 *
 * `municipalityId` is null because creating a municipality belongs to no
 * tenant — the same reason `audit_logs.municipality_id` is nullable — and the
 * new municipality is named by `entityId` instead. `actorRole` is the role the
 * actor held at the time (§46), which for a platform-scoped write is §21.1's
 * one platform role: `platformRoute` refused everyone else before this ran.
 */
function platformAuditContext(context: PlatformContext): AuditRequestContext {
  return {
    municipalityId: null,
    actorId: context.actorId,
    actorRole: SUPER_ADMIN_ROLE,
    correlationId: context.correlationId,
    ipAddress: context.ipAddress,
    userAgent: context.userAgent,
  };
}

/**
 * Steps one and two of ADR-0005, and the row is answered with whichever state
 * it reached.
 *
 * The insert and its audit row share one transaction (§84,
 * CODING_STANDARDS 4.2) and commit *before* Clerk is called, deliberately:
 * holding the transaction open across a network call to a second system is
 * what would turn a Clerk timeout into a discarded MICS row.
 */
export async function createMunicipality(
  context: PlatformContext,
  db: SchemaDatabase,
  input: CreateMunicipalityInput,
): Promise<MunicipalityRecord> {
  const provisioning = await db.transaction(async (tx) => {
    const row = await insertProvisioningMunicipality(context, tx, input);

    await writeAuditLog(platformAuditContext(context), tx, {
      entityType: ENTITY_TYPE,
      entityId: row.id,
      action: MUNICIPALITY_CREATED,
      diff: buildAuditDiff(null, {
        name: row.name,
        province: row.province,
        region: row.region,
        psgcCode: row.psgcCode,
        status: row.status,
      }),
    });

    return row;
  });

  return completeProvisioning(context, db, provisioning);
}

/**
 * Finishes a municipality that stopped at `PROVISIONING`, from the same screen
 * that created it.
 *
 * It re-reads the row rather than trusting the id: the caller supplies an id,
 * and an id in a request body or a route parameter is untrusted input
 * (CODING_STANDARDS 1.1, 2.1). A row that is already `ACTIVE` is a conflict
 * rather than a no-op, because answering "done" to a retry of something that
 * was never retried hides a client that has lost track of the state.
 */
export async function retryMunicipalityProvisioning(
  context: PlatformContext,
  db: SchemaDatabase,
  id: string,
): Promise<MunicipalityRecord> {
  const municipality = await findMunicipality(context, db, id);

  if (municipality === null) {
    throw new AppError("NOT_FOUND", {
      detail: "No municipality with that id exists",
      logFields: { municipalityId: id },
    });
  }

  if (municipality.status !== "PROVISIONING") {
    throw new AppError("CONFLICT", {
      detail: "Only a PROVISIONING municipality can be retried",
      logFields: { municipalityId: id, status: municipality.status },
    });
  }

  return completeProvisioning(context, db, municipality);
}

/**
 * Steps two and three, shared by the create and the retry so the two cannot
 * provision differently.
 *
 * `ensureMunicipalityOrganization` is what keeps a retry from creating a
 * duplicate: the slug is derived from the municipality's id, so a second
 * attempt adopts the organization the first one created rather than making
 * another.
 */
async function completeProvisioning(
  context: PlatformContext,
  db: SchemaDatabase,
  municipality: MunicipalityRecord,
): Promise<MunicipalityRecord> {
  try {
    const organization = await ensureMunicipalityOrganization(municipality);

    return await db.transaction(async (tx) => {
      const activated = await markMunicipalityActive(
        context,
        tx,
        municipality.id,
        organization.clerkOrgId,
      );

      await writeAuditLog(platformAuditContext(context), tx, {
        entityType: ENTITY_TYPE,
        entityId: activated.id,
        action: MUNICIPALITY_ACTIVATED,
        diff: buildAuditDiff(
          { status: municipality.status, clerkOrgId: municipality.clerkOrgId },
          { status: activated.status, clerkOrgId: activated.clerkOrgId },
        ),
      });

      return activated;
    });
  } catch (cause) {
    // Both steps are caught, not just the Clerk call. An activation that
    // rolls back leaves exactly the same thing behind as a Clerk outage does —
    // a committed `PROVISIONING` row — and reporting that one as a failed
    // request would hide the row the administrator has to retry, which is the
    // one outcome ADR-0005 exists to rule out. What went wrong is in the log
    // against this request's correlation id (§86, CODING_STANDARDS 7.1).
    const logger = await requestLogger();

    logger.error("Provisioning a municipality's second system failed", {
      municipalityId: municipality.id,
      status: municipality.status,
      detail: cause instanceof Error ? cause.message : String(cause),
    });

    return municipality;
  }
}
