import { GENERIC_ERROR_CODE } from "@/lib/errors/codes";

import { apiFailure, readApiResponse, toApiResult, type ApiResult } from "./result";

/**
 * The browser's single door to `/api/*` (ADR 0001). It parses the error
 * contract, so a component renders `error.message` and never a raw response.
 *
 * A transport failure becomes `NETWORK_ERROR` rather than a rejection: the
 * caller already has a branch for failure, and two failure mechanisms for one
 * request is how an unhandled rejection reaches a user as a blank screen. The
 * one throw below is not one of them — it fires on a misspelled call, before
 * any request is made, and a call site with a literal path cannot reach it.
 */
export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<ApiResult<T>> {
  if (!path.startsWith("/")) {
    // A wrapper that sent our session cookie to another origin would be the
    // bug worth failing the build over.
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
    return apiFailure("NETWORK_ERROR");
  }

  try {
    return toApiResult(await readApiResponse<T>(response));
  } catch {
    // A body that dies mid-stream rejects on read, not on the request.
    return apiFailure(GENERIC_ERROR_CODE);
  }
}
