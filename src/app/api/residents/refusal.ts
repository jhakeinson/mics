import { AppError } from "@/lib/errors/app-error";

/**
 * §79's refusal, written once for every handler on this resource (PRD §15,
 * §79, §85; CODING_STANDARDS 7.2; #97).
 *
 * Four handlers answer the same three cases with it — an id that names
 * nothing, one that names another municipality's resident, and one that names
 * a resident of a barangay this actor's scope does not reach — and the whole
 * requirement is that a caller cannot tell them apart. The repository does not
 * separate them, so each handler already sees one `null`; a *function* here is
 * what keeps the status, the body and the log line from drifting between the
 * read, the patch, the archive and the restore as the resource grows further
 * handlers.
 *
 * The detail names the id for the operator and never reaches the caller, who
 * is told only what `NOT_FOUND` says — which is the same thing in all three
 * cases (§85, CODING_STANDARDS 7.1).
 */
export function missingResident(id: string): AppError {
  return new AppError("NOT_FOUND", {
    detail: "No resident with that id is within this actor's scope",
    logFields: { residentId: id },
  });
}
