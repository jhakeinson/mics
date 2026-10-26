import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";
import { NextResponse, type NextRequest } from "next/server";

import { applyCorrelationId, CORRELATION_HEADER } from "@/lib/logging/correlation";
import {
  TENANT_HEADERS,
  TENANT_HEADER_NAMES,
  inboundHostname,
} from "@/lib/tenant/headers";
import {
  DEFAULT_ROOT_DOMAIN,
  parsePlatformHostnames,
  resolveHostname,
} from "@/lib/tenant/hostname";

/**
 * Routes the proxy does not gate. Everything else needs a session before it
 * reaches the application.
 *
 * "Ungated" is not "public". `/api(.*)` is here because an API refusal is the
 * route handler's job: `apiRoute` in `src/lib/api/route.ts` resolves the
 * request context and refuses without it, so the caller gets our error
 * contract and a correlation id (§85, §86) instead of Clerk's bare 404, and a
 * record in another tenant is refused by the same code path as an id that
 * exists nowhere (§15). Enforcement moved server-side; it did not stop
 * happening (CODING_STANDARDS 1.6). The Clerk webhook (§16.3) is covered by
 * the same entry and verifies a Svix signature rather than a session.
 */
export const PROXY_UNGATED_ROUTE_PATTERNS = [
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
  "/api(.*)",
] as const;

/**
 * Whether the proxy lets a request through unauthenticated — the matcher the
 * proxy itself consults, exported so a test exercises that one rather than a
 * copy of it built from the same patterns.
 *
 * Spread because `createRouteMatcher` takes a mutable array; the patterns stay
 * readonly so a test can pin the list.
 */
export const isProxyUngatedRoute = createRouteMatcher([...PROXY_UNGATED_ROUTE_PATTERNS]);

/**
 * Read from `process.env` rather than `serverEnv()`, which is CODING_STANDARDS
 * 3.1's one exception.
 *
 * Kept as the exception through this rewrite: `serverEnv()` validates the whole
 * deployment — the Clerk secret, both database URLs — and a proxy that failed
 * to boot over a variable it never reads would take every request down with
 * it, including the sign-in page. The two hostname variables it does read are
 * the ones `serverEnv()` defaults identically, through `DEFAULT_ROOT_DOMAIN`.
 */
const hostnameConfig = {
  platformHostnames: parsePlatformHostnames(process.env.PLATFORM_HOSTNAMES),
  rootDomain: process.env.NEXT_PUBLIC_ROOT_DOMAIN ?? DEFAULT_ROOT_DOMAIN,
};

/**
 * Republishes the request's hostname and a freshly minted correlation id as
 * trusted headers.
 *
 * Any inbound copy of a header we set is discarded first, so a client can
 * neither inject a tenant (PRD §80) nor choose the id its request is logged
 * and audited under (PRD §86).
 */
export function trustedRequestHeaders(request: NextRequest): Headers {
  const headers = new Headers(request.headers);

  for (const name of TENANT_HEADER_NAMES) {
    headers.delete(name);
  }

  applyCorrelationId(headers);

  const resolution = resolveHostname(inboundHostname(request.headers), hostnameConfig);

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

  if (!isProxyUngatedRoute(request)) {
    // A page, so a redirect to sign-in is the useful answer. It is the same
    // answer on every hostname, which is what keeps an anonymous visitor from
    // learning whether a municipality exists by which refusal they get
    // (CODING_STANDARDS 7.2).
    await auth.protect();
  }

  // Session resolution proper — reconciling the hostname's tenant with the
  // session's active organization (PRD §20), the account-status check (§16.5)
  // and the scope — is `resolveRequestContext()` in `src/modules/auth`. It
  // runs server-side, where the database and the full Clerk session are
  // available, and the proxy stays an optimistic gate: Next's own guidance is
  // that a proxy is not a session-management or authorization solution.
  const response = NextResponse.next({ request: { headers } });
  // Pages need the same incident handle as API responses (§86); forwarding
  // only the request header left a browser's page response untraceable.
  response.headers.set(CORRELATION_HEADER, headers.get(CORRELATION_HEADER)!);
  return response;
});

export default proxy;

export const config = {
  matcher: [
    // Skip Next internals and static files unless they appear as search params.
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    "/(api|trpc)(.*)",
  ],
};
