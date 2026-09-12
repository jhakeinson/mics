import type { SchemaDatabase } from "@/db/client";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { AppError } from "@/lib/errors/app-error";
import { buildAuditDiff, writeAuditLog } from "@/modules/audit";
import { RESIDENT_ENTITY_TYPE } from "@/modules/residents";
import {
  findResident,
  lockResident,
  markResidentMerged,
  updateResident,
  type ResidentRecord,
} from "@/modules/residents/repository";

import {
  RESIDENT_MERGE_FIELDS,
  contestedMergeFields,
  type MergeDuplicateInput,
  type MergeFieldValues,
  type ResidentMergeChoices,
  type ResidentMergeField,
} from "./merge-contract";
import {
  findDuplicateCandidateById,
  isConfirmedDuplicateCandidate,
  lockDuplicateCandidate,
  markCandidatesNamingResidentMerged,
  markDuplicateCandidateMerged,
  type DuplicateCandidatePair,
} from "./repository";

/**
 * §53's consolidation, as the one transaction it has to be (PRD §44, §46,
 * §53, §84; ADR-0006; CODING_STANDARDS 4.2, 4.3, 4.5; #96).
 *
 * A reviewer has judged that two records are one person (#95). This is the act
 * that follows and it is a different act on a different key: §21.3 gives
 * `org:duplicate:merge` to administrators and `org:duplicate:review` to the
 * barangay employee who takes the judgement, so somebody who may settle a pair
 * cannot necessarily collapse it. `src/app/api/duplicates/authorize.ts` is
 * where that is required and `role-matrix.ts` is where it is decided.
 *
 * **Nothing here destroys anything**, which is ADR-0006's decision and the
 * reason the registry can be consolidated at all. The survivor absorbs the
 * chosen values; the other record keeps its row, its own `resident_code`, its
 * own barangay, its own field values and every audit entry ever written
 * against it, takes status `MERGED` and points at the survivor. What it loses
 * is its place in the registry's lists, counts, searches and reports (#91's
 * `residentInCirculation`), and even that is not final: its id still resolves,
 * to the survivor (`findResidentOrSurvivor`). A government registry that lost
 * history when it tidied itself would not be one.
 *
 * **The survivor is chosen and never computed.** There is no tie-break here —
 * not the older record, not the more complete one, not a default selection on
 * the form. The surviving `resident_code` is the one already written on forms
 * and read out over the phone, and only a person can know which that is; a
 * rule would be the system guessing at something it cannot see, and a guess
 * accepted by a tired administrator is indistinguishable from a choice
 * (`mergeDuplicateInput`).
 *
 * **Every write is one transaction**, through the `transactionalDb()` the
 * route hands in — the default `neon-http` driver cannot open one (4.3). The
 * survivor's new values, the absorbed record's status and pointer, the
 * candidate's move to `MERGED`, every other pending candidate naming the
 * absorbed record, and §46's entry. Any of those committing without the others
 * is a registry in a state nobody chose: a survivor holding half the chosen
 * values, a pair collapsed with nothing in the trail to say who did it, or a
 * queue holding work about a record no list will show.
 */

/** §37's event name for the one write this file makes. */
export const RESIDENT_MERGED = "resident.merged";

/**
 * What a merge produced: both records as they now stand, the candidate it
 * settled, and the candidates it closed on the way.
 *
 * Both residents and not only the survivor, because the caller's own answer is
 * about the pair: the screen that sent this says which record survived and
 * which was absorbed, and a payload holding one of the two would make it guess
 * the other from the request it sent.
 */
export type DuplicateMergeSubject = {
  readonly candidate: DuplicateCandidatePair;
  /**
   * The two records whole, in the pair's canonical order — the order the
   * candidate stores them in and the queue shows them in, so the screen a
   * merger opens from the list puts the same record on the same side.
   */
  readonly residentA: ResidentRecord;
  readonly residentB: ResidentRecord;
};

export type ResidentMerge = {
  readonly candidate: DuplicateCandidatePair;
  readonly survivor: ResidentRecord;
  readonly mergedAway: ResidentRecord;
  /**
   * The other pending candidates this merge settled — pairs naming the record
   * it absorbed, which no queue would ever have shown again.
   *
   * Named on the answer as well as in the trail, because it is a consequence
   * the administrator did not ask for and should not have to discover: "this
   * also closed two other possible duplicates" is a sentence the screen can
   * say.
   */
  readonly resolvedCandidateIds: readonly string[];
};

/**
 * Merges the two records of one confirmed candidate (§53, §46).
 *
 * `null` for the cases `lockDuplicateCandidate` does not separate — an id that
 * names nothing, one naming another municipality's candidate, one whose pair
 * reaches outside this actor's barangay, and one whose pair names a record
 * that has left the register. The caller reports the lot as §85's `NOT_FOUND`
 * (§15, §79, CODING_STANDARDS 7.2).
 *
 * **A merge across municipalities cannot be attempted, and it is refused three
 * times over.** The candidate is read under `tenantOwned`, so a pair of
 * another municipality is already `null` here; the survivor and the absorbed
 * record are the two residents *that candidate names*, so no id from the
 * request selects a row; and `residents_merged_into_fk` is composite, so a
 * pointer at another municipality's resident is a row the database refuses
 * whatever reaches the column. Both records are within the actor's scope for
 * the same reason — `pairWithinScope` already refused a pair reaching outside
 * it, and each `lockResident` applies `actorScoped` again (§22.1, §61).
 *
 * A candidate that is **not `CONFIRMED_DUPLICATE`** is refused rather than
 * merged. `PENDING` has not been judged and merging it would collapse two
 * people on the strength of a score; `NOT_DUPLICATE` has been judged the other
 * way and merging it would overrule a reviewer with nothing recording that
 * anybody did; `MERGED` has already been consolidated. `CONFLICT` and not
 * `NOT_FOUND`, for `reviewDuplicateCandidate`'s reason: the caller reached
 * this pair from a list they can see, so telling them what state it is in
 * discloses nothing.
 *
 * A record that left circulation between the confirmation and the merge — an
 * archived one (§47), or one absorbed by a different merge first — is the same
 * `null` as an unknown candidate, because `pairInCirculation` is part of the
 * lock rather than a check made after it. That is deliberate: the queue an
 * administrator reached this from withholds such a pair too, so the set they
 * can see and the set they can merge are one set.
 */
export async function mergeDuplicateCandidate(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  id: string,
  input: MergeDuplicateInput,
): Promise<ResidentMerge | null> {
  return db.transaction(async (tx) => {
    const candidate = await lockDuplicateCandidate(context, tx, id);

    if (candidate === null) {
      return null;
    }

    if (!isConfirmedDuplicateCandidate(candidate)) {
      throw new AppError("CONFLICT", {
        detail: "Only a candidate confirmed as a duplicate can be merged",
        logFields: { duplicateCandidateId: id, status: candidate.status },
      });
    }

    const [survivor, mergedAway] = await lockPair(
      context,
      tx,
      candidate,
      input.survivorId,
    );

    if (survivor === null || mergedAway === null) {
      return null;
    }

    const values = chosenValues(survivor, mergedAway, input.choices);

    // The survivor first, so a merge that cannot write the chosen values has
    // withdrawn nothing: the order inside a transaction decides nothing about
    // what commits, but it decides which statement a constraint violation is
    // reported against, and "the survivor would not take these values" is the
    // more useful of the two.
    const merged = await updateResident(context, tx, survivor, values);
    const withdrawn = await markResidentMerged(context, tx, mergedAway, merged.id);
    const settled = await markDuplicateCandidateMerged(context, tx, candidate.id);
    const resolvedCandidateIds = await markCandidatesNamingResidentMerged(
      context,
      tx,
      withdrawn.id,
      candidate.id,
    );

    await writeAuditLog(context, tx, {
      entityType: RESIDENT_ENTITY_TYPE,
      /*
        The **survivor**, which is the record §46's reader will look the event
        up by: an auditor asked six months later why this resident's surname
        changed is holding the code that is still in circulation. The absorbed
        record is named in the diff rather than being a second entry — the
        ticket asks for one entry, and two would be two rows that could
        disagree about which of them survived.
      */
      entityId: merged.id,
      /*
        The barangay the event happened *in*, which is the records' and not the
        actor's: a municipal administrator merging two records of one barangay
        files the event there, which is where somebody reading that barangay's
        trail would look for it.

        `null` when the two records are in different barangays, which is
        `reviewDuplicateCandidate`'s rule applied to the same shape of event
        and for its reason: a consolidation reaching across two units belongs
        to the municipality and to neither of them, and filing it under the
        survivor's alone would put it in a trail that owns half of it while
        leaving the absorbed record's barangay with no entry saying its record
        left the register.
      */
      barangayId: mergeBarangay(merged, withdrawn),
      action: RESIDENT_MERGED,
      diff: buildAuditDiff(
        {
          ...residentMergeValues(survivor),
          mergedResidentId: null,
          mergedResidentCode: null,
          duplicateCandidateId: null,
          chosenFrom: null,
          agreedFields: null,
          resolvedCandidateIds: null,
        },
        {
          /*
            The survivor's field values before and after, which is the change
            §46 asks for: `buildAuditDiff` drops the fields the merge left
            alone, so `changed_fields` names what this consolidation actually
            moved rather than restating fourteen columns that mostly did not.
          */
          ...residentMergeValues(merged),
          /*
            Both records and which survived. The survivor is `entity_id`; this
            is the other one, by id *and* by the code it keeps — the code is
            what an old form carries, so an auditor holding one can find this
            entry without already knowing the row's uuid.
          */
          mergedResidentId: withdrawn.id,
          mergedResidentCode: withdrawn.residentCode,
          duplicateCandidateId: settled.id,
          /*
            **Every field-level choice**, which is the entry's whole point and
            is not derivable from the diff above: a field whose chosen value
            happened to equal what the survivor already held changes nothing
            and would leave no trace, and "the administrator looked at these
            two spellings and kept this one" is exactly the judgement §46's
            reader is asking about. The two keys are a judgement and an
            identity respectively — `chosenFrom` names the record each
            contested value was taken from, and `agreedFields` names the fields
            there was nothing to choose between — and together they cover
            §39's whole set, so a reader can tell "they picked this" from "both
            records said this".
          */
          chosenFrom: chosenFrom(survivor, mergedAway, input.choices),
          agreedFields: agreedFields(survivor, mergedAway),
          // The pairs this merge closed as a consequence rather than as its
          // subject. The actor is accountable for them leaving the register
          // too, and an empty list is written rather than omitted so a reader
          // can tell "none" from "this build did not record it".
          resolvedCandidateIds,
        },
      ),
    });

    return {
      candidate: { ...candidate, status: settled.status },
      survivor: merged,
      mergedAway: withdrawn,
      resolvedCandidateIds,
    };
  });
}

/**
 * Both records of one confirmed candidate, in full — what §53's screen puts
 * side by side (§44, §53, §73; #96).
 *
 * `null` for the cases the merge itself answers `null` for, plus one more: a
 * candidate that is not `CONFIRMED_DUPLICATE` has no merge screen, because
 * there is nothing here to do. That *is* a `NOT_FOUND` rather than the
 * `CONFLICT` the merge gives — the merge is refusing an act on a pair the
 * caller is looking at, and this is refusing to open a page that does not
 * exist for a pair in that state (§79, CODING_STANDARDS 7.2).
 *
 * **This is the widest view of two residents §73 permits anywhere, and the
 * ticket is why.** The queue shows a minimized pair — the name, the code, the
 * birth date and the barangay — because "is this the same person" is answered
 * from those. A merge is a different question: the administrator is choosing,
 * field by field, which record's spelling of a surname and which record's
 * address the register keeps, and a field they were not shown is a field the
 * merge would resolve without them. So both records travel whole, to the
 * holders of §21.3's `org:duplicate:merge` and to nobody else — which under
 * `role-matrix.ts` is the two administrator roles, both of which already hold
 * `org:resident:update` and can therefore read §51's mobile number on the
 * resident's own page.
 *
 * Two `findResident` calls rather than a join, so each record is read through
 * the registry's own scoped lookup and carries the record the caller could
 * fetch by id a moment later. `null` from either is the candidate's own
 * `null`: `pairWithinScope` has already refused a pair reaching outside this
 * actor's barangay, so a record they cannot read here is a state the candidate
 * read has ruled out and this is its answer if it ever is not.
 */
export async function findDuplicateMerge(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  id: string,
): Promise<DuplicateMergeSubject | null> {
  const candidate = await findDuplicateCandidateById(context, db, id);

  if (candidate === null || !isConfirmedDuplicateCandidate(candidate)) {
    return null;
  }

  const [residentA, residentB] = await Promise.all([
    findResident(context, db, candidate.residentA.id),
    findResident(context, db, candidate.residentB.id),
  ]);

  if (residentA === null || residentB === null) {
    return null;
  }

  return { candidate, residentA, residentB };
}

/**
 * The candidate's two records, locked, with the chosen survivor first.
 *
 * **Locked in the pair's canonical order and not in the caller's**, which is
 * the whole reason this is a function. Two administrators merging two pairs
 * that share a record would otherwise each hold the row the other is waiting
 * for, and PostgreSQL would resolve it by killing one transaction with a
 * deadlock — a 500 for an administrator who did nothing wrong. Taking the
 * locks in ascending id order means two transactions touching the same two
 * rows always queue rather than cross, and ascending id is the order
 * `duplicate_candidates` already stores a pair in (`duplicatePair`).
 *
 * **`input.survivorId` selects rather than fetches.** It is matched against
 * the two ids the *candidate* names, so a body naming a resident of another
 * barangay, of another municipality or of nobody cannot reach a row: it is a
 * refusal about this pair rather than a lookup. `VALIDATION_FAILED` with the
 * field named, because that is what it is — the caller sent a survivor that is
 * not one of the two records on the screen — and the browser can show it
 * against the control that has to change (§85, CODING_STANDARDS 2.4).
 *
 * `null` from either lock is the caller's `NOT_FOUND`. It is barely reachable
 * — the candidate's own lock already applied the scope and the circulation
 * predicate to both residents — but "barely reachable" is an argument about
 * the read above, and this is the answer for a record that is genuinely not
 * this actor's to touch.
 */
async function lockPair(
  context: ScopedRequestContext,
  tx: SchemaDatabase,
  candidate: DuplicateCandidatePair,
  survivorId: string,
): Promise<[ResidentRecord | null, ResidentRecord | null]> {
  const ids = [candidate.residentA.id, candidate.residentB.id];

  if (!ids.includes(survivorId)) {
    throw new AppError("VALIDATION_FAILED", {
      detail: "The chosen survivor is not one of this candidate's two records",
      logFields: { duplicateCandidateId: candidate.id, survivorId },
      fieldErrors: {
        survivorId: "Choose one of the two records shown on this page.",
      },
    });
  }

  // Sequential and not `Promise.all`: two `SELECT … FOR UPDATE` statements
  // issued at once on one connection are still serialised by the driver, but
  // in an order nothing here decides — and the order is the point.
  const [first, second] = ids.sort();
  const locked = [
    await lockResident(context, tx, first!),
    await lockResident(context, tx, second!),
  ];

  return [
    locked.find((record) => record?.id === survivorId) ?? null,
    locked.find((record) => record !== null && record.id !== survivorId) ?? null,
  ];
}

/**
 * The survivor's new values: the administrator's choice wherever the two
 * records disagree, and the value they already share everywhere else (§53).
 *
 * **A choice is required for every contested field**, which is the acceptance
 * criterion and is enforced here rather than only on the form: a body missing
 * one is refused with the field named, so an older browser, a script or a form
 * that lost an input cannot produce a merge in which the server quietly picked
 * a side. Uncontested fields need no choice and accepting one for them costs
 * nothing — both records hold the same value — so they are not refused either;
 * what is refused is a choice naming a record that is not one of the two.
 *
 * **The values are read off the rows and never off the request.** The caller
 * names a record, this reads that record's column. A merge that took values
 * from the body would be an *edit* wearing `org:duplicate:merge` — a third
 * spelling of the surname that neither record ever held, written by somebody
 * who may not hold `org:resident:update` (`residentMergeChoices` says the same
 * from the contract's side).
 *
 * Every field is written, including the ones both records agree on, and that
 * is deliberate rather than wasteful: `updateResident` recomputes ADR-0007's
 * `normalized_name` and `normalized_phone` from the fields a patch mentions,
 * so a merge that mentioned only what changed would be a merge whose survivor
 * is correct on their own page and stale in §51's search. `buildAuditDiff`
 * still drops what did not move, so the trail is a diff and not a snapshot.
 */
function chosenValues(
  survivor: ResidentRecord,
  mergedAway: ResidentRecord,
  choices: ResidentMergeChoices,
): Partial<Pick<ResidentRecord, ResidentMergeField>> {
  const values: Partial<Pick<ResidentRecord, ResidentMergeField>> = {};

  for (const field of RESIDENT_MERGE_FIELDS) {
    copyField(values, field, sourceFor(survivor, mergedAway, choices, field));
  }

  return values;
}

/**
 * One field, copied from the record it was chosen from with its own type
 * intact.
 *
 * A generic assignment rather than `values[field] = source[field]` at the call
 * site, which TypeScript cannot check: over a union of fourteen keys the
 * left-hand type is the *intersection* of the fourteen value types and the
 * right-hand one their union, so the only way to write it there is a cast —
 * and a cast is exactly what must not stand between §39's enums and the column
 * they are written to. Bound to one key at a time, it is checkable.
 */
function copyField<F extends ResidentMergeField>(
  values: Partial<Pick<ResidentRecord, F>>,
  field: F,
  source: ResidentRecord,
): void {
  values[field] = source[field];
}

/**
 * Which of the two records one field's value comes from.
 *
 * The survivor when the two agree — there is nothing to choose and no choice
 * to look for — and otherwise the record the administrator named, refused when
 * they named neither or named nothing at all.
 */
function sourceFor(
  survivor: ResidentRecord,
  mergedAway: ResidentRecord,
  choices: ResidentMergeChoices,
  field: ResidentMergeField,
): ResidentRecord {
  if (survivor[field] === mergedAway[field]) {
    return survivor;
  }

  const chosen = choices[field];

  if (chosen === undefined) {
    throw new AppError("VALIDATION_FAILED", {
      detail: "A contested field was merged without a choice",
      logFields: { field },
      fieldErrors: { [field]: "Choose which record this detail comes from." },
    });
  }

  if (chosen !== survivor.id && chosen !== mergedAway.id) {
    throw new AppError("VALIDATION_FAILED", {
      detail: "A field was taken from a record this candidate does not name",
      logFields: { field, chosen },
      fieldErrors: { [field]: "Choose one of the two records shown on this page." },
    });
  }

  return chosen === survivor.id ? survivor : mergedAway;
}

/**
 * §39's fields of one record, as the pair's comparison reads them.
 *
 * Shared by the audit diff, by `contestedMergeFields` and by the merge
 * screen's own payload, so what the trail records as having changed, what the
 * server required a choice for and what the administrator was actually asked
 * about are all read off the same columns.
 */
export function residentMergeValues(resident: ResidentRecord): MergeFieldValues {
  // The assertion is over the *key set* and nothing else:
  // `Object.fromEntries` cannot know the entries came from a total tuple, and
  // every value is already `string | null` by `ResidentRecord`'s own types.
  return Object.fromEntries(
    RESIDENT_MERGE_FIELDS.map((field) => [field, resident[field]]),
  ) as MergeFieldValues;
}

/** The record each contested field's value was taken from, by id (§46). */
function chosenFrom(
  survivor: ResidentRecord,
  mergedAway: ResidentRecord,
  choices: ResidentMergeChoices,
): Record<string, string> {
  const contested = contestedMergeFields(
    residentMergeValues(survivor),
    residentMergeValues(mergedAway),
  );

  return Object.fromEntries(
    contested.map((field) => [
      field,
      sourceFor(survivor, mergedAway, choices, field).id,
    ]),
  );
}

/** The fields the two records already agreed on, so no choice was called for. */
function agreedFields(
  survivor: ResidentRecord,
  mergedAway: ResidentRecord,
): string[] {
  const contested = new Set<string>(
    contestedMergeFields(residentMergeValues(survivor), residentMergeValues(mergedAway)),
  );

  return RESIDENT_MERGE_FIELDS.filter((field) => !contested.has(field));
}

/**
 * The barangay §46 files a merge under: the records', when the two share one.
 *
 * `null` for a cross-barangay consolidation, which is not a gap — it is the
 * statement that the event belongs to the municipality rather than to either
 * unit. `pairBarangay` in `./review.ts` is the same rule about the same pair,
 * and the two agree deliberately: a reviewer's judgement and the merge that
 * follows it are filed in the same place, so reading one barangay's trail
 * shows both halves of a consolidation or neither.
 */
function mergeBarangay(
  survivor: ResidentRecord,
  mergedAway: ResidentRecord,
): string | null {
  return survivor.barangayId === mergedAway.barangayId ? survivor.barangayId : null;
}
