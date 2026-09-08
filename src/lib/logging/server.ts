import { headers } from "next/headers";

import { serverEnv } from "@/lib/env";
import { readCorrelationId } from "@/lib/logging/correlation";
import { createLogger, type Logger } from "@/lib/logging/logger";

/**
 * The one accessor server components and route handlers read the current
 * request's correlation id from. It is the id the middleware minted, never one
 * the client sent.
 *
 * Reading it ambiently is the deviation from ADR 0002, which passes tenant and
 * actor explicitly. That ADR's reason does not apply here: it rejected ambient
 * context because a query missing `municipality_id` would still compile. A log
 * line missing a correlation id is a legible log line, not a cross-tenant leak,
 * and threading an id through every signature to reach a `logger.debug` would
 * buy nothing.
 */
export async function correlationId(): Promise<string> {
  return readCorrelationId(await headers());
}

/**
 * A logger stamped with the current request's correlation id, at the level
 * `LOG_LEVEL` configures.
 *
 * The id is resolved once here rather than inside each call so the log methods
 * stay synchronous; `headers()` is async in Next 16.
 */
export async function requestLogger(): Promise<Logger> {
  return createLogger({
    level: serverEnv().LOG_LEVEL,
    correlationId: await correlationId(),
  });
}
