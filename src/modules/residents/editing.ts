import type { SchemaDatabase } from "@/db/client";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { AppError } from "@/lib/errors/app-error";
import { writeAuditLog } from "@/modules/audit";
import { detectDuplicates, recordDuplicateDecisions } from "@/modules/duplicates";
import type { PossibleDuplicate } from "@/modules/duplicates/contract";

import { auditableEditDiff } from "./auditable";
import type { UpdateResidentInput } from "./contract";
import {
  patchedDetectionSubject,
  patchMovesDetectionSignals,
} from "./detection-subject";
import {
  RESIDENT_ENTITY_TYPE,
  type ResidentDuplicateDetection,
} from "./registration";
import { lockResident, updateResident, type ResidentRecord } from "./repository";

/**
 * Correcting a resident's record, as the one transaction it has to be (PRD
 * §39, §42, §44, §46, §84; CODING_STANDARDS 4.2, 4.3; #74, #94).
 *
 * Six statements and no partial outcome: the lock on the row, §42's matching
 * against the record as it *would be*, the update, the read-back, §46's audit
 * entry and §44's candidate rows. A change with nobody attributable is the same
 * data-integrity failure a resident with no creation row is — worse, in fact,
 * because a correction is the event an auditor is most often asked to explain —
 * and a correction saved past a warning is the failure #92 put the registration
 * in one transaction to rule out. So all of it commits or rolls back together,
 * through the `transactionalDb()` the route hands in. The default driver cannot
 * open a transaction at all (4.3).
 *
 * **#94 is reuse and not a second implementation.** The scoring, the retrieval,
 * the candidate storage, the capability gate, the dialog and the rule about
 * whose pair it is to decide are all §45's, reached from here with a different
 * subject: `registerResident` detects an input that has no row yet, and this
 * detects the row merged with the patch. Nothing about matching is written
 * twice, which is why this file gained a parameter and a branch rather than a
 * copy of `./registration.ts`.
 */

/** §37's event name for the write below, beside `resident.created`. */
export const RESIDENT_UPDATED = "resident.updated";

/**
 * What a correction answers with: the corrected record, or the residents it may
 * now be (§43, §44; #94).
 *
 * The same discriminated union `ResidentRegistration` is, for the same reason
 * and deliberately in the same shape: a possible duplicate is §43's question
 * rather than a failure, and a clerk has the same three replies to it whichever
 * write raised it. A caller that branched on `outcome` for a registration
 * branches on it identically here.
 *
 * `barangayId` travels on the warning because the pair's fate turns on both
 * barangays and the caller has neither: it is the record's own, which for a
 * municipality-wide editor is not the actor's at all. §43's dialog is worded
 * from it (`settlesDuplicate`).
 */
export type ResidentEdit =
  | { readonly outcome: "UPDATED"; readonly resident: ResidentRecord }
  | {
      readonly outcome: "DUPLICATES_FOUND";
      readonly barangayId: string;
      readonly candidates: readonly PossibleDuplicate[];
    };

/**
 * Applies a patch to one of the tenant's residents, and records what moved
 * (§39, §42, §44, §46) — unless §42's matching has something to say first.
 *
 * `null` for all three of §79's cases at once, because `lockResident`
 * carries `findResident`'s predicate and does not separate them — see that
 * function. The caller turns it into §85's `NOT_FOUND`.
 *
 * A `ScopedRequestContext` and not the `BarangayScopedRequestContext` a
 * registration takes: an edit is told which record by its id, so the scope is
 * a predicate over rows rather than a barangay to write, and `actorScoped`
 * makes it §78's reading. The argument is
 * `src/app/api/residents/authorize.ts`'s, at the boundary that applies it.
 *
 * The lock is taken first and everything after it runs while it is held. That
 * is what makes the read-merge-write below safe: `normalized_name` is derived
 * from four columns, so the patch has to be merged over values that cannot
 * change underneath it (see `lockResident`). It is also what makes the matching
 * honest — the record detection scored cannot be corrected by somebody else
 * between the scoring and the update.
 *
 * The diff is `auditableEditDiff`'s: the two full projections compared, plus
 * the contact number named without its value. Comparing projections rather
 * than reading the patch is what makes `changed_fields` honest — a field
 * resent with its current value is not a change, and a cleared optional
 * detail is. A diff of `null` still writes the row, because that an actor
 * invoked the mutation is itself the auditable fact
 * (`@/modules/audit`'s writer).
 *
 * **An archived record is refused rather than corrected** (§47; #97). The lock
 * reaches one now — the record's own page became readable, which is what #97
 * opened — so the refusal is here, where the lifecycle question belongs, rather
 * than hidden in a predicate that would answer it as "no such resident".
 * `CONFLICT` and not `NOT_FOUND`: this caller can read the record, so its state
 * is not something a refusal discloses, and "restore it first" is an answer
 * they can act on. The screen matches it by offering no edit surface for an
 * archived record, and the route refuses independently of the screen
 * (CODING_STANDARDS 1.6).
 *
 * **A merged record is refused as well, and §47's check does not catch it**
 * (§44, §53; ADR-0006; #96). It is not soft-deleted — §44's merge keeps the
 * absorbed row whole — so `archived` is null for it and `updateResident`'s own
 * `deleted_at is null` would let the statement through. An edit would then
 * silently correct a record the registry has consolidated into another, under
 * a name a merge already resolved, and the correction would be invisible in
 * every list. The record the caller means is the survivor, which
 * `GET /api/residents/<id>` already answers with, so `CONFLICT` rather than
 * `NOT_FOUND`: they can read this row, and "correct the surviving record
 * instead" is an answer they can act on.
 *
 * ## §42's matching, on the correction (#94)
 *
 * **It scores the patched record, not the stored one.** A clerk fixing a
 * misspelled surname has made the record somebody it was not a moment ago, and
 * detecting against what is still in the column would match on the misspelling
 * — the one name nobody else in the registry has. `patchedDetectionSubject` is
 * the merge, and it is pure and separately tested.
 *
 * **It runs when the patch moves something §42 reads — or when the clerk has
 * answered a warning.** An edit that corrects a civil status, a citizenship or
 * an email changes nothing the scorer consumes, so there is no matching to
 * re-run, no pair to re-raise and no trigram query against the tenant's
 * residents. `patchMovesDetectionSignals` is that question, and it also records
 * the one place #94's acceptance criteria are not honoured to the letter. (The
 * *settings* read behind `configuration` is the route's and is already paid;
 * `residentDuplicateDetection` says why it is not gated on this too.)
 *
 * **An acknowledgement runs it whatever the patch moves**, and that second arm
 * is not belt and braces. The dialog's *proceed* resends the same patch, so a
 * colleague who writes the corrected value onto the record while the dialog is
 * open leaves the confirmation arriving against a patch that now moves nothing
 * — and gating on the patch alone would apply the correction, skip the
 * matching and silently drop the `NOT_DUPLICATE` the clerk had just recorded,
 * so the pair would be raised again by the next edit. An acknowledgement is a
 * statement about *pairs* rather than about fields; the trigger decides whether
 * to go looking, and it is never what decides whether to honour an answer.
 * `acknowledgedDuplicates` defaults to empty, so an ordinary correction is
 * unaffected (`duplicateConfirmation`).
 *
 * **A warning writes nothing.** The transaction commits having read: the row is
 * not updated, no audit entry is appended and no candidate is recorded, which
 * is "editing a resident into a near-duplicate answers with the candidates and
 * writes no change" read strictly. The `for update` lock is released with the
 * transaction, as it would be either way.
 *
 * **Every candidate must have been seen**, exactly as on registration — a
 * colleague can file a matching resident while the dialog is open, and a
 * blanket confirmation would save past a warning nobody read. The dialog is
 * raised again with the candidate that appeared.
 *
 * **The two self-exclusions are `findSimilarResidents`'s** and are why
 * `residentId` is on the subject at all: the record being edited is never a
 * candidate against itself, and neither is one it has already been judged
 * against. The create path passes `null` there because it has neither.
 *
 * **A detection that fails takes the correction down with it** (#92b), by the
 * same reasoning and the same rethrow it takes the registration down with.
 */
export async function editResident(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  id: string,
  patch: UpdateResidentInput,
  detection: ResidentDuplicateDetection | null,
): Promise<ResidentEdit | null> {
  return db.transaction(async (tx) => {
    const current = await lockResident(context, tx, id);

    if (current === null) {
      return null;
    }

    if (current.archived !== null) {
      throw new AppError("CONFLICT", {
        detail: "An archived resident's record cannot be edited",
        logFields: { residentId: id },
      });
    }

    if (current.mergedIntoId !== null) {
      throw new AppError("CONFLICT", {
        detail: "A merged resident's record cannot be edited",
        logFields: { residentId: id, mergedIntoId: current.mergedIntoId },
      });
    }

    const acknowledged = new Set(detection?.acknowledged ?? []);

    const candidates =
      detection === null ||
      (acknowledged.size === 0 && !patchMovesDetectionSignals(current, patch))
        ? []
        : await detectDuplicates(
            context,
            tx,
            patchedDetectionSubject(current, patch),
            detection.configuration,
          );

    if (candidates.some((candidate) => !acknowledged.has(candidate.resident.id))) {
      return {
        outcome: "DUPLICATES_FOUND",
        barangayId: current.barangayId,
        candidates,
      };
    }

    const updated = await updateResident(context, tx, current, patch);

    await writeAuditLog(context, tx, {
      entityType: RESIDENT_ENTITY_TYPE,
      entityId: updated.id,
      // The event happened *to* a resident, so §46's barangay scope is the
      // record's own — which for a municipality-wide actor is not the actor's
      // at all, and is the reason this is read off the record rather than off
      // the context.
      barangayId: updated.barangayId,
      action: RESIDENT_UPDATED,
      diff: auditableEditDiff(current, updated),
    });

    // In the same transaction as the update and its audit row, which is the
    // whole of §84 on this path: a correction saved past a warning and a
    // warning with no correction are both states nobody could explain
    // afterwards. Which of the pairs this settles and which it merely raises is
    // the repository's — it is the actor's scope that decides, not this
    // function — and the record carries the subject's own barangay to it.
    await recordDuplicateDecisions(context, tx, updated, candidates);

    return { outcome: "UPDATED", resident: updated };
  });
}
