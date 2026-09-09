import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";
import { NextResponse, type NextRequest } from "next/server";

import { applyCorrelationId } from "@/lib/logging/correlation";
import { TENANT_HEADERS, TENANT_HEADER_NAMES } from "@/lib/tenant/headers";
import { parsePlatformHostnames, resolveHostname } from "@/lib/tenant/hostname";

/**
 * Routes reachable without a session. Everything else requires one.
 *
 * The webhook route is public because Clerk calls it unauthenticated; it
 * verifies the Svix signature instead.
 */
export const PUBLIC_ROUTE_PATTERNS = [
  // The landing page and the design token showcase (§17.2) render no tenant
  // data and nothing derived from a session, and the nightly Playwright smoke
  // test reads them without credentials — which is what keeps that workflow
  // free of secrets. Both are exact patterns on purpose: `/design-tokens(.*)`
  // would publish any child route added later, and `/` must not become a
  // prefix match for the whole application.
  "/",
  "/design-tokens",
  "/sign-in(.*)",
  "/sign-up(.*)",
  "/api/webhooks(.*)",
] as const;

/**
 * Whether a request may proceed without a session — the matcher the proxy
 * itself consults, exported so a test exercises that one rather than a copy of
 * it built from the same patterns.
 *
 * Spread because `createRouteMatcher` takes a mutable array; the patterns stay
 * readonly so a test can pin the list.
 */
export const isPublicRoute = createRouteMatcher([...PUBLIC_ROUTE_PATTERNS]);

/**
 * Read from `process.env` rather than `serverEnv()`, which is CODING_STANDARDS
 * 3.1's one exception. The proxy runtime is Node and cannot be configured
 * (Next 16 dropped edge support for this convention), so the bundling reason
 * for the exception is weaker than it was under `middleware`; changing it is a
 * behavioural question for the proxy rewrite, not for this rename.
 */
const hostnameConfig = {
  platformHostnames: parsePlatformHostnames(process.env.PLATFORM_HOSTNAMES),
  rootDomain: process.env.NEXT_PUBLIC_ROOT_DOMAIN ?? "localhost",
};

/**
 * Republishes the request's hostname and a freshly minted correlation id as
 * trusted headers.
 *
 * `x-forwarded-host` is preferred because Vercel sets it, and it is the only
 * one of the two a proxy is allowed to rewrite. Any inbound copy of a header
 * we set is discarded first, so a client can neither inject a tenant (PRD §80)
 * nor choose the id its request is logged and audited under (PRD §86).
 */
export function trustedRequestHeaders(request: NextRequest): Headers {
  const headers = new Headers(request.headers);

  for (const name of TENANT_HEADER_NAMES) {
    headers.delete(name);
  }

  applyCorrelationId(headers);

  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  const resolution = resolveHostname(host, hostnameConfig);

  if (resolution) {
    headers.set(TENANT_HEADERS.domainKind, resolution.kind);

    if (resolution.kind === "PLATFORM_SUBDOMAIN") {
      headers.set(TENANT_HEADERS.slug, resolution.slug);
    }

    if (resolution.kind === "CUSTOM_DOMAIN") {
      headers.set(TENANT_HEADERS.hostname, resolution.hostname);
    }
  }

  return headers;
}

const proxy = clerkMiddleware(async (auth, request) => {
  // Before the guard: `protect()` redirects an unauthenticated request, and a
  // rejected request is the one an operator is most likely to be asked about.
  const headers = trustedRequestHeaders(request);

  if (!isPublicRoute(request)) {
    await auth.protect();
  }

  // Tenant resolution proper — matching the hostname against the session's
  // active organization (PRD §20) — happens server-side, where the database
  // and the full Clerk session are available.
  return NextResponse.next({ request: { headers } });
});

export default proxy;

export const config = {
  matcher: [
    // Skip Next internals and static files unless they appear as search params.
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    "/(api|trpc)(.*)",
  ],
};
