import type { SchemaDatabase } from "@/db/client";
import type { PlatformContext } from "@/lib/api/platform-route";
import { AppError } from "@/lib/errors/app-error";
import { buildAuditDiff, writeAuditLog } from "@/modules/audit";

import { MUNICIPALITY_ENTITY_TYPE, platformAuditContext } from "./audit";
import type { UpdateMunicipalityInput } from "./contract";
import {
  applyMunicipalityPatch,
  findMunicipality,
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
 * The row is read inside the transaction the update runs in, so the before
 * values the trail claims are the ones the update was applied to.
 */
export async function updateMunicipality(
  context: PlatformContext,
  db: SchemaDatabase,
  id: string,
  patch: UpdateMunicipalityInput,
): Promise<MunicipalityRecord> {
  return db.transaction(async (tx) => {
    const previous = await findMunicipality(context, tx, id);

    if (previous === null) {
      throw missingMunicipality(id);
    }

    const updated = await applyMunicipalityPatch(context, tx, id, patch);

    if (updated === null) {
      // Read and gone within one transaction, which the read's row lock makes
      // vanishingly unlikely — but reporting it as anything but "not there"
      // would be a claim about a row we no longer have.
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
 * Moves an `ACTIVE` municipality to `ARCHIVED`, deleting nothing.
 *
 * Only from `ACTIVE`: a `PROVISIONING` municipality is ADR-0005's unfinished
 * row and is retried rather than withdrawn, and archiving an archived one again
 * would append an audit row for a change that did not happen. Both are a
 * conflict, and the guard lives in the `UPDATE` itself, so two administrators
 * archiving at once produce one archive and one refusal rather than two audit
 * rows saying the same thing.
 */
export async function archiveMunicipality(
  context: PlatformContext,
  db: SchemaDatabase,
  id: string,
): Promise<MunicipalityRecord> {
  return db.transaction(async (tx) => {
    const archived = await markMunicipalityArchived(context, tx, id);

    if (archived === null) {
      const existing = await findMunicipality(context, tx, id);

      if (existing === null) {
        throw missingMunicipality(id);
      }

      throw new AppError("CONFLICT", {
        detail: "Only an ACTIVE municipality can be archived",
        logFields: { municipalityId: id, status: existing.status },
      });
    }

    await writeAuditLog(platformAuditContext(context), tx, {
      entityType: MUNICIPALITY_ENTITY_TYPE,
      entityId: archived.id,
      action: MUNICIPALITY_ARCHIVED,
      // The guard on the `UPDATE` is what makes the before value known: the
      // statement only matched because the row was `ACTIVE`.
      diff: buildAuditDiff({ status: "ACTIVE" }, { status: archived.status }),
    });

    return archived;
  });
}

function missingMunicipality(id: string): AppError {
  return new AppError("NOT_FOUND", {
    detail: "No municipality with that id exists",
    logFields: { municipalityId: id },
  });
}
