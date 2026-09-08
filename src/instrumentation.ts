import { type Instrumentation } from "next";

import { requestErrorLogEntry } from "@/lib/errors/request-error";
import { serverEnv } from "@/lib/env";
import { createLogger, type LogLevel } from "@/lib/logging/logger";

/**
 * The level to log at. `serverEnv()` is the authority (CODING_STANDARDS 3.1),
 * but this handler also runs in the edge runtime — a failure in the proxy
 * reaches it there — and the server schema's variables are not inlined into
 * that bundle, so reading it would throw inside the error path. The edge takes
 * the default for the same reason `src/middleware.ts` reads its two variables
 * directly. Only `warn` and `error` are ever emitted here, so the default
 * suppresses nothing.
 */
function logLevel(): LogLevel {
  return process.env.NEXT_RUNTIME === "edge" ? "info" : serverEnv().LOG_LEVEL;
}

/**
 * Where a failure during rendering becomes a log line (PRD §86). The browser
 * gets §85's sentence from `src/app/error.tsx`; the stack stays here.
 *
 * A route handler's failure does not arrive here — `apiRoute` catches and logs
 * it itself — so this is the render path's equivalent, and the two agree
 * because both go through `mapErrorToContract`.
 */
export const onRequestError: Instrumentation.onRequestError = (error, request, context) => {
  const entry = requestErrorLogEntry(error, request, context);

  if (!entry) {
    return;
  }

  const logger = createLogger({
    level: logLevel(),
    correlationId: entry.correlationId,
  });

  logger[entry.level](entry.message, entry.fields);
};
