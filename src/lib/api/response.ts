import { CORRELATION_HEADER } from "@/lib/logging/correlation";
import { correlationId } from "@/lib/logging/server";
import { type ApiSuccessBody } from "@/lib/errors/contract";
import { type MappedError } from "@/lib/errors/map";

/**
 * The correlation id travels back on the response as well as in an error
 * body, so a caller can quote it even when the body never parsed — a proxy
 * timeout, a truncated stream (PRD §86).
 */
function withCorrelation(response: Response, id: string): Response {
  response.headers.set(CORRELATION_HEADER, id);

  return response;
}

/**
 * Reads the id itself rather than taking it as an argument, so a handler
 * cannot ship a response the caller has no id to quote (PRD §85).
 */
export async function apiSuccess<T>(data: T, init?: ResponseInit): Promise<Response> {
  return withCorrelation(
    Response.json({ data } satisfies ApiSuccessBody<T>, init),
    await correlationId(),
  );
}

export function apiFailure(mapped: MappedError): Response {
  return withCorrelation(
    Response.json(mapped.body, { status: mapped.status }),
    mapped.body.error.correlationId,
  );
}
