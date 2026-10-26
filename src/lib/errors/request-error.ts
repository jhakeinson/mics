import { type Instrumentation } from "next";

import { readCorrelationId, readParentCorrelationId } from "@/lib/logging/correlation";
import { type LogFields, type LogLevel } from "@/lib/logging/logger";

import { mapErrorToContract } from "./map";

/**
 * `onRequestError`'s own argument types, so this reads the same values Next
 * passes and a typo in a route type does not typecheck. Taken from the
 * signature rather than restated, because a parallel declaration is a second
 * thing to keep true.
 */
type OnRequestError = Parameters<Instrumentation.onRequestError>;

export type RequestErrorRequest = OnRequestError[1];
export type RequestErrorContext = OnRequestError[2];

export type RequestErrorLogEntry = {
  correlationId: string;
  level: LogLevel;
  message: string;
  fields: LogFields;
};

/**
 * `notFound()`, `redirect()` and `forbidden()` are implemented as throws
 * carrying a `NEXT_`-prefixed digest. They reach `onRequestError` the same way
 * a fault does, and logging them as errors would fill the log with routing
 * (PRD §86).
 */
const FRAMEWORK_DIGEST_PREFIX = "NEXT_";

function digestOf(thrown: unknown): string | undefined {
  if (typeof thrown !== "object" || thrown === null || !("digest" in thrown)) {
    return undefined;
  }

  const { digest } = thrown as { digest?: unknown };

  return typeof digest === "string" && (digest.startsWith(FRAMEWORK_DIGEST_PREFIX) || /^\d{1,32}$/.test(digest))
    ? digest
    : undefined;
}

/**
 * `onRequestError` hands headers as a plain record; the correlation readers
 * take a `Headers`, because they are the same readers the middleware and route
 * handlers use and their shape check is the invariant that a client cannot
 * choose the id (CODING_STANDARDS 2.2).
 */
function toHeaders(record: RequestErrorRequest["headers"]): Headers {
  const headers = new Headers();

  for (const [name, value] of Object.entries(record)) {
    if (value !== undefined) {
      headers.set(name, Array.isArray(value) ? value.join(", ") : value);
    }
  }

  return headers;
}

/**
 * The path without its query string. A search term or a filter value in the
 * query is resident data, and a log is not where it belongs (PRD §73) — the
 * route and the path are what identify the failure.
 */
function pathnameOf(path: string): string {
  const query = path.indexOf("?");

  return query === -1 ? path : path.slice(0, query);
}

/**
 * The log line for a failure Next caught while rendering, or `null` when the
 * throw was routing rather than a fault.
 *
 * The technical detail comes from `mapErrorToContract`, so a render failure and
 * an API failure are logged by the same rules — one place excludes raw stacks
 * and driver strings in favour of safe diagnostic categories/codes (§73). Its
 * response half is discarded: nothing is being answered here. What the user
 * sees is `src/app/error.tsx`, which shows §85's message and the correlation
 * id from this line.
 */
export function requestErrorLogEntry(
  thrown: unknown,
  request: RequestErrorRequest,
  context: RequestErrorContext,
): RequestErrorLogEntry | null {
  const digest = digestOf(thrown);

  if (digest?.startsWith(FRAMEWORK_DIGEST_PREFIX)) {
    return null;
  }

  const headers = toHeaders(request.headers);
  const correlationId = readCorrelationId(headers);
  const parentCorrelationId = readParentCorrelationId(headers);
  const { log } = mapErrorToContract(thrown, correlationId);

  return {
    correlationId,
    level: log.level,
    message: log.message,
    fields: {
      ...log.fields,
      // The digest is the only handle the browser has on this failure, so it
      // belongs in the log even though it stays out of the markup (§85).
      ...(digest === undefined ? {} : { digest }),
      ...(parentCorrelationId === undefined ? {} : { parentCorrelationId }),
      requestPath: pathnameOf(request.path),
      requestMethod: request.method,
      routePath: context.routePath,
      routeType: context.routeType,
      ...(context.renderSource === undefined ? {} : { renderSource: context.renderSource }),
    },
  };
}
