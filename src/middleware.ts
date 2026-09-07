import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server";
import { NextResponse, type NextRequest } from "next/server";

import { TENANT_HEADERS, TENANT_HEADER_NAMES } from "@/lib/tenant/headers";
import { parsePlatformHostnames, resolveHostname } from "@/lib/tenant/hostname";

/**
 * Routes reachable without a session. Everything else requires one.
 *
 * The webhook route is public because Clerk calls it unauthenticated; it
 * verifies the Svix signature instead.
 */
const isPublicRoute = createRouteMatcher([
  "/sign-in(.*)",
  "/sign-up(.*)",
  "/api/webhooks(.*)",
]);

const hostnameConfig = {
  platformHostnames: parsePlatformHostnames(process.env.PLATFORM_HOSTNAMES),
  rootDomain: process.env.NEXT_PUBLIC_ROOT_DOMAIN ?? "localhost",
};

/**
 * Reads the hostname from the request and republishes it as trusted headers.
 *
 * `x-forwarded-host` is preferred because Vercel sets it, and it is the only
 * one of the two a proxy is allowed to rewrite. Any inbound copy of our own
 * headers is discarded first so a client cannot inject a tenant (PRD §80).
 */
function withTenantHeaders(request: NextRequest) {
  const headers = new Headers(request.headers);

  for (const name of TENANT_HEADER_NAMES) {
    headers.delete(name);
  }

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

  return NextResponse.next({ request: { headers } });
}

export default clerkMiddleware(async (auth, request) => {
  if (!isPublicRoute(request)) {
    await auth.protect();
  }

  // Tenant resolution proper — matching the hostname against the session's
  // active organization (PRD §20) — happens server-side, where the database
  // and the full Clerk session are available.
  return withTenantHeaders(request);
});

export const config = {
  matcher: [
    // Skip Next internals and static files unless they appear as search params.
    "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
    "/(api|trpc)(.*)",
  ],
};
