import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CORRELATION_HEADER, PARENT_CORRELATION_HEADER } from "@/lib/logging/correlation";
import { TENANT_HEADERS } from "@/lib/tenant/headers";

const CORRELATION_ID = "11111111-2222-4333-8444-555555555555";

const inbound = vi.hoisted(() => ({ headers: new Headers() }));

vi.mock("next/headers", () => ({
  headers: () => Promise.resolve(inbound.headers),
}));

// serverEnv() validates the whole deployment configuration; the unit project
// deliberately loads no environment, so this stands in for the one variable
// the logging path behind these tests reads.
vi.mock("@/lib/env", () => ({
  serverEnv: () => ({ LOG_LEVEL: "debug" }),
}));

const { resolveSelfOrigin, serverApiFetch } = await import("@/lib/api/server-fetch");

function setInboundHeaders(entries: Record<string, string>) {
  inbound.headers = new Headers(entries);
}

function requestHeaders(): { url: string; headers: Headers } {
  const fetchMock = vi.mocked(fetch);
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];

  return { url, headers: new Headers(init.headers) };
}

beforeEach(() => {
  setInboundHeaders({
    host: "san-mateo.localhost:3000",
    "x-forwarded-host": "san-mateo.localhost:3000",
    cookie: "__session=abc; other=1",
    [CORRELATION_HEADER]: CORRELATION_ID,
    [TENANT_HEADERS.domainKind]: "PLATFORM_SUBDOMAIN",
    [TENANT_HEADERS.slug]: "san-mateo",
    // Headers a client sent that are not ours to relay.
    authorization: "Bearer client-token",
    "user-agent": "Mozilla/5.0",
    "x-vercel-id": "sin1::abc",
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        Response.json(
          { data: { status: "ok" } },
          { headers: { [CORRELATION_HEADER]: CORRELATION_ID } },
        ),
      ),
    ),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("resolveSelfOrigin", () => {
  it("prefers the forwarded host, which is the one a proxy rewrites", () => {
    const origin = resolveSelfOrigin(
      new Headers({ host: "internal:8080", "x-forwarded-host": "san-mateo.example.gov.ph" }),
    );

    expect(origin).toBe("https://san-mateo.example.gov.ph");
  });

  it("falls back to the host header, keeping the port", () => {
    expect(resolveSelfOrigin(new Headers({ host: "san-mateo.localhost:3000" }))).toBe(
      "http://san-mateo.localhost:3000",
    );
  });

  it("honours the forwarded protocol", () => {
    expect(
      resolveSelfOrigin(
        new Headers({ host: "mics.test", "x-forwarded-proto": "http" }),
      ),
    ).toBe("http://mics.test");
  });

  it("falls back to the default scheme when a proxy sends one we do not speak", () => {
    // A present host is resolvable; a strange scheme is not worth a 500.
    expect(
      resolveSelfOrigin(new Headers({ host: "mics.test", "x-forwarded-proto": "file" })),
    ).toBe("https://mics.test");
  });

  it("takes the first hop when a proxy chain appended its own", () => {
    expect(
      resolveSelfOrigin(
        new Headers({
          "x-forwarded-host": "san-mateo.example.gov.ph, internal.vercel.app",
          "x-forwarded-proto": "https, http",
        }),
      ),
    ).toBe("https://san-mateo.example.gov.ph");
  });

  it.each([
    ["no host at all", {}],
    ["an empty host", { host: "" }],
    ["a host that is not a hostname", { host: "evil.example.com/api/residents" }],
    ["a port that is not a port", { host: "mics.test:3000/evil" }],
  ])("fails loudly rather than guessing an origin from %s", (_case, entries) => {
    expect(() => resolveSelfOrigin(new Headers(entries))).toThrow(/host/i);
  });
});

describe("serverApiFetch", () => {
  it("calls our own API on the origin the request arrived at", async () => {
    await serverApiFetch("/api/diagnostics");

    expect(requestHeaders().url).toBe("http://san-mateo.localhost:3000/api/diagnostics");
  });

  it("names the calling request as the parent, so the two hops read together", async () => {
    await serverApiFetch("/api/diagnostics");

    expect(requestHeaders().headers.get(PARENT_CORRELATION_HEADER)).toBe(CORRELATION_ID);
  });

  it("forwards exactly the cookie, tenant and correlation headers", async () => {
    await serverApiFetch("/api/diagnostics");

    const { headers } = requestHeaders();

    expect([...headers.keys()].sort()).toEqual(
      [
        "accept",
        "cookie",
        CORRELATION_HEADER,
        PARENT_CORRELATION_HEADER,
        TENANT_HEADERS.domainKind,
        TENANT_HEADERS.slug,
      ].sort(),
    );
    expect(headers.get("cookie")).toBe("__session=abc; other=1");
    expect(headers.get(CORRELATION_HEADER)).toBe(CORRELATION_ID);
    expect(headers.get(TENANT_HEADERS.domainKind)).toBe("PLATFORM_SUBDOMAIN");
    expect(headers.get(TENANT_HEADERS.slug)).toBe("san-mateo");
  });

  it("forwards a custom domain's hostname header when that is what resolved", async () => {
    setInboundHeaders({
      host: "mics.sanmateo.gov.ph",
      [TENANT_HEADERS.domainKind]: "CUSTOM_DOMAIN",
      [TENANT_HEADERS.hostname]: "mics.sanmateo.gov.ph",
    });

    await serverApiFetch("/api/diagnostics");

    const { headers } = requestHeaders();
    expect(headers.get(TENANT_HEADERS.hostname)).toBe("mics.sanmateo.gov.ph");
    expect(headers.has("cookie")).toBe(false);
  });

  it("does not cache a read that carries a session, absent a verified scope key", async () => {
    // Not even when the caller asks: ADR 0004 makes the scope key required,
    // and it does not exist yet.
    await serverApiFetch("/api/diagnostics", { cache: "force-cache" });

    const [, init] = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(init.cache).toBe("no-store");
  });

  it("unwraps the success payload", async () => {
    const result = await serverApiFetch<{ status: string }>("/api/diagnostics");

    expect(result).toEqual({ ok: true, data: { status: "ok" } });
  });

  it("returns the handler's error contract rather than throwing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          Response.json(
            {
              error: {
                code: "TENANT_NOT_RESOLVED",
                message: "This address isn't set up for a municipality.",
                correlationId: CORRELATION_ID,
              },
            },
            { status: 400 },
          ),
        ),
      ),
    );

    const result = await serverApiFetch("/api/diagnostics");

    expect(result).toEqual({
      ok: false,
      error: {
        code: "TENANT_NOT_RESOLVED",
        message: "This address isn't set up for a municipality.",
        correlationId: CORRELATION_ID,
      },
    });
  });

  it("reports a self-call that never connected as a failure result", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("ECONNREFUSED"))),
    );

    const result = await serverApiFetch("/api/diagnostics");

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("NETWORK_ERROR");
    expect(result.error.correlationId).toBe(CORRELATION_ID);
  });

  it("logs a render it could not perform before the failure propagates", async () => {
    setInboundHeaders({ [CORRELATION_HEADER]: CORRELATION_ID });
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(serverApiFetch("/api/diagnostics")).rejects.toThrow(/origin/i);

    const line = JSON.parse(String(logged.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    expect(line.correlationId).toBe(CORRELATION_ID);
    expect(line.level).toBe("error");
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it("logs a body that was not the contract, since no handler did", async () => {
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response("<html>200 but not ours</html>", {
            status: 200,
            headers: { "content-type": "text/html", [CORRELATION_HEADER]: CORRELATION_ID },
          }),
        ),
      ),
    );

    const result = await serverApiFetch("/api/diagnostics");

    expect(result.ok).toBe(false);
    const line = JSON.parse(String(logged.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    expect(line.message).toMatch(/unreadable body/i);
    expect(line.status).toBe(200);
  });

  it("leaves a handler's own failure to the handler's log", async () => {
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          Response.json(
            { error: { code: "NOT_FOUND", message: "Not found.", correlationId: "unknown" } },
            { status: 404 },
          ),
        ),
      ),
    );

    await serverApiFetch("/api/diagnostics");

    expect(logged).not.toHaveBeenCalled();
  });

  it("refuses a path that is not one of ours", async () => {
    await expect(serverApiFetch("https://evil.example.com/api/residents")).rejects.toThrow(
      /relative/i,
    );
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });
});
