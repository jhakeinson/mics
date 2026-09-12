import { scopeAllowsBarangay, type MaybeScope } from "@/lib/auth/scope";

/**
 * Which duplicate a person is entitled to *settle*, as against which one they
 * are entitled to be *told about* (PRD §42, §44, §21.3, §22.1; #92, #93, #94).
 *
 * One predicate in one file, because three surfaces on opposite sides of the
 * request have to agree about it. `recordDuplicateDecisions` in
 * `./repository.ts` applies it when it writes the candidate row — a pair the
 * actor may settle is stored `NOT_DUPLICATE`, one they may not is stored
 * `PENDING` with nobody's name on it — and §43's dialog reads it to word the
 * sentence under its "this is a different person" button (#93), on the
 * registration form and on #94's edit form alike. A second copy at any of
 * those ends would eventually be the copy that tells a clerk they have
 * dismissed a pair the database is still holding for review, which is the one
 * thing that warning must never say.
 *
 * Pure, and free of the database, of the schema's status constants and of the
 * request context: the question is about a scope and two barangays, and every
 * caller already knows all three.
 */

/**
 * Whether proceeding past this candidate settles it (§7's story 4 and story
 * 18).
 *
 * A clerk who says "this is a different person" has said it about two records,
 * and is entitled to say it only when **both of them are inside their scope**.
 * That is one rule with two readings rather than two rules (#94):
 *
 * * A **barangay** actor's scope is their own barangay. A registration is
 *   always filed there — `requireResidentRegistrar` refuses an actor whose
 *   scope is the whole municipality — and an edit reached its record through
 *   `actorScoped`, so the subject is theirs either way and the open question is
 *   the candidate. A pair reaching outside the barangay belongs to neither
 *   barangay alone, which is why §21.3 gives the municipal employee
 *   `org:duplicate:read` without `org:duplicate:review`: it goes to §44's
 *   review, in front of the reader who can see both ends of it.
 * * A **municipality-wide** editor's scope holds every barangay of the tenant,
 *   so it holds both records and their decision is not constrained by a
 *   barangay. Nothing here says so specially; `scopeAllowsBarangay` answers
 *   `true` for both sides and the same conjunction settles the pair.
 *
 * `scopeAllowsBarangay` rather than a comparison spelled here, so "does this
 * scope reach that barangay" has one answer in the application
 * (CODING_STANDARDS 1.3, 1.4) — the same function `mayReadResidentIn` asks,
 * and the TypeScript half of the `pairWithinScope` predicate #95's queue is
 * read under. An absent scope reaches neither record and settles nothing.
 *
 * Both barangays are passed even though the subject's is, at both of today's
 * call sites, already known to be in scope. The rule is about the *pair*, and a
 * predicate that took only the candidate would be one that quietly stopped
 * being true the day a caller reached it with a subject it had not established
 * a scope over.
 */
export function settlesDuplicate(
  scope: MaybeScope,
  subjectBarangayId: string,
  candidateBarangayId: string,
): boolean {
  return (
    scopeAllowsBarangay(scope, subjectBarangayId) &&
    scopeAllowsBarangay(scope, candidateBarangayId)
  );
}
