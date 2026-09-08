import {
  ERROR_MESSAGES,
  GENERIC_ERROR_CODE,
  type ErrorCode,
} from "@/lib/errors/codes";
import { parseApiErrorBody, type ApiErrorPayload } from "@/lib/errors/contract";
import { CORRELATION_HEADER, UNKNOWN_CORRELATION_ID } from "@/lib/logging/correlation";

/**
 * What both fetch layers return. A discriminated union rather than a thrown
 * error, so a caller cannot use the data without having said what happens when
 * there is none.
 */
export type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: ApiErrorPayload };

/**
 * What a response turned out to be. `malformed` is kept apart from the other
 * two because it is the one outcome no handler has logged: the body was not
 * the contract at all, so there is no server-side record of it yet (PRD §86).
 */
export type ResponseOutcome<T> =
  | { kind: "success"; data: T }
  | { kind: "failure"; error: ApiErrorPayload }
  | { kind: "malformed"; status: number; correlationId: string };

export function apiFailure(
  code: ErrorCode,
  correlationId: string = UNKNOWN_CORRELATION_ID,
): { ok: false; error: ApiErrorPayload } {
  return {
    ok: false,
    error: { code, message: ERROR_MESSAGES[code], correlationId },
  };
}

export function toApiResult<T>(outcome: ResponseOutcome<T>): ApiResult<T> {
  if (outcome.kind === "success") {
    return { ok: true, data: outcome.data };
  }

  if (outcome.kind === "failure") {
    return { ok: false, error: outcome.error };
  }

  return apiFailure(GENERIC_ERROR_CODE, outcome.correlationId);
}

/** A status whose response is defined to have no body at all. */
function isBodyless(status: number): boolean {
  return status === 204 || status === 205 || status === 304;
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();

  if (!text) {
    return undefined;
  }

  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Reads a response into an outcome.
 *
 * A 2xx that is not `{ data }` — an HTML proxy page, a stream that died
 * mid-body — is `malformed` rather than an empty success: handing a caller
 * `data` that is really `undefined` is the type lie that reaches a user as a
 * blank screen. Only a status defined to carry no body is a bodyless success,
 * and a caller of one of those writes `apiFetch<undefined>`.
 */
export async function readApiResponse<T>(response: Response): Promise<ResponseOutcome<T>> {
  const correlationId = response.headers.get(CORRELATION_HEADER) ?? UNKNOWN_CORRELATION_ID;
  const body = await readJson(response);

  if (!response.ok) {
    return { kind: "failure", error: parseApiErrorBody(body, correlationId) };
  }

  if (isBodyless(response.status)) {
    return { kind: "success", data: undefined as T };
  }

  if (typeof body === "object" && body !== null && "data" in body) {
    return { kind: "success", data: (body as { data: T }).data };
  }

  return { kind: "malformed", status: response.status, correlationId };
}
