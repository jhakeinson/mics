import { type Instrumentation } from "next";

import { requestErrorLogEntry } from "@/lib/errors/request-error";
import { serverEnv } from "@/lib/env";
import { createLogger } from "@/lib/logging/logger";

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
    level: serverEnv().LOG_LEVEL,
    correlationId: entry.correlationId,
  });

  logger[entry.level](entry.message, entry.fields);
};
