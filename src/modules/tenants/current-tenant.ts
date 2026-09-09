import { headers } from "next/headers";
import { cache } from "react";

import { db } from "@/db/client";
import { serverEnv } from "@/lib/env";
import { requestLogger } from "@/lib/logging/server";
import { inboundHostname } from "@/lib/tenant/headers";
import type { HostnameConfig } from "@/lib/tenant/hostname";

import { type TenantResolution, resolveTenant } from "./resolution";

/**
 * The current request's tenant (PRD §13).
 *
 * Resolved from the hostname the request arrived on and from nothing else: a
 * municipality id in a query string, a body or a client header takes no part
 * (PRD §14, CODING_STANDARDS 1.1). It reads the same header `src/proxy.ts`
 * reads, through `inboundHostname`, so the tenant a request is served as and
 * the tenant its trusted headers name cannot come from two different places.
 */

/** The hostname configuration, read through `serverEnv()` (CODING_STANDARDS 3.1). */
function hostnameConfig(): HostnameConfig {
  const env = serverEnv();

  return {
    platformHostnames: env.PLATFORM_HOSTNAMES,
    rootDomain: env.NEXT_PUBLIC_ROOT_DOMAIN,
  };
}

/**
 * One resolution, logged if it fails. `currentTenant` is the wrapped export
 * every caller uses; this is exported for the integration suite, which drives
 * it without a React request scope.
 *
 * A miss is logged rather than surfaced: the visitor gets a page that names no
 * municipality (CODING_STANDARDS 7.2), so the hostname that failed and the
 * correlation id to read the rest of the request under only exist in the log
 * (PRD §86, CODING_STANDARDS 7.1, 7.3).
 */
export async function resolveCurrentTenant(): Promise<TenantResolution> {
  const resolution = await resolveTenant(
    db,
    inboundHostname(await headers()),
    hostnameConfig(),
  );

  if (resolution.kind === "NO_TENANT") {
    const logger = await requestLogger();

    logger.warn("Hostname resolved to no tenant", {
      hostname: resolution.hostname,
      reason: resolution.reason,
    });
  }

  return resolution;
}

/**
 * Memoized for the life of the request by React's `cache`, so a layout, a page
 * and a route handler asking for the tenant cost one lookup between them
 * rather than one each.
 *
 * `cache` and not a module-level variable: the process serves every tenant's
 * requests, and a value cached across them would hand one municipality's
 * tenant to another's request.
 */
export const currentTenant = cache(resolveCurrentTenant);
