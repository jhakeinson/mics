/**
 * The duplicates module's public surface (PRD §41, §42, §44, §66; #92, #98).
 *
 * `contract.ts`, `configuration.ts`, `scoring.ts`, `pair.ts` and `trigram.ts`
 * are deliberately **not** re-exported through here. They are the pure files
 * the duplicate dialog's `"use client"` code (#93) and the unit tests import,
 * and a barrel that also re-exports the repository would pull the database
 * client and the `pg` driver into the browser bundle
 * (CODING_STANDARDS 6.6). A client component imports
 * `@/modules/duplicates/contract`; the server imports this.
 *
 * `findSimilarResidents` is not exported either. It is half a detection — rows
 * with no scores and no threshold applied — and a caller that could reach it
 * would be able to read a page of the municipality's residents through a
 * surface whose authorization was written for a *warning*. `detectDuplicates`
 * is the whole of what a caller needs, and since #92b it is also the only
 * shape detection has: there is no second entry point that survives a failure.
 *
 * `lockDuplicateCandidate` and `markDuplicateCandidateDecided` are held back
 * for the same shape of reason (#95): they are the two halves of §44's
 * decision, and a caller that could reach either on its own could move a
 * candidate out of the queue without §46's entry — which is the one outcome
 * §84 puts them in a transaction to rule out. `reviewDuplicateCandidate` is
 * that transaction and is the whole of what a route needs.
 *
 * `merge-contract.ts` stays out with the other pure files and for their
 * reason: §53's screen chooses field by field in `"use client"` code, so what
 * a choice *is* has to be importable without the driver. `mergeDuplicateCandidate`
 * and `findDuplicateMerge` are here, and the repository halves they are built
 * from — `findDuplicateCandidateById`, `lockDuplicateCandidate`,
 * `markDuplicateCandidateMerged`, `markCandidatesNamingResidentMerged` — are
 * withheld exactly as the decision's are (#96): each is one part of §53's
 * transaction, and a caller reaching any of them alone could withdraw a
 * resident from the register with no survivor holding the chosen values, or
 * settle a candidate with nothing in §46's trail saying which record survived.
 *
 * #98's two halves are here for the reason detection is: both reach
 * `system_settings` through the database. What stayed in `configuration.ts` is
 * what a valid value *is*, which an editor and the unit tests can name without
 * a driver.
 */
export { DUPLICATE_DETECTION_FLAG } from "./capability";
export { detectDuplicates, type DuplicateDetectionSubject } from "./detection";
export {
  countPendingDuplicateCandidates,
  findDuplicateCandidate,
  listDuplicateCandidates,
  /**
   * §53's potential-duplicates report (#130).
   *
   * Here although the two lists above deliberately fix their status, and the
   * function's own docstring is where the difference is argued: #95's
   * objection to a status parameter was that the review queue and the
   * consolidation list sit behind two different grants, so one read reachable
   * at either would disclose the second screen's rows to the first screen's
   * reader. §53's reports are all behind `org:report:read`, so there is no
   * second authorization for the parameter to escape into — and the columns
   * disclosed are the queue's own minimized set whatever status is asked for.
   */
  listDuplicateCandidatesByStatus,
  listDuplicateMerges,
  recordDuplicateDecisions,
  type DuplicateCandidatePage,
  type DuplicateCandidatePair,
} from "./repository";
export {
  findDuplicateMerge,
  mergeDuplicateCandidate,
  residentMergeValues,
  RESIDENT_MERGED,
  type DuplicateMergeSubject,
  type ResidentMerge,
} from "./merge";
export {
  reviewDuplicateCandidate,
  DUPLICATE_CANDIDATE_ENTITY_TYPE,
  DUPLICATE_CANDIDATE_REVIEWED,
} from "./review";
export {
  duplicateScoringConfiguration,
  duplicateScoringSeeds,
  resolveDuplicateScoring,
  DUPLICATE_NAME_SIMILARITY_FLOOR_SETTING,
  DUPLICATE_SCORING_SETTINGS,
  DUPLICATE_THRESHOLD_SETTING,
  duplicateWeightSetting,
  type DuplicateScoringSource,
  type ResolvedDuplicateScoring,
  type ResolvedDuplicateValue,
} from "./scoring-settings";
export {
  updateDuplicateScoring,
  DUPLICATE_SCORING_ENTITY_TYPE,
  DUPLICATE_SCORING_UPDATED,
  type DuplicateScoringWrite,
} from "./scoring-administration";
