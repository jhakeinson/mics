import { z } from "zod";

import { type LogFields, type LogLevel } from "@/lib/logging/logger";

import { AppError } from "./app-error";
import {
  ERROR_MESSAGES,
  ERROR_STATUS,
  GENERIC_ERROR_CODE,
  isErrorCode,
  type ServerErrorCode,
} from "./codes";
import { type ApiErrorBody } from "./contract";

/**
 * The two halves of a failure: what the caller is told, and what the server
 * records. They are produced together so a handler cannot report one without
 * the other (CODING_STANDARDS 7.1).
 */
export type MappedError = {
  status: number;
  body: ApiErrorBody;
  log: {
    level: LogLevel;
    message: string;
    fields: LogFields;
  };
};

/** Enough of a log payload to identify a fault; short enough not to be a weapon. */
const MAX_THROWN_VALUE_LENGTH = 512;

function truncate(value: string): string {
  return value.length > MAX_THROWN_VALUE_LENGTH
    ? `${value.slice(0, MAX_THROWN_VALUE_LENGTH - 1)}…`
    : value;
}

function describeThrownValue(thrown: unknown): string {
  if (typeof thrown === "string") {
    return truncate(thrown);
  }

  // `JSON.stringify` renders an Error as `{}`, which would drop the driver
  // detail this exists to preserve (CODING_STANDARDS 7.1).
  if (thrown instanceof Error) {
    return truncate(`${thrown.name}: ${thrown.message}`);
  }

  try {
    return truncate(JSON.stringify(thrown) ?? String(thrown));
  } catch {
    return "[unserializable]";
  }
}

/**
 * A ZodError names the fields that failed and quotes the values that failed
 * them. Only the paths are logged: the values are resident data (PRD §73).
 */
function invalidPaths(error: z.ZodError): string[] {
  return error.issues.map((issue) => issue.path.join(".") || "(root)");
}

function contract(
  code: ServerErrorCode,
  correlationId: string,
  /**
   * Only ever the thrower's own copy, and only from an `AppError` (ADR-0014): a
   * zod message is authored against a schema rather than against a form and may
   * quote the value that failed it, which is resident data (PRD §73) — and the
   * browser parses the same schema anyway, so a `ZodError`'s paths go to the log
   * and nothing else.
   */
  fieldErrors?: Record<string, string>,
): Pick<MappedError, "status" | "body"> {
  return {
    status: ERROR_STATUS[code],
    body: {
      error: {
        code,
        message: ERROR_MESSAGES[code],
        correlationId,
        ...(fieldErrors === undefined ? {} : { fieldErrors }),
      },
    },
  };
}

/**
 * Turns any thrown value into the wire contract plus the line to log beside
 * it. Pure, so the whole disclosure question is unit-testable without a
 * request (CODING_STANDARDS 8.1).
 *
 * Everything that is not an `AppError` with a code from the closed union is
 * unexpected by definition and becomes the generic failure — including an
 * `AppError` carrying a code that is not in the union, which is a bug in the
 * thrower rather than a code the caller can be asked to handle.
 */
export function mapErrorToContract(thrown: unknown, correlationId: string): MappedError {
  if (thrown instanceof AppError && isErrorCode(thrown.code) && thrown.code !== "NETWORK_ERROR") {
    const status = ERROR_STATUS[thrown.code];

    return {
      ...contract(thrown.code, correlationId, thrown.fieldErrors),
      log: {
        // A refused request is the operator's evidence, not their alarm; only
        // a fault on our side is an error (PRD §86).
        level: status >= 500 ? "error" : "warn",
        message: "Request failed",
        fields: {
          ...thrown.logFields,
          code: thrown.code,
          errorMessage: thrown.message,
          // The field names, not the messages: the messages are on the wire
          // already, and the log wants to say which inputs were refused.
          ...(thrown.fieldErrors === undefined
            ? {}
            : { invalidPaths: Object.keys(thrown.fieldErrors) }),
          ...(thrown.cause === undefined ? {} : { cause: describeThrownValue(thrown.cause) }),
        },
      },
    };
  }

  if (thrown instanceof z.ZodError) {
    return {
      ...contract("VALIDATION_FAILED", correlationId),
      log: {
        level: "warn",
        message: "Request failed validation",
        fields: {
          code: "VALIDATION_FAILED",
          invalidPaths: invalidPaths(thrown),
        },
      },
    };
  }

  const generic = contract(GENERIC_ERROR_CODE, correlationId);

  if (thrown instanceof Error) {
    return {
      ...generic,
      log: {
        level: "error",
        message: "Unhandled error",
        fields: {
          code: GENERIC_ERROR_CODE,
          errorName: thrown.name,
          errorMessage: thrown.message,
          stack: thrown.stack,
          ...(thrown instanceof AppError ? { unknownErrorCode: thrown.code } : {}),
          ...(thrown.cause === undefined ? {} : { cause: describeThrownValue(thrown.cause) }),
        },
      },
    };
  }

  return {
    ...generic,
    log: {
      level: "error",
      message: "Unhandled non-error throw",
      fields: {
        code: GENERIC_ERROR_CODE,
        thrownType: typeof thrown,
        thrownValue: describeThrownValue(thrown),
      },
    },
  };
}
