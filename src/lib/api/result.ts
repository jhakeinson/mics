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

export function apiFailureResult<T>(
  code: ErrorCode,
  correlationId: string = UNKNOWN_CORRELATION_ID,
): ApiResult<T> {
  return {
    ok: false,
    error: { code, message: ERROR_MESSAGES[code], correlationId },
  };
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
 * Reads a response into the result union.
 *
 * A body that is not the contract — an HTML proxy error, a truncated stream —
 * becomes the generic failure carrying the id from the response header, which
 * is the only one available when the body is not ours to read.
 */
export async function readApiResponse<T>(response: Response): Promise<ApiResult<T>> {
  const headerCorrelationId =
    response.headers.get(CORRELATION_HEADER) ?? UNKNOWN_CORRELATION_ID;
  const body = await readJson(response);

  if (!response.ok) {
    return { ok: false, error: parseApiErrorBody(body, headerCorrelationId) };
  }

  // 204 and friends: a successful mutation with nothing to report.
  if (body === undefined) {
    return { ok: true, data: undefined as T };
  }

  if (typeof body === "object" && body !== null && "data" in body) {
    return { ok: true, data: (body as { data: T }).data };
  }

  return apiFailureResult(GENERIC_ERROR_CODE, headerCorrelationId);
}
