import { headers } from "next/headers";

import {
  CORRELATION_HEADER,
  readParentCorrelationId,
} from "@/lib/logging/correlation";
import { correlationId, requestLogger } from "@/lib/logging/server";

import { reportFailure } from "./failure";

/** A closed dimension: never log URLs, query terms, bodies or credentials (§73). */
type RouteKind = "authenticated" | "webhook" | "cron";

/**
 * One completion sample per invocation, including refusals (§86, #13).
 * INFO is deliberate: LOG_LEVEL defaults to info in production. Duration ends
 * when headers are ready, not when a streamed export finishes; apiDownload
 * separately reports stream failures after the status line has been sent.
 */
export async function observeApiRoute(
  request: Request,
  routeKind: RouteKind,
  handle: () => Response | Promise<Response>,
): Promise<Response> {
  const started = performance.now();
  let response: Response;

  try {
    response = await handle();
  } catch (thrown) {
    response = await reportFailure(thrown, request);
  }

  const id = await correlationId();
  // A handler returning a plain Response must keep the same guarantee as
  // apiSuccess, including redirects whose Headers may be immutable.
  if (response.headers.get(CORRELATION_HEADER) !== id) {
    const outgoing = new Headers(response.headers);
    outgoing.set(CORRELATION_HEADER, id);
    response = new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: outgoing,
    });
  }

  try {
    const logger = await requestLogger();
    const parentCorrelationId = readParentCorrelationId(await headers());
    logger.info("API request completed", {
      event: "api.request.completed",
      routeKind,
      method: request.method,
      status: response.status,
      durationMs: Math.max(0, performance.now() - started),
      ...(parentCorrelationId === undefined ? {} : { parentCorrelationId }),
    });
  } catch {
    // A failed metrics sink must not turn an already-committed write into a
    // retryable 500. Error reporting itself remains reportFailure's job.
  }

  return response;
}
