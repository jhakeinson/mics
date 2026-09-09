import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";

import { CORRELATION_HEADER } from "@/lib/logging/correlation";
import {
  isProxyUngatedRoute,
  PROXY_UNGATED_ROUTE_PATTERNS,
  trustedRequestHeaders,
} from "@/proxy";
import { TENANT_HEADERS } from "@/lib/tenant/headers";

const request = (headers: Record<string, string>) =>
  new NextRequest("https://sanroque.mics.example.com/dashboard", { headers });

describe("trustedRequestHeaders", () => {
  it("sets a correlation id on every request", () => {
    const headers = trustedRequestHeaders(request({ host: "sanroque.mics.example.com" }));

    expect(headers.get(CORRELATION_HEADER)).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it("discards a client-supplied correlation id (CODING_STANDARDS 2.2)", () => {
    const headers = trustedRequestHeaders(
      request({ host: "sanroque.mics.example.com", [CORRELATION_HEADER]: "client-chosen" }),
    );

    expect(headers.get(CORRELATION_HEADER)).not.toContain("client-chosen");
  });

  it("discards client-supplied tenant headers (CODING_STANDARDS 2.2)", () => {
    const headers = trustedRequestHeaders(
      request({
        host: "sanroque.mics.example.com",
        [TENANT_HEADERS.slug]: "othertown",
        [TENANT_HEADERS.domainKind]: "CUSTOM_DOMAIN",
        [TENANT_HEADERS.hostname]: "othertown.example.com",
      }),
    );

    // Which tenant the hostname resolves to depends on the deployment's
    // PLATFORM_HOSTNAMES; that the client's values do not survive does not.
    expect(headers.get(TENANT_HEADERS.slug)).not.toBe("othertown");
    expect(headers.get(TENANT_HEADERS.hostname)).not.toContain("othertown.example.com");
    expect([null, "PLATFORM", "PLATFORM_SUBDOMAIN", "CUSTOM_DOMAIN"]).toContain(
      headers.get(TENANT_HEADERS.domainKind),
    );
  });

  it("gives two requests two distinct ids", () => {
    const idOf = () =>
      trustedRequestHeaders(request({ host: "sanroque.mics.example.com" })).get(
        CORRELATION_HEADER,
      );

    expect(idOf()).not.toBe(idOf());
  });
});

describe("the routes the proxy does not gate", () => {
  it("is exactly this list", () => {
    // Pinned as a list, not sampled: a later phase publishing a route has to
    // change this test to do it, which is the point (CODING_STANDARDS 1.6 —
    // the proxy is where "no session needed" is decided).
    //
    // Updated in ticket #26, which is what pinning it was for. `/api(.*)`
    // joined the list and the separate `/api/webhooks(.*)` entry it subsumes
    // left it: API refusals moved to `apiRoute`, which resolves the request
    // context and refuses without one, so an unauthenticated or wrong-tenant
    // API request now leaves with our error contract and correlation id
    // (§85, §86) rather than Clerk's bare 404 — and a record in another tenant
    // is refused by the same code as an id that exists nowhere (§15). The
    // enforcement moved server-side; it did not stop happening.
    expect([...PROXY_UNGATED_ROUTE_PATTERNS]).toEqual([
      "/",
      "/design-tokens",
      "/sign-in(.*)",
      "/sign-up(.*)",
      "/api(.*)",
    ]);
  });

  const at = (pathname: string) =>
    new NextRequest(`https://sanroque.mics.example.com${pathname}`);

  it.each(["/", "/design-tokens", "/sign-in", "/sign-in/factor-one", "/api/webhooks/clerk"])(
    "leaves %s to be reached without the proxy asking for a session",
    (pathname) => {
      expect(isProxyUngatedRoute(at(pathname))).toBe(true);
    },
  );

  it.each([
    // Every API route is ungated in the proxy and gated in the handler. The
    // test that no handler can run without a context is
    // `tests/unit/api-route-context.test.ts`; this only records that the proxy
    // is no longer the thing refusing them.
    "/api/diagnostics",
    "/api/residents",
  ])("leaves %s to the route handler's own refusal", (pathname) => {
    expect(isProxyUngatedRoute(at(pathname))).toBe(true);
  });

  it.each([
    // The two exact entries must not become prefixes: everything under them
    // is as protected as it was before they were published.
    "/design-tokens/tenant",
    "/dashboard",
    "/residents/123",
  ])("still requires a session for %s", (pathname) => {
    expect(isProxyUngatedRoute(at(pathname))).toBe(false);
  });
});
