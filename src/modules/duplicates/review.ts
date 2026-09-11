import type { SchemaDatabase } from "@/db/client";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { AppError } from "@/lib/errors/app-error";
import { buildAuditDiff, writeAuditLog } from "@/modules/audit";

import {
  isPendingDuplicateCandidate,
  lockDuplicateCandidate,
  markDuplicateCandidateDecided,
  type DuplicateCandidatePair,
} from "./repository";
import type { DuplicateDecisionInput } from "./review-contract";

/**
 * §44's decision, as the transaction it has to be (PRD §44, §46, §84;
 * CODING_STANDARDS 4.2, 4.3; #95).
 *
 * One function and not two, although §44 offers two judgements: *confirmed
 * duplicate* and *not a duplicate* are one act with two outcomes — somebody
 * looked at a pair and settled it — and they differ in nothing but the value
 * written. Two functions would be two places the audit entry, the conflict
 * rule and the locking could come apart, and the screen would still have to
 * choose between them from one control.
 *
 * **Recording the decision is not the merge.** `CONFIRMED_DUPLICATE` says
 * these two records are one person; collapsing them into a survivor is §53's
 * separate act on §21.3's separate `org:duplicate:merge`, and it is #96's.
 * Nothing here touches a resident row, which is why a barangay employee — who
 * holds `org:duplicate:review` and not `org:duplicate:merge` — may take this
 * decision at all.
 *
 * The write and §46's entry share one transaction through the
 * `transactionalDb()` the route hands in: a pair that left the queue with
 * nothing in the trail to say who decided it and which way is precisely the
 * failure §44's decisions exist to prevent, so neither half commits without
 * the other.
 */

/** §37's event name for the one write this file makes. */
export const DUPLICATE_CANDIDATE_ENTITY_TYPE = "duplicate_candidate";
export const DUPLICATE_CANDIDATE_REVIEWED = "duplicate_candidate.reviewed";

/**
 * Records a judgement against one pending candidate, with the reviewer and the
 * time (§44, §46).
 *
 * `null` for the four cases `lockDuplicateCandidate` does not separate — an id
 * that names nothing, one naming another municipality's candidate, one whose
 * pair reaches outside this actor's barangay, and one whose pair names a record
 * that has left the register. The caller reports the lot as §85's `NOT_FOUND`
 * (§15, CODING_STANDARDS 7.2).
 *
 * A candidate that has **already been decided** is refused rather than decided
 * again. A second decision would overwrite the first reviewer and the first
 * time with a later actor's — the one thing a recorded judgement must not do —
 * and it would append an audit row for a transition that did not happen (§46).
 * `CONFLICT` and not `NOT_FOUND`: the caller had this row on the queue they are
 * looking at, so telling them somebody else got there first discloses nothing
 * about anything they could not already see. It is what a reviewer sees when a
 * colleague settled the pair while their page was open, and the queue reloads
 * to the work that is actually left.
 *
 * The audit entry's **barangay is the pair's and not the actor's**, on the same
 * reasoning §46 is read with everywhere else in this codebase: the event
 * happened to a candidate, so the scope recorded is the entity's. A pair whose
 * two records are in one barangay is that barangay's event. A pair reaching
 * across two belongs to the municipality and to neither of them, and is
 * recorded with **no barangay at all** — which is the same reading
 * `scopeAllowsBarangay` takes of a null `barangay_id`, and the honest one: the
 * alternative is picking one of the two barangays, which would file the event
 * under a unit that owns half of it.
 *
 * The diff is the transition and nothing more. Which two residents the pair
 * names is the candidate row's own content and it survives — nothing ever
 * deletes one — so restating it here would be the trail storing a snapshot
 * where §46 asks for a change (`buildAuditDiff`).
 */
export async function reviewDuplicateCandidate(
  context: ScopedRequestContext,
  db: SchemaDatabase,
  id: string,
  { decision }: DuplicateDecisionInput,
): Promise<DuplicateCandidatePair | null> {
  return db.transaction(async (tx) => {
    const candidate = await lockDuplicateCandidate(context, tx, id);

    if (candidate === null) {
      return null;
    }

    if (!isPendingDuplicateCandidate(candidate)) {
      throw new AppError("CONFLICT", {
        detail: "That duplicate candidate has already been decided",
        logFields: { duplicateCandidateId: id, status: candidate.status },
      });
    }

    const decided = await markDuplicateCandidateDecided(context, tx, id, decision);

    await writeAuditLog(context, tx, {
      entityType: DUPLICATE_CANDIDATE_ENTITY_TYPE,
      entityId: decided.id,
      barangayId: pairBarangay(candidate),
      action: DUPLICATE_CANDIDATE_REVIEWED,
      diff: buildAuditDiff(
        { status: candidate.status },
        { status: decided.status },
      ),
    });

    return { ...candidate, status: decided.status };
  });
}

/**
 * The barangay §46 files the event under: the pair's, when the pair has one.
 *
 * `null` for a cross-barangay pair, which is not a gap — it is the statement
 * that the event belongs to the municipality rather than to either unit. See
 * the function above for why picking one would be worse than recording none.
 */
function pairBarangay(candidate: DuplicateCandidatePair): string | null {
  return candidate.residentA.barangayId === candidate.residentB.barangayId
    ? candidate.residentA.barangayId
    : null;
}
