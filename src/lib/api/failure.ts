import { headers as inboundHeaders } from "next/headers";

import { mapErrorToContract } from "@/lib/errors/map";
import { readParentCorrelationId } from "@/lib/logging/correlation";
import { correlationId, requestLogger } from "@/lib/logging/server";

import { apiFailure } from "./response";

/**
 * What every route wrapper does with a thrown value: decide what the caller is
 * told, and log the detail against the request's correlation id (§85, §86,
 * CODING_STANDARDS 7.1, 7.3).
 *
 * Extracted from `apiRoute` when the Clerk webhook needed a wrapper of its own
 * (§16.3). The two wrappers differ in what they require *before* the handler —
 * a resolved `RequestContext` for one, a verified Svix signature for the other
 * — and agree completely on what happens after it throws. A second copy of this
 * would be the copy whose log fields, or whose disclosure, drifted.
 */
export async function reportFailure(thrown: unknown, request: Request): Promise<Response> {
  // The id is read from the headers rather than from any context: the failure
  // being reported may be the refusal that means there is no context, and every
  // failure has to carry the id (§86).
  const mapped = mapErrorToContract(thrown, await correlationId());
  const logger = await requestLogger();
  // Present only when this request is a server component's self-call; it is
  // what joins this line to the render that provoked it (PRD §86).
  const parentCorrelationId = readParentCorrelationId(await inboundHeaders());

  logger[mapped.log.level](mapped.log.message, {
    ...mapped.log.fields,
    ...(parentCorrelationId === undefined ? {} : { parentCorrelationId }),
    method: request.method,
    // The pathname only: a query string can carry a search term, which is
    // resident data (PRD §73).
    path: new URL(request.url).pathname,
  });

  return apiFailure(mapped);
}
