import { GENERIC_ERROR_CODE } from "@/lib/errors/codes";

import { apiFailureResult, readApiResponse, type ApiResult } from "./result";

/**
 * The browser's single door to `/api/*` (ADR 0001). It parses the error
 * contract, so a component renders `error.message` and never a raw response.
 *
 * A transport failure becomes `NETWORK_ERROR` rather than a rejection: the
 * caller already has a branch for failure, and two failure mechanisms for one
 * request is how an unhandled rejection reaches a user as a blank screen.
 */
export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<ApiResult<T>> {
  if (!path.startsWith("/")) {
    // Developer error, not untrusted input: a wrapper that sent our
    // session cookie to another origin would be the bug worth throwing over.
    throw new Error(`apiFetch expects a relative API path, received: ${path}`);
  }

  const headers = new Headers(init.headers);

  if (!headers.has("accept")) {
    headers.set("accept", "application/json");
  }

  let response: Response;

  try {
    response = await fetch(path, { ...init, headers });
  } catch {
    return apiFailureResult<T>("NETWORK_ERROR");
  }

  try {
    return await readApiResponse<T>(response);
  } catch {
    // A body that dies mid-stream rejects on read, not on the request.
    return apiFailureResult<T>(GENERIC_ERROR_CODE);
  }
}
