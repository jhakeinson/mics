import { type Instrumentation } from "next";

import { requestErrorLogEntry } from "@/lib/errors/request-error";
import { serverEnv } from "@/lib/env";
import { createLogger, type LogLevel } from "@/lib/logging/logger";

/**
 * The level to log at. `serverEnv()` is the authority (CODING_STANDARDS 3.1),
 * but this handler can also run in the edge runtime, where the server schema's
 * variables are not inlined into the bundle, so reading it would throw inside
 * the error path. The edge takes the default for the same reason `src/proxy.ts`
 * reads its two variables directly. Only `warn` and `error` are ever emitted
 * here, so the default suppresses nothing.
 */
function logLevel(): LogLevel {
  return process.env.NEXT_RUNTIME === "edge" ? "info" : serverEnv().LOG_LEVEL;
}

/**
 * What the server does once, before it serves anything (PRD §31).
 *
 * The OpenFeature provider is registered here rather than lazily on the first
 * evaluation so that "registered once for the runtime" is a property of the
 * runtime rather than a race between the first two requests. The accessor
 * registers it too, idempotently, for the runtimes and scripts this hook does
 * not run in.
 *
 * Node only, and imported dynamically inside the guard: the provider reaches
 * the database, and the edge runtime has neither `pg` nor the server
 * environment the module reads — importing it at the top of this file would
 * pull both into the edge bundle for the sake of a branch that never executes.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") {
    return;
  }

  const { registerFeatureFlagProvider } = await import("@/modules/feature-flags");

  registerFeatureFlagProvider();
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
