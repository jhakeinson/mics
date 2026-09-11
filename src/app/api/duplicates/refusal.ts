import { AppError } from "@/lib/errors/app-error";

/**
 * The queue's refusal, written once for every handler on this resource
 * (PRD §15, §79, §85; CODING_STANDARDS 7.2; #95).
 *
 * Four cases answered identically — an id that names nothing, one naming
 * another municipality's candidate, one whose pair reaches outside this
 * actor's barangay, and one whose pair names a record that has left the
 * register — and the whole requirement is that a caller cannot tell them
 * apart. The repository does not separate them, so a handler already sees one
 * `null`; a function here is what keeps the status, the body and the log line
 * from drifting as the resource grows further handlers (#96's merge is the
 * next one).
 *
 * The detail names the id for the operator and never reaches the caller, who is
 * told only what `NOT_FOUND` says — the same thing in all three cases (§85,
 * CODING_STANDARDS 7.1).
 */
export function missingDuplicateCandidate(id: string): AppError {
  return new AppError("NOT_FOUND", {
    detail: "No duplicate candidate with that id is within this actor's scope",
    logFields: { duplicateCandidateId: id },
  });
}
