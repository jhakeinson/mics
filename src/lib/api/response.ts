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

/**
 * A success that is a *file* rather than §85's JSON envelope (PRD §54, §86;
 * #128).
 *
 * `apiSuccess` above wraps its argument in `{ data }` because a caller parses
 * it; a download has no caller to parse it. The browser is handed bytes and a
 * name, and the envelope would be the first line of the spreadsheet.
 *
 * So this is a deliberate second shape and not a shortcut around the first.
 * Everything that makes a response *ours* still holds: it goes out of a handler
 * wrapped by `apiRoute`, so session resolution, ADR-0004's scope key and the
 * error mapper govern it exactly as they govern every other route — and a
 * *failure* on this path is still §85's JSON, because the failure is thrown and
 * `reportFailure` answers it. A person who is refused gets an error contract; a
 * person who is not gets a file.
 *
 * The correlation id travels on the header as it does on every other response,
 * which is the whole reason this lives here beside `apiSuccess` rather than
 * being built at the route: a download that failed halfway, or arrived empty,
 * has to be quotable (§86, CODING_STANDARDS 7.3).
 *
 * `no-store`, and not because the content is stale-able: a file whose rows are
 * a municipality's residents, scoped to the reader, must not sit in a shared
 * proxy or in a browser's disk cache under a URL that says nothing about who
 * asked (§73, ADR-0004). The scope key widens Next's *fetch* cache key; it does
 * nothing about anything between us and the browser.
 */
export async function apiDownload(
  body: string,
  options: {
    readonly contentType: string;
    readonly contentDisposition: string;
  },
): Promise<Response> {
  return withCorrelation(
    new Response(body, {
      headers: {
        "content-type": options.contentType,
        "content-disposition": options.contentDisposition,
        "cache-control": "no-store",
      },
    }),
    await correlationId(),
  );
}

export function apiFailure(mapped: MappedError): Response {
  return withCorrelation(
    Response.json(mapped.body, { status: mapped.status }),
    mapped.body.error.correlationId,
  );
}
