import { afterEach, describe, expect, it, vi } from "vitest";

import { apiFetch } from "@/lib/api/fetch";
import { ERROR_MESSAGES } from "@/lib/errors/codes";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

const CORRELATION_ID = "11111111-2222-4333-8444-555555555555";

function respond(body: unknown, init: ResponseInit = {}): Response {
  return Response.json(body, {
    ...init,
    headers: { [CORRELATION_HEADER]: CORRELATION_ID, ...init.headers },
  });
}

function stubFetch(response: Response | Promise<Response>) {
  const fetchMock = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(() =>
    Promise.resolve(response),
  );
  vi.stubGlobal("fetch", fetchMock);

  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("apiFetch", () => {
  it("unwraps a success payload into the ok branch", async () => {
    stubFetch(respond({ data: { status: "ok" } }));

    const result = await apiFetch<{ status: string }>("/api/diagnostics");

    expect(result).toEqual({ ok: true, data: { status: "ok" } });
  });

  it("parses the error contract into the failure branch", async () => {
    stubFetch(
      respond(
        {
          error: {
            code: "FORBIDDEN",
            message: "You don't have permission to do that.",
            correlationId: CORRELATION_ID,
          },
        },
        { status: 403 },
      ),
    );

    const result = await apiFetch("/api/residents");

    expect(result).toEqual({
      ok: false,
      error: {
        code: "FORBIDDEN",
        message: "You don't have permission to do that.",
        correlationId: CORRELATION_ID,
      },
    });
  });

  it("degrades a body that is not the contract to the generic failure", async () => {
    stubFetch(
      new Response("<html>504 Gateway Timeout</html>", {
        status: 504,
        headers: { "content-type": "text/html", [CORRELATION_HEADER]: CORRELATION_ID },
      }),
    );

    const result = await apiFetch("/api/residents");

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("INTERNAL_ERROR");
    expect(result.error.message).toBe(ERROR_MESSAGES.INTERNAL_ERROR);
    // The response header is the only id available when the body is not ours.
    expect(result.error.correlationId).toBe(CORRELATION_ID);
  });

  it("degrades a code outside the closed union, so a caller's switch stays exhaustive", async () => {
    stubFetch(
      respond(
        { error: { code: "TEAPOT", message: "I am a teapot", correlationId: CORRELATION_ID } },
        { status: 418 },
      ),
    );

    const result = await apiFetch("/api/residents");

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("INTERNAL_ERROR");
    expect(result.error.message).toBe(ERROR_MESSAGES.INTERNAL_ERROR);
  });

  it("reports a request that never reached the server as a network failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new TypeError("Failed to fetch"))),
    );

    const result = await apiFetch("/api/residents");

    expect(result).toEqual({
      ok: false,
      error: {
        code: "NETWORK_ERROR",
        message: ERROR_MESSAGES.NETWORK_ERROR,
        correlationId: "unknown",
      },
    });
  });

  it("treats a status defined to carry no body as no data", async () => {
    stubFetch(new Response(null, { status: 204 }));

    const result = await apiFetch<undefined>("/api/residents/1", { method: "DELETE" });

    expect(result).toEqual({ ok: true, data: undefined });
  });

  it("refuses to pass off an empty 200 as data the caller can use", async () => {
    // A stream that died after the headers. Reporting success here would hand
    // a component `data` typed T and holding undefined.
    stubFetch(new Response("", { status: 200 }));

    const result = await apiFetch<{ status: string }>("/api/diagnostics");

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("INTERNAL_ERROR");
  });

  it("asks for JSON and keeps the caller's own headers", async () => {
    const fetchMock = stubFetch(respond({ data: null }));

    await apiFetch("/api/residents", { method: "POST", headers: { "x-test": "1" } });

    const headers = new Headers(fetchMock.mock.calls[0]?.[1]?.headers);
    expect(headers.get("accept")).toBe("application/json");
    expect(headers.get("x-test")).toBe("1");
  });

  it("refuses a target outside our own API rather than sending a request to it", async () => {
    const fetchMock = stubFetch(respond({ data: null }));

    await expect(apiFetch("https://evil.example.com/api/residents")).rejects.toThrow(
      /relative/i,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
