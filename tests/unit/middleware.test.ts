import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";

import { CORRELATION_HEADER } from "@/lib/logging/correlation";
import { isPublicRoute, PUBLIC_ROUTE_PATTERNS, trustedRequestHeaders } from "@/middleware";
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

describe("the public route list", () => {
  it("is exactly this list", () => {
    // Pinned as a list, not sampled: a later phase publishing a route has to
    // change this test to do it, which is the point (CODING_STANDARDS 1.6 —
    // the middleware is where "no session needed" is decided).
    expect([...PUBLIC_ROUTE_PATTERNS]).toEqual([
      "/",
      "/design-tokens",
      "/sign-in(.*)",
      "/sign-up(.*)",
      "/api/webhooks(.*)",
    ]);
  });

  const at = (pathname: string) =>
    new NextRequest(`https://sanroque.mics.example.com${pathname}`);

  it.each(["/", "/design-tokens", "/sign-in", "/sign-in/factor-one", "/api/webhooks/clerk"])(
    "leaves %s reachable without a session",
    (pathname) => {
      expect(isPublicRoute(at(pathname))).toBe(true);
    },
  );

  it.each([
    // The two exact entries must not become prefixes: everything under them
    // is as protected as it was before they were published.
    "/design-tokens/tenant",
    "/dashboard",
    "/residents/123",
    "/api/diagnostics",
  ])("still requires a session for %s", (pathname) => {
    expect(isPublicRoute(at(pathname))).toBe(false);
  });
});
