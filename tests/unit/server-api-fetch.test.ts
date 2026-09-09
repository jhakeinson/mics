import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CORRELATION_HEADER, PARENT_CORRELATION_HEADER } from "@/lib/logging/correlation";
import { TENANT_HEADERS } from "@/lib/tenant/headers";

const CORRELATION_ID = "11111111-2222-4333-8444-555555555555";

const inbound = vi.hoisted(() => ({ headers: new Headers() }));

vi.mock("next/headers", () => ({
  headers: () => Promise.resolve(inbound.headers),
}));

/**
 * Session resolution is the seam ADR-0004's key is computed from, and the one
 * this file mocks: the real module reaches Clerk and the database, and the unit
 * project has neither. Replaced wholesale rather than spread, as everywhere
 * else a route-adjacent test needs a session (#26).
 */
const session = vi.hoisted(() => ({
  resolution: {} as unknown,
}));

vi.mock("@/modules/auth", () => ({
  resolveRequestContext: () => Promise.resolve(session.resolution),
}));

/**
 * The tag store the modelled fetch cache below is invalidated through, so a
 * write's `revalidateTenantCache` and a subsequent read can be observed
 * together. `next/cache` itself needs a request store the unit project has no
 * way to provide.
 */
const cache = vi.hoisted(() => ({
  evict: (() => {}) as (tag: string) => void,
}));

vi.mock("next/cache", () => ({
  revalidateTag: (tag: string) => {
    cache.evict(tag);
  },
}));

// serverEnv() validates the whole deployment configuration; the unit project
// deliberately loads no environment, so this stands in for the one variable
// the logging path behind these tests reads.
vi.mock("@/lib/env", () => ({
  serverEnv: () => ({ LOG_LEVEL: "debug" }),
}));

const { resolveSelfOrigin, serverApiFetch, currentScopeKey } = await import(
  "@/lib/api/server-fetch"
);
const { SCOPE_KEY_PARAM, computeScopeKey } = await import("@/lib/api/scope-key");
const { revalidateTenantCache } = await import("@/lib/api/tenant-cache");

const MUNICIPALITY = "0192f0e1-4c2a-7f3b-8a11-000000000001";
const OTHER_MUNICIPALITY = "0192f0e1-4c2a-7f3b-8a11-000000000002";
const BARANGAY = "0192f0e1-4c2a-7f3b-8a11-000000000011";

type Identity = {
  municipalityId?: string | null;
  actorRole?: string | null;
  permissions?: readonly string[];
  scope?: { kind: "MUNICIPALITY" } | { kind: "BARANGAY"; barangayId: string } | null;
};

/** The context a resolved request carries, with the scope fields under test. */
function signIn(identity: Identity = {}): {
  municipalityId: string | null;
  actorRole: string | null;
  permissions: readonly string[];
  scope: Identity["scope"];
} {
  const context = {
    municipalityId: MUNICIPALITY,
    clerkUserId: "user_2abc",
    organizationId: "org_sanroque",
    actorId: null,
    actorRole: "org:municipal_employee",
    permissions: ["org:audit:read"] as readonly string[],
    scope: { kind: "MUNICIPALITY" } as Identity["scope"],
    correlationId: CORRELATION_ID,
    ipAddress: null,
    userAgent: null,
    ...identity,
  };

  session.resolution = { kind: "RESOLVED", context };

  return context;
}

/** A request whose session resolution refused: there is no identity to key by. */
function refuseSession(): void {
  session.resolution = { kind: "REFUSED", reason: "UNAUTHENTICATED" };
}

/** A tenant context of the shape `revalidateTenantCache` reads, and no more. */
function tenantContext(municipalityId: string): Parameters<typeof revalidateTenantCache>[0] {
  return { municipalityId } as unknown as Parameters<typeof revalidateTenantCache>[0];
}

function fetchInit(call = 0): RequestInit & { next?: { tags?: string[] } } {
  return (vi.mocked(fetch).mock.calls[call] as [unknown, RequestInit])[1];
}

function fetchedUrl(call = 0): URL {
  return new URL(String((vi.mocked(fetch).mock.calls[call] as [unknown])[0]));
}

/**
 * A stand-in for Next's fetch cache: it stores a response under the request's
 * URL, exactly as the framework's key does, and hands a later caller the entry
 * it finds there. It is the only way a unit test can ask the question ADR-0004
 * exists to answer — whether two scopes can be served each other's rows.
 */
function modelFetchCache(payloadFor: () => unknown) {
  const store = new Map<string, { payload: unknown; tags: readonly string[] }>();

  cache.evict = (tag) => {
    for (const [key, entry] of store) {
      if (entry.tags.includes(tag)) {
        store.delete(key);
      }
    }
  };

  vi.stubGlobal(
    "fetch",
    vi.fn((input: unknown, init: RequestInit & { next?: { tags?: string[] } } = {}) => {
      const key = String(input);
      const cached = init.cache === "force-cache" ? store.get(key) : undefined;
      const payload = cached?.payload ?? payloadFor();

      if (cached === undefined && init.cache === "force-cache") {
        store.set(key, { payload, tags: init.next?.tags ?? [] });
      }

      return Promise.resolve(
        Response.json(
          { data: payload },
          { headers: { [CORRELATION_HEADER]: CORRELATION_ID } },
        ),
      );
    }),
  );

  return store;
}

function setInboundHeaders(entries: Record<string, string>) {
  inbound.headers = new Headers(entries);
}

function requestHeaders(): { url: string; headers: Headers } {
  const fetchMock = vi.mocked(fetch);
  const [url, init] = fetchMock.mock.calls[0] as [unknown, RequestInit];

  return { url: String(url), headers: new Headers(init.headers) };
}

beforeEach(() => {
  signIn();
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

    const called = fetchedUrl();
    expect(`${called.origin}${called.pathname}`).toBe(
      "http://san-mateo.localhost:3000/api/diagnostics",
    );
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

  it("does not cache a read whose session refused, whatever the caller asked for", async () => {
    // There is no actor to key the entry by, so there is no safe entry to
    // write — and a caller that asked for one does not get it (ADR 0004).
    refuseSession();

    await serverApiFetch("/api/diagnostics", { cache: "force-cache" });

    expect(fetchInit().cache).toBe("no-store");
    expect(fetchedUrl().searchParams.has(SCOPE_KEY_PARAM)).toBe(false);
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

/**
 * ADR-0004, which is what this ticket finishes: the reads are cacheable again,
 * and the scope key is what makes that safe.
 */
describe("the scope key serverApiFetch appends", () => {
  it("is the one the resolved context computes", async () => {
    const context = signIn();

    await serverApiFetch("/api/diagnostics");

    expect(fetchedUrl().searchParams.get(SCOPE_KEY_PARAM)).toBe(
      computeScopeKey({
        municipalityId: context.municipalityId,
        actorRole: context.actorRole,
        permissions: context.permissions,
        scope: context.scope ?? null,
      }),
    );
  });

  it("leaves the read's own parameters alone", async () => {
    await serverApiFetch("/api/audit-logs?limit=25&offset=50");

    const called = fetchedUrl();
    expect(called.searchParams.get("limit")).toBe("25");
    expect(called.searchParams.get("offset")).toBe("50");
  });

  it("replaces one a caller put in the path, which is not ours to trust", async () => {
    // The same rule the proxy applies to the tenant headers: a value supplied
    // under a name we set for ourselves is an injection (CODING_STANDARDS 2.2).
    await serverApiFetch(`/api/audit-logs?${SCOPE_KEY_PARAM}=borrowed`);

    const supplied = fetchedUrl().searchParams.getAll(SCOPE_KEY_PARAM);
    const ours = computeScopeKey({
      municipalityId: MUNICIPALITY,
      actorRole: "org:municipal_employee",
      permissions: ["org:audit:read"],
      scope: { kind: "MUNICIPALITY" },
    });

    expect(supplied).toEqual([ours]);
  });

  it("names nothing about the actor in the URL", async () => {
    signIn({ scope: { kind: "BARANGAY", barangayId: BARANGAY } });

    await serverApiFetch("/api/audit-logs");

    const called = String(fetchedUrl());
    expect(called).not.toContain(MUNICIPALITY);
    expect(called).not.toContain(BARANGAY);
  });

  it("is what a client component is handed, since the browser cannot derive one", async () => {
    const context = signIn();

    expect(await currentScopeKey()).toBe(
      computeScopeKey({
        municipalityId: context.municipalityId,
        actorRole: context.actorRole,
        permissions: context.permissions,
        scope: context.scope ?? null,
      }),
    );
  });

  it("does not exist for a request that resolved to no actor", async () => {
    refuseSession();

    expect(await currentScopeKey()).toBeNull();
  });
});

describe("how a read is cached", () => {
  it("is cached, which is the pin this ticket removes", async () => {
    await serverApiFetch("/api/audit-logs");

    expect(fetchInit().cache).toBe("force-cache");
  });

  it("carries the tenant's tags, so a write can invalidate it", async () => {
    await serverApiFetch("/api/audit-logs", { tags: ["audit"] });

    expect(fetchInit().next?.tags).toEqual([
      `t:${MUNICIPALITY}`,
      `t:${MUNICIPALITY}:audit`,
    ]);
  });

  it("honours a caller that needs this read fresh", async () => {
    await serverApiFetch("/api/audit-logs", { cache: "no-store" });

    expect(fetchInit().cache).toBe("no-store");
  });

  it("is not cached at all on the platform's own hostname", async () => {
    // Every actor there resolves to the same tenant-less identity, so one
    // entry would be shared between a super_admin and somebody who is not one
    // — and a cache hit never reaches the handler that re-reads the §21.1
    // grant (§20.2, CODING_STANDARDS 1.6).
    signIn({ municipalityId: null, actorRole: null, permissions: [], scope: null });

    await serverApiFetch("/api/diagnostics", { cache: "force-cache" });

    expect(fetchInit().cache).toBe("no-store");
    expect(fetchInit().next).toBeUndefined();
  });

  it("never caches a write on the caller's behalf", async () => {
    await serverApiFetch("/api/audit-logs", { method: "POST" });

    expect(fetchInit().cache).toBeUndefined();
    expect(fetchInit().next).toBeUndefined();
  });
});

describe("two scopes reading the same URL (ADR-0004's reason to exist)", () => {
  /** One response per call, so a shared entry is visible in the payload. */
  function counter() {
    let served = 0;

    return () => ({ served: ++served });
  }

  it("do not share a cache entry: the second is not served the first's response", async () => {
    modelFetchCache(counter());

    signIn({ scope: { kind: "BARANGAY", barangayId: BARANGAY } });
    const first = await serverApiFetch<{ served: number }>("/api/audit-logs");

    signIn({ scope: { kind: "MUNICIPALITY" } });
    const second = await serverApiFetch<{ served: number }>("/api/audit-logs");

    expect(first).toEqual({ ok: true, data: { served: 1 } });
    // A second entry, freshly served: the first scope's rows did not reach the
    // second scope, which is the disclosure the key exists to prevent.
    expect(second).toEqual({ ok: true, data: { served: 2 } });
    expect(fetchedUrl(0).searchParams.get(SCOPE_KEY_PARAM)).not.toBe(
      fetchedUrl(1).searchParams.get(SCOPE_KEY_PARAM),
    );
  });

  it("do not share one across municipalities either", async () => {
    modelFetchCache(counter());

    signIn({ municipalityId: MUNICIPALITY });
    await serverApiFetch<{ served: number }>("/api/audit-logs");

    signIn({ municipalityId: OTHER_MUNICIPALITY });
    const other = await serverApiFetch<{ served: number }>("/api/audit-logs");

    expect(other).toEqual({ ok: true, data: { served: 2 } });
  });

  it("does serve one scope its own entry twice, or the cache would be pointless", async () => {
    modelFetchCache(counter());

    signIn();
    const first = await serverApiFetch<{ served: number }>("/api/audit-logs");
    const again = await serverApiFetch<{ served: number }>("/api/audit-logs");

    expect(again).toEqual(first);
  });
});

describe("a write's revalidation", () => {
  it("makes the next read reflect it rather than the entry it replaced", async () => {
    let rows = 1;
    modelFetchCache(() => ({ rows }));

    signIn();
    const before = await serverApiFetch<{ rows: number }>("/api/audit-logs", {
      tags: ["audit"],
    });
    expect(before).toEqual({ ok: true, data: { rows: 1 } });

    // The write commits and invalidates the tenant's section (ADR-0004).
    rows = 2;
    revalidateTenantCache(tenantContext(MUNICIPALITY), ["audit"]);

    const after = await serverApiFetch<{ rows: number }>("/api/audit-logs", {
      tags: ["audit"],
    });

    expect(after).toEqual({ ok: true, data: { rows: 2 } });
  });

  it("reaches a read that declared no section, though the write named one", async () => {
    let rows = 1;
    modelFetchCache(() => ({ rows }));

    signIn();
    await serverApiFetch<{ rows: number }>("/api/audit-logs");

    rows = 2;
    revalidateTenantCache(tenantContext(MUNICIPALITY), ["residents"]);

    // The read carries only `t:<id>`, and a sectioned write flushes that too:
    // no cached read of the tenant survives a save (ADR-0004).
    expect(await serverApiFetch<{ rows: number }>("/api/audit-logs")).toEqual({
      ok: true,
      data: { rows: 2 },
    });
  });

  it("reaches a read that declared no section through the tenant-wide flush", async () => {
    let rows = 1;
    modelFetchCache(() => ({ rows }));

    signIn();
    await serverApiFetch<{ rows: number }>("/api/audit-logs");

    rows = 2;
    revalidateTenantCache(tenantContext(MUNICIPALITY));

    expect(await serverApiFetch<{ rows: number }>("/api/audit-logs")).toEqual({
      ok: true,
      data: { rows: 2 },
    });
  });

  it("does not reach another municipality's cached read", async () => {
    let rows = 1;
    modelFetchCache(() => ({ rows }));

    signIn({ municipalityId: OTHER_MUNICIPALITY });
    await serverApiFetch<{ rows: number }>("/api/audit-logs", { tags: ["audit"] });

    rows = 99;
    revalidateTenantCache(tenantContext(MUNICIPALITY), ["audit"]);

    // Still the other tenant's own entry: a write cannot flush a neighbour's
    // cache any more than it can read their rows.
    expect(
      await serverApiFetch<{ rows: number }>("/api/audit-logs", { tags: ["audit"] }),
    ).toEqual({ ok: true, data: { rows: 1 } });
  });
});
