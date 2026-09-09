import { z } from "zod";

/**
 * Route parameters, parsed before they reach a query (PRD §85,
 * CODING_STANDARDS 2.1, 2.4).
 *
 * A path segment is untrusted input like any other: an unparseable id reaching
 * Postgres is a driver error and a 500 rather than the error contract's
 * answer. One helper rather than a schema per route family, so a new
 * `/[id]/…` surface cannot ship without the parse by simply forgetting to copy
 * one.
 */

const uuidSchema = z.uuid();

/**
 * One UUID out of a route's parameters, by name.
 *
 * The name is a parameter because a route may carry more than one — §36's
 * override is written at
 * `/api/platform/feature-flags/[key]/municipalities/[municipalityId]` — and
 * because naming it at the call site is what makes the parse read as "this
 * segment, as a UUID" rather than "the id".
 */
export async function uuidRouteParam<Name extends string>(
  params: Promise<Record<Name, string>>,
  name: Name,
): Promise<string> {
  return uuidSchema.parse((await params)[name]);
}
