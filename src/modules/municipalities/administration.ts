import type { SchemaDatabase } from "@/db/client";
import type { PlatformContext } from "@/lib/api/platform-route";
import { AppError } from "@/lib/errors/app-error";
import { buildAuditDiff, platformAuditContext, writeAuditLog } from "@/modules/audit";

import { MUNICIPALITY_ENTITY_TYPE } from "./audit";
import type { UpdateMunicipalityInput } from "./contract";
import {
  applyMunicipalityPatch,
  lockMunicipality,
  markMunicipalityArchived,
  type MunicipalityRecord,
} from "./repository";

/**
 * The two things a super administrator does to a municipality that already
 * exists (PRD §57, §21.4): correct its details, and withdraw it.
 *
 * Both are one transaction holding the mutation and its audit row (§84,
 * CODING_STANDARDS 4.2), and neither calls Clerk. That is the difference from
 * ADR-0005: provisioning spans two systems and needs an intermediate state to
 * survive one of them failing, while an edit and an archive are MICS-only and
 * so are simply atomic. The Clerk organization outlives an archive on purpose —
 * §57 keeps tenant identity independent of the municipality's details, and a
 * withdrawn tenant whose organization was deleted could not be read back.
 */

/** §37's event names for the two writes this file makes. */
export const MUNICIPALITY_UPDATED = "municipality.updated";
export const MUNICIPALITY_ARCHIVED = "municipality.archived";

/**
 * Applies §57's editable details and audits exactly what moved.
 *
 * The diff is built from the *patch* rather than from the updated row: the row
 * carries columns no edit touched and an `updated_at` every edit bumps, and
 * `previous_values`, `new_values` and `changed_fields` are meant to name the
 * fields the administrator changed (§46). `buildAuditDiff` then drops the keys
 * that were sent but were already equal, so re-submitting an unchanged form
 * records no field change.
 *
 * An `ARCHIVED` municipality is refused. Its details are what the trail and any
 * later reading of its records are interpreted against, and editing them after
 * the withdrawal would rewrite that reading — which is the same reason §47
 * archives rather than deletes. A `PROVISIONING` one may be edited: a typo is
 * exactly what an administrator would want to fix before retrying it.
 */
export async function updateMunicipality(
  context: PlatformContext,
  db: SchemaDatabase,
  id: string,
  patch: UpdateMunicipalityInput,
): Promise<MunicipalityRecord> {
  return db.transaction(async (tx) => {
    const previous = await lockUnarchived(context, tx, id, "edited");

    const updated = await applyMunicipalityPatch(context, tx, id, patch);

    if (updated === null) {
      // The lock is held, so this cannot happen; reporting it as anything but
      // "not there" would be a claim about a row we no longer have.
      throw missingMunicipality(id);
    }

    await writeAuditLog(platformAuditContext(context), tx, {
      entityType: MUNICIPALITY_ENTITY_TYPE,
      entityId: updated.id,
      action: MUNICIPALITY_UPDATED,
      diff: buildAuditDiff(previous, patch),
    });

    return updated;
  });
}

/**
 * Moves a municipality to `ARCHIVED`, deleting nothing.
 *
 * A `PROVISIONING` municipality may be withdrawn as well as an `ACTIVE` one:
 * ADR-0005's intermediate state can be reached and stayed in, and leaving the
 * only way out of it a retry that keeps failing would make an unusable row
 * permanent. Archiving one that is already `ARCHIVED` is refused, because
 * appending an audit row for a change that did not happen is exactly what §46's
 * diff is meant to rule out.
 *
 * The state is read under the row's write lock, so two administrators archiving
 * at once produce one archive and one refusal rather than two audit rows saying
 * the same thing.
 */
export async function archiveMunicipality(
  context: PlatformContext,
  db: SchemaDatabase,
  id: string,
): Promise<MunicipalityRecord> {
  return db.transaction(async (tx) => {
    const previous = await lockUnarchived(context, tx, id, "archived");
    const archived = await markMunicipalityArchived(context, tx, id);

    if (archived === null) {
      throw missingMunicipality(id);
    }

    await writeAuditLog(platformAuditContext(context), tx, {
      entityType: MUNICIPALITY_ENTITY_TYPE,
      entityId: archived.id,
      action: MUNICIPALITY_ARCHIVED,
      diff: buildAuditDiff({ status: previous.status }, { status: archived.status }),
    });

    return archived;
  });
}

/**
 * Takes the row's write lock and refuses an archived one, which is the guard
 * both operations share: an archive is the end of a municipality's editable
 * life (§47), and the lock is what makes the before value the audit row claims
 * the one the mutation was applied to.
 */
async function lockUnarchived(
  context: PlatformContext,
  tx: SchemaDatabase,
  id: string,
  attempted: string,
): Promise<MunicipalityRecord> {
  const municipality = await lockMunicipality(context, tx, id);

  if (municipality === null) {
    throw missingMunicipality(id);
  }

  if (municipality.status === "ARCHIVED") {
    throw new AppError("CONFLICT", {
      detail: `An archived municipality cannot be ${attempted}`,
      logFields: { municipalityId: id, status: municipality.status },
    });
  }

  return municipality;
}

function missingMunicipality(id: string): AppError {
  return new AppError("NOT_FOUND", {
    detail: "No municipality with that id exists",
    logFields: { municipalityId: id },
  });
}
