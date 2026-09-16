import { CORRELATION_HEADER } from "@/lib/logging/correlation";
import type { Logger } from "@/lib/logging/logger";
import { correlationId, requestLogger } from "@/lib/logging/server";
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
 * has to be quotable (§86, CODING_STANDARDS 7.3). #131 made that sentence
 * literal — a streamed file *can* fail halfway, and the id on the header is
 * the only thing the reader still has when it does.
 *
 * **The body may be a stream** (#131, §82). A `string` is a file small enough
 * to have been built, and a `ReadableStream<Uint8Array>` is one that is
 * written as it is read — §54's registry export at §82's scale, where holding
 * every row before sending a byte exceeds the function's memory and its time.
 * Nothing else about the response differs: `Response` sends a stream body with
 * chunked transfer encoding and no `content-length`, so the browser begins
 * saving the file on the first chunk.
 *
 * No `content-length` is set here for either shape. For a stream there is no
 * number to set — the row count is not known until the last page — and
 * omitting it for a string too keeps one code path rather than two. The cost
 * is a download with no progress percentage, which is the ordinary cost of
 * streaming and is the trade §82 asks for.
 *
 * `no-store`, and not because the content is stale-able: a file whose rows are
 * a municipality's residents, scoped to the reader, must not sit in a shared
 * proxy or in a browser's disk cache under a URL that says nothing about who
 * asked (§73, ADR-0004). The scope key widens Next's *fetch* cache key; it does
 * nothing about anything between us and the browser.
 */
export async function apiDownload(
  body: string | ReadableStream<Uint8Array>,
  options: {
    readonly contentType: string;
    readonly contentDisposition: string;
  },
): Promise<Response> {
  const id = await correlationId();
  /*
    Resolved here and not in the failure path, because here is the only place
    it can be. `requestLogger` reads `headers()`, and a stream's failure
    happens after this handler has returned and the request's async context has
    gone — so a logger fetched lazily would be a logger that could not be
    fetched at exactly the moment it was wanted. A string body has no such
    failure mode and pays nothing for this.
  */
  const logger = typeof body === "string" ? undefined : await requestLogger();

  return withCorrelation(
    new Response(typeof body === "string" ? body : reported(body, id, logger!), {
      headers: {
        "content-type": options.contentType,
        "content-disposition": options.contentDisposition,
        "cache-control": "no-store",
      },
    }),
    id,
  );
}

/**
 * The same bytes, with a failure part-way through written to the log (#131,
 * §86, CODING_STANDARDS 7.1).
 *
 * A stream that fails after its headers are sent never reaches
 * `reportFailure`: `apiRoute`'s `catch` closed when the handler returned, the
 * status line is spent, and the only thing left to do to the caller is end the
 * download early. Without this, that is *all* that happens — the reader is
 * handed a truncated file and the server records a successful request, so the
 * correlation id this response advertises correlates with nothing and an
 * operator handed it finds a green line.
 *
 * `pipeTo` rather than a wrapper that inspects each chunk, and the difference
 * matters at ten thousand records: the pipe is the platform's own, so there is
 * no JavaScript per chunk and no second queue. Its promise is the one error
 * hook, and its default `preventAbort: false` is what carries the failure on to
 * the reader — the writable is aborted, which errors the readable the caller
 * is holding. So the caller still sees the truncation; it is merely no longer
 * the only record of it.
 *
 * The logger is the caller's, resolved while the request's async context was
 * still live — see `apiDownload`.
 *
 * The pipe is deliberately not awaited: the response has to be returned now,
 * and the bytes flow for as long as the reader takes them. The `catch` is
 * attached at once, so a rejection is handled rather than unhandled.
 */
function reported(
  body: ReadableStream<Uint8Array>,
  id: string,
  logger: Logger,
): ReadableStream<Uint8Array> {
  const relay = new TransformStream<Uint8Array, Uint8Array>();

  void body.pipeTo(relay.writable).catch((thrown: unknown) => {
    logger.error("a download failed after its response had begun", {
      correlationId: id,
      // The message only, as `mapErrorToContract` would: a stack belongs in a
      // log line with a stack field, and a download's failure is a database or
      // a network fault whose message is the diagnosis.
      reason: thrown instanceof Error ? thrown.message : String(thrown),
    });
  });

  return relay.readable;
}

export function apiFailure(mapped: MappedError): Response {
  return withCorrelation(
    Response.json(mapped.body, { status: mapped.status }),
    mapped.body.error.correlationId,
  );
}
