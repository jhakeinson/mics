import { mapErrorToContract } from "@/lib/errors/map";
import { correlationId, requestLogger } from "@/lib/logging/server";

import { apiFailure } from "./response";

/**
 * Wraps a route handler so no thrown value leaves the process as a framework
 * error page or a stack trace: the mapper decides what the caller is told, and
 * the detail is logged here against the request's correlation id
 * (CODING_STANDARDS 7.1, 7.3).
 *
 * The handler keeps Next's own signature, so `RouteContext` params and the
 * generated route types still apply at the call site.
 */
export function apiRoute<Args extends unknown[]>(
  handler: (request: Request, ...args: Args) => Response | Promise<Response>,
): (request: Request, ...args: Args) => Promise<Response> {
  return async (request, ...args) => {
    try {
      return await handler(request, ...args);
    } catch (thrown) {
      const mapped = mapErrorToContract(thrown, await correlationId());
      const logger = await requestLogger();

      logger[mapped.log.level](mapped.log.message, {
        ...mapped.log.fields,
        method: request.method,
        // The pathname only: a query string can carry a search term, which is
        // resident data (PRD §73).
        path: new URL(request.url).pathname,
      });

      return apiFailure(mapped);
    }
  };
}
