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
 * #98's two halves are here for the reason detection is: both reach
 * `system_settings` through the database. What stayed in `configuration.ts` is
 * what a valid value *is*, which an editor and the unit tests can name without
 * a driver.
 */
export { DUPLICATE_DETECTION_FLAG } from "./capability";
export { detectDuplicates, type DuplicateDetectionSubject } from "./detection";
export { findDuplicateCandidate, recordDuplicateDecisions } from "./repository";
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
