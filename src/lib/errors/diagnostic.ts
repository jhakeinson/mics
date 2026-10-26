import { AppError } from "./app-error";

const SQLSTATES = new Set([
  "08000", "08001", "08003", "08004", "08006", "08007", "08P01",
  "23502", "23503", "23505", "23514", "28000", "28P01", "40001", "40P01",
  "42501", "42601", "42703", "42P01", "53200", "53300", "53400",
  "57014", "57P01", "57P02", "57P03",
]);
const NETWORK_CODES = new Set([
  "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "ENOTFOUND",
  "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ABORT_ERR",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "ETIMEOUT",
  "EFORMERR", "ESERVFAIL", "EREFUSED", "ECANCELLED", "ENODATA", "EBADRESP",
]);

/** Never invoke a thrown object's getter or stringify it just to report a fault. */
function ownValue(value: unknown, key: string): unknown {
  if ((typeof value !== "object" && typeof value !== "function") || value === null) return;
  try {
    return Object.getOwnPropertyDescriptor(value, key)?.value;
  } catch {
    return undefined;
  }
}

/**
 * §73/#13: driver messages, stacks and cause payloads can contain resident SQL
 * parameters or credentials. Describe the fault with bounded, closed vocabulary
 * instead of trying to redact an unbounded set of sensitive string formats.
 * Four cause hops cover fetch/Drizzle wrappers without traversing cyclic graphs.
 */
export function safeErrorSummary(thrown: unknown): {
  errorCategory: string;
  errorName: string;
  errorMessage: string;
  diagnosticCode?: string;
} {
  let current = thrown;
  for (let depth = 0; depth < 4; depth += 1) {
    const code = ownValue(current, "code");
    if (typeof code === "string" && SQLSTATES.has(code)) {
      return {
        errorCategory: "database", errorName: "DatabaseError",
        errorMessage: "A database operation failed", diagnosticCode: code,
      };
    }
    if (typeof code === "string" && NETWORK_CODES.has(code)) {
      return {
        errorCategory: "network", errorName: "NetworkError",
        errorMessage: "A network operation failed", diagnosticCode: code,
      };
    }
    current = ownValue(current, "cause");
  }

  // Error.name is writable and therefore not safe vocabulary, even on Error.
  try {
    if (thrown instanceof AppError) {
      return { errorCategory: "application", errorName: "AppError", errorMessage: "An application operation was refused or failed" };
    }
    if (thrown instanceof TypeError || thrown instanceof RangeError || thrown instanceof SyntaxError || thrown instanceof ReferenceError) {
      return { errorCategory: "programming", errorName: "ProgrammingError", errorMessage: "An unexpected programming error occurred" };
    }
    if (thrown instanceof Error) {
      return { errorCategory: "unexpected", errorName: "Error", errorMessage: "An unexpected operation failed" };
    }
  } catch {
    // Even a proxy that refuses prototype inspection is still reportable.
  }
  return { errorCategory: "non_error", errorName: "NonErrorThrow", errorMessage: "A non-error value was thrown" };
}
