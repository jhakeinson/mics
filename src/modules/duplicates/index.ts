/**
 * The duplicates module's public surface (PRD §41, §42, §44, §66; #92).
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
 * and the degrading wrapper beside it are the whole of what a caller needs.
 *
 * `lockDuplicateCandidate` and `markDuplicateCandidateDecided` are held back
 * for the same shape of reason (#95): they are the two halves of §44's
 * decision, and a caller that could reach either on its own could move a
 * candidate out of the queue without §46's entry — which is the one outcome
 * §84 puts them in a transaction to rule out. `reviewDuplicateCandidate` is
 * that transaction and is the whole of what a route needs.
 */
export { DUPLICATE_DETECTION_FLAG } from "./capability";
export {
  detectDuplicates,
  detectDuplicatesOrDegrade,
  type DuplicateDetectionSubject,
} from "./detection";
export {
  findDuplicateCandidate,
  listDuplicateCandidates,
  recordDuplicateDecisions,
  type DuplicateCandidatePage,
  type DuplicateCandidatePair,
} from "./repository";
export {
  reviewDuplicateCandidate,
  DUPLICATE_CANDIDATE_ENTITY_TYPE,
  DUPLICATE_CANDIDATE_REVIEWED,
} from "./review";
