import { AppError } from "@/lib/errors/app-error";

/**
 * The one answer for every domain id this municipality may not act on
 * (PRD §15, §79; CODING_STANDARDS 7.2).
 *
 * An id that exists nowhere, one belonging to another municipality and **one
 * naming a platform subdomain** are the same refusal, down to the body: the
 * module's lifecycle reads apply `municipality_id` and
 * `domain_type = 'CUSTOM_DOMAIN'` in the same predicate and answer `null` to
 * all three, so there is no path by which they could differ. Telling them apart
 * would answer "does this hostname exist, and is it yours" to somebody who may
 * not be told.
 *
 * Here rather than in the handler because #141's removal refuses the same three
 * things, and two spellings of one refusal is how they drift into being
 * distinguishable.
 */
export function missingDomain(id: string): AppError {
  return new AppError("NOT_FOUND", {
    detail: `No custom domain ${id} in this municipality`,
    logFields: { domainId: id },
  });
}
