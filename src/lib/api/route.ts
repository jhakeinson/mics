import { headers as inboundHeaders } from "next/headers";

import type { RequestContext } from "@/lib/auth/request-context";
import { mapErrorToContract } from "@/lib/errors/map";
import { readParentCorrelationId } from "@/lib/logging/correlation";
import { correlationId, requestLogger } from "@/lib/logging/server";
import { sessionRefusalError } from "@/lib/auth/refusal";
import { resolveRequestContext } from "@/modules/auth";

import { apiFailure } from "./response";

/**
 * Wraps a route handler so that two things are true of every route in
 * `src/app/api`, structurally rather than by convention.
 *
 * First, no thrown value leaves the process as a framework error page or a
 * stack trace: the mapper decides what the caller is told, and the detail is
 * logged here against the request's correlation id (CODING_STANDARDS 7.1, 7.3).
 *
 * Second, the handler cannot run without a resolved `RequestContext`. It
 * arrives as the handler's first parameter (ADR-0002), so a handler that
 * queried tenant data without one would not compile, and a request session
 * resolution refuses never reaches the handler at all. This is why `/api` is
 * ungated in `src/proxy.ts`: the refusal has to come out of *this* path to
 * carry the error contract (§85) and the correlation id (§86), and so that a
 * record in another tenant and an id that exists nowhere are refused by the
 * same code (§15, CODING_STANDARDS 7.2).
 *
 * A route that must answer without a session — the Clerk webhook, which
 * verifies a Svix signature instead (§16.3) — is not written with this wrapper
 * and needs its own, deliberately named one. There is no such route yet, and
 * `tests/unit/api-route-context.test.ts` fails if one appears without it.
 *
 * The handler keeps Next's own trailing arguments, so `RouteContext` params and
 * the generated route types still apply at the call site.
 */
export function apiRoute<Args extends unknown[]>(
  handler: (
    context: RequestContext,
    request: Request,
    ...args: Args
  ) => Response | Promise<Response>,
): (request: Request, ...args: Args) => Promise<Response> {
  return async (request, ...args) => {
    try {
      const resolution = await resolveRequestContext();

      if (resolution.kind === "REFUSED") {
        // Thrown rather than returned, so the refusal is reported and logged
        // by exactly the path every other failure takes.
        throw sessionRefusalError(resolution.reason);
      }

      return await handler(resolution.context, request, ...args);
    } catch (thrown) {
      // The id is read from the headers rather than from the context: the
      // failure being reported may be the refusal that means there is no
      // context, and every failure has to carry the id (§86).
      const mapped = mapErrorToContract(thrown, await correlationId());
      const logger = await requestLogger();
      // Present only when this request is a server component's self-call; it
      // is what joins this line to the render that provoked it (PRD §86).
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
  };
}
