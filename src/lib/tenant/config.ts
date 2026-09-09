import { serverEnv } from "@/lib/env";

import { type HostnameConfig } from "./hostname";

/**
 * The deployment's hostname configuration, read through `serverEnv()`
 * (CODING_STANDARDS 3.1) in one place.
 *
 * One place because two readers must not disagree: `currentTenant` uses it to
 * decide which municipality a request's hostname resolves to, and the
 * assignment in `@/modules/domains` uses it to decide which hostnames may be
 * given to a municipality. A root domain that differed between them would let
 * a hostname be assigned that no request could ever resolve through.
 */
export function hostnameConfig(): HostnameConfig {
  const env = serverEnv();

  return {
    platformHostnames: env.PLATFORM_HOSTNAMES,
    rootDomain: env.NEXT_PUBLIC_ROOT_DOMAIN,
  };
}
