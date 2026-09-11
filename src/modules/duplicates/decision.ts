/**
 * Which duplicate a person is entitled to *settle*, as against which one they
 * are entitled to be *told about* (PRD §42, §44, §21.3; #92, #93).
 *
 * One predicate in one file, because two surfaces on opposite sides of the
 * request have to agree about it. `recordDuplicateDecisions` in
 * `./repository.ts` applies it when it writes the candidate row — a pair the
 * actor may settle is stored `NOT_DUPLICATE`, one they may not is stored
 * `PENDING` with nobody's name on it — and §43's dialog reads it to word the
 * sentence under its "this is a different person" button (#93). A second copy
 * at either end would eventually be the copy that tells a clerk they have
 * dismissed a pair the database is still holding for review, which is the one
 * thing that warning must never say.
 *
 * Pure, and free of the database, of the schema's status constants and of the
 * request context: the question is about two barangays, and both callers
 * already know which two.
 */

/**
 * Whether proceeding past this candidate settles it (§7's story 4 and story
 * 18).
 *
 * A clerk who says "this is a different person" has said it about two records,
 * and is entitled to say it only when both of them are theirs. The write is
 * always filed in the actor's own barangay — `requireResidentRegistrar`
 * refuses an actor whose scope is the whole municipality — so the only open
 * question is whether the *candidate* is there too. A pair reaching outside it
 * belongs to neither barangay alone, which is why §21.3 gives the municipal
 * employee `org:duplicate:read` without `org:duplicate:review`: it goes to
 * §44's review, in front of the reader who can see both ends of it.
 */
export function settlesDuplicate(
  actorBarangayId: string,
  candidateBarangayId: string,
): boolean {
  return actorBarangayId === candidateBarangayId;
}
