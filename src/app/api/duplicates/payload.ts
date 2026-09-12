// The narrow files rather than `@/modules/duplicates`, which re-exports the
// repository and the database client with it. The types are erased, so the
// barrel would compile — but the queue's decision control imports this file
// for `DuplicateCandidatePayload`, and `tests/unit/client-server-boundary.test.ts`
// only scans files carrying the `"use client"` directive, so a value import
// added here later would reach the browser bundle and fail `pnpm build`
// outside the pull-request gate (CODING_STANDARDS 6.6).
import type {
  DuplicateCandidateResident,
  DuplicateSignalMatch,
} from "@/modules/duplicates/contract";
import type { DuplicateCandidatePair } from "@/modules/duplicates/repository";

/**
 * What §44's review queue puts on the wire (PRD §43, §44, §73; #95).
 *
 * No `municipalityId`. Every candidate in a response belongs to the hostname's
 * tenant, there was no parameter that could have named another, and echoing an
 * id back would suggest there had been (§14, CODING_STANDARDS 1.1).
 *
 * **The two records travel as `DuplicateCandidateResident`**, which is the same
 * shape §43's registration dialog is drawn from rather than a second, wider
 * one: the name, the date of birth, the barangay and the resident code, and
 * nothing else. §73's minimization was decided once for "what does somebody
 * judging *is this the same person* need to see", and a reviewer working a
 * backlog is further from these records than the clerk at the counter was, not
 * closer. The reasons travel instead, which is what makes the pair judgeable —
 * "the address matches" is the fact that helps, and the address itself is not.
 *
 * `residentA` and `residentB` keep the table's own canonical naming rather than
 * becoming "existing" and "new". Neither is new by the time it reaches this
 * queue, and the pair has no direction: which id sorts first is an accident of
 * when the two were minted (`duplicatePair`).
 *
 * The timestamp is serialized here rather than left to `Response.json` to turn
 * a `Date` into a string behind the type's back — the payload type is what a
 * caller parses, so it says string.
 */
export type DuplicateCandidatePayload = {
  id: string;
  /**
   * §42's score and the threshold that was in force when it was taken.
   *
   * Both, because one without the other is not a reading: the weights and the
   * cutoff are tunable (#98), so a score of 80 means nothing to a reviewer
   * unless they can see what it had to beat on the day it was measured. They
   * are the values stored against the pair, never recomputed on the way out.
   */
  score: number;
  threshold: number;
  /**
   * §42's "explain the reasons for a match", as they were recorded — the
   * stored explanation rather than one derived now, so a candidate raised last
   * month says why it was raised rather than why it would be.
   */
  signals: readonly DuplicateSignalMatch[];
  /** When the pair was raised, which is what tells a reviewer how long a piece
   * of work has been waiting. */
  detectedAt: string;
  residentA: DuplicateCandidateResident;
  residentB: DuplicateCandidateResident;
};

/**
 * What `GET /api/duplicates` answers with: one page of pending candidates, how
 * many the reader's scope reaches, and the window it actually used (§44, §82).
 *
 * `limit` and `offset` are echoed back from the repository's answer rather than
 * from the request, because they can differ: a page size above §82's ceiling
 * falls back to the ordinary page, so a caller that asked for a thousand
 * candidates is served twenty and these say so.
 *
 * There is no `status` on the page and no field to ask for one. §44's queue is
 * the *pending* candidates by definition — a decided pair has left it, which is
 * the whole point of recording a decision — so a parameter offering to list the
 * settled ones would be a different screen wearing this one's authorization.
 */
export type DuplicateQueuePayload = {
  candidates: DuplicateCandidatePayload[];
  total: number;
  limit: number;
  offset: number;
};

/**
 * One candidate as a caller sees it.
 *
 * A row and not a page, so the mapping is one line at the call site and this
 * file keeps its property of importing no value at all (see the note at the
 * top).
 *
 * `status` is deliberately dropped rather than forwarded. Every candidate on
 * this queue is `PENDING` — the repository's predicate says so — and a field
 * that could only ever hold one value invites a consumer to branch on it and
 * eventually to ask for another (`DuplicateQueuePayload`).
 */
export function duplicateCandidatePayload(
  candidate: DuplicateCandidatePair,
): DuplicateCandidatePayload {
  return {
    id: candidate.id,
    score: candidate.score,
    threshold: candidate.threshold,
    signals: candidate.signals,
    detectedAt: candidate.detectedAt.toISOString(),
    residentA: candidate.residentA,
    residentB: candidate.residentB,
  };
}
