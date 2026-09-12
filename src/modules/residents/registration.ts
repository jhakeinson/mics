import type { SchemaDatabase } from "@/db/client";
import type { BarangayScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { buildAuditDiff, writeAuditLog } from "@/modules/audit";
import { detectDuplicates, recordDuplicateDecisions } from "@/modules/duplicates";
import type { DuplicateScoringConfiguration } from "@/modules/duplicates/configuration";
import type { PossibleDuplicate } from "@/modules/duplicates/contract";

import { auditableResident } from "./auditable";
import type { RegisterResidentInput } from "./contract";
import { allocateResidentCode, insertResident, type ResidentRecord } from "./repository";

/**
 * §45's creation workflow, as the one transaction it has to be (PRD §84,
 * CODING_STANDARDS 4.2, 4.3).
 *
 * §45 draws the whole of it: validate the input, normalize it, run duplicate
 * detection, show the possible matches, take the user's confirmation, create
 * the resident, create the audit entry. The validation is the route's
 * (`registerResidentInput`); everything from the detection down is here, and
 * all of it is one transaction. There is no partial outcome in which a
 * resident exists and the code it spent, its audit row or the candidates it
 * raised do not — so all of them commit or none of them do, through the
 * `transactionalDb()` the route hands in. The default driver cannot open a
 * transaction at all (4.3).
 *
 * Nothing reaches another system, so unlike ADR-0005's municipality
 * provisioning there is no intermediate state to survive half a failure. This
 * is MICS-only, and therefore simply atomic.
 */

/** §46's entity type, in the PRD's own vocabulary (CODING_STANDARDS 9.3). */
export const RESIDENT_ENTITY_TYPE = "resident";

/** §37's event name for the write below. */
export const RESIDENT_REGISTERED = "resident.created";

/**
 * What the caller has established about §42's matching before the transaction
 * opens — or `null`, which is the capability being absent (#92, #94).
 *
 * `null` means the tenant does not have `duplicate_detection`, and the write
 * then takes the path it took before #92: for a registration, allocate, insert,
 * audit; for #94's correction, lock, update, audit — and no matching at all in
 * either. That is a capability nobody switched on, and it is not the same thing
 * as matching that was meant to run and failed — a failure refuses the write
 * (`detectDuplicates`, #92b).
 *
 * **One type for both writes**, because both establish the same two things in
 * the same place and for the same reasons; `residentDuplicateDetection` at the
 * route boundary is the single function that builds it. A second shape for the
 * edit would be a second place the capability, the configuration and the
 * confirmation could come apart, which is the reimplementation #94 exists to
 * avoid.
 *
 * The flag is evaluated at the route boundary rather than here because it is a
 * settings read and a registration runs under the resident code counter's write
 * lock — and because §33 wants the gate checked after the permission, which is
 * where the permission is checked.
 *
 * `configuration` is a parameter for the same reason it is a parameter of the
 * scorer: #98 layers municipality → platform → compiled-in over exactly this
 * seam, and a function that reached for `DEFAULT_DUPLICATE_SCORING` itself
 * would have to be rewritten rather than handed a different value.
 */
export type ResidentDuplicateDetection = {
  readonly configuration: DuplicateScoringConfiguration;
  /**
   * The candidates the clerk was shown and judged to be other people — §45's
   * "User Confirms" (§7's story 4), on a registration and on a correction
   * alike.
   *
   * Resident ids from the request, and therefore untrusted: they are
   * intersected with what detection finds on *this* submission, so they can
   * dismiss a warning and can never create one, widen a row set or name a
   * record outside the tenant (CODING_STANDARDS 1.1, 2.1). See
   * `duplicateConfirmation` for why the ids are echoed rather than a bare
   * "yes".
   */
  readonly acknowledged: readonly string[];
};

/**
 * What a registration answers with: the resident, or the reasons it was not
 * written (§43, §45).
 *
 * A discriminated union rather than a record and a thrown refusal, because
 * neither outcome is a failure. §43 is explicit that the system "assists
 * rather than blindly rejects": a possible duplicate is the system asking a
 * question it cannot answer on its own, and the clerk has three legitimate
 * replies — open the existing record, say it is a different person, or cancel.
 * An exception would make the candidates travel in an error body, which §85
 * has no room for and which would read to every caller as something having
 * gone wrong.
 */
export type ResidentRegistration =
  | { readonly outcome: "REGISTERED"; readonly resident: ResidentRecord }
  | {
      readonly outcome: "DUPLICATES_FOUND";
      readonly candidates: readonly PossibleDuplicate[];
    };

/**
 * Registers a resident in the actor's own barangay, and records it (§45,
 * §46) — unless §42's matching has something to say first.
 *
 * The context is a `BarangayScopedRequestContext`, so the barangay the record
 * is filed in is the actor's own and cannot be anything else — a
 * municipality-wide actor was refused at the route boundary, because a write
 * that had to be told which barangay would mean a barangay id in the request
 * (§14, §22.1, CODING_STANDARDS 1.1).
 *
 * **Detection comes before the code is allocated**, which is §45's own order
 * and also the cheaper one: `allocateResidentCode` holds a write lock on the
 * municipality's counter row for the rest of the transaction, and every other
 * registration in that municipality waits behind it. Running the trigram query
 * first keeps that lock held for the insert and the audit row alone.
 *
 * **A warning writes nothing.** The transaction commits having read; no code
 * is spent, no row is inserted and no candidate is recorded — a candidate row
 * names two residents and one of them does not exist yet. The pairs are
 * written on the submission that goes through.
 *
 * **A detection that fails writes nothing either** (#92b). `detectDuplicates`
 * rethrows, so the throw leaves this transaction and rolls it back — §84's
 * atomicity read strictly, the matching being part of what commits. The
 * argument, including the side of it that lost, is in `detectDuplicates`.
 *
 * **Every candidate must have been seen.** A submission is saved only when the
 * clerk acknowledged each candidate detection finds *now* — not when it
 * carries a blanket confirmation. A colleague registering a matching resident
 * while the dialog is open would otherwise slip past a warning nobody was
 * shown; instead the dialog is raised again with the candidate that appeared.
 *
 * The diff is built against `null`, which `buildAuditDiff` reads as a create:
 * the audit row names every detail supplied rather than a change from values
 * that never existed.
 */
export async function registerResident(
  context: BarangayScopedRequestContext,
  db: SchemaDatabase,
  input: RegisterResidentInput,
  detection: ResidentDuplicateDetection | null,
): Promise<ResidentRegistration> {
  return db.transaction(async (tx) => {
    const candidates =
      detection === null
        ? []
        : await detectDuplicates(
            context,
            tx,
            {
              ...input,
              // The record is not written yet, so there is no row to exclude
              // from matching and no pair that could already have been decided
              // about it (§45's order).
              residentId: null,
              barangayId: context.scope.barangayId,
            },
            detection.configuration,
          );

    const acknowledged = new Set(detection?.acknowledged ?? []);

    if (candidates.some((candidate) => !acknowledged.has(candidate.resident.id))) {
      return { outcome: "DUPLICATES_FOUND", candidates };
    }

    const residentCode = await allocateResidentCode(context, tx);
    const created = await insertResident(context, tx, input, residentCode);

    await writeAuditLog(context, tx, {
      entityType: RESIDENT_ENTITY_TYPE,
      entityId: created.id,
      // The event happened *to* a resident, so §46's barangay scope is the
      // record's own barangay — which here is also the actor's, and will not
      // be once Phase 7 lets a municipal administrator archive across them.
      barangayId: created.barangayId,
      action: RESIDENT_REGISTERED,
      diff: buildAuditDiff(null, auditableResident(created)),
    });

    // In the same transaction as the resident and the audit row, which is the
    // whole of §84 on this path: a record saved past a warning and a warning
    // with no record are both states nobody could explain afterwards. Which of
    // the pairs this settles and which it merely raises is the repository's —
    // it is the actor's scope that decides, not this function — and the record
    // just written is what carries the subject's own barangay to it.
    await recordDuplicateDecisions(context, tx, created, candidates);

    return { outcome: "REGISTERED", resident: created };
  });
}
