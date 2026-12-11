import { isTenantRequestContext } from "@/lib/auth/tenant-request-context";
import type { FeatureFlagKey } from "@/lib/feature-flags/registry";
import { requestLogger } from "@/lib/logging/server";
import {
  readIsSuperAdmin,
  resolveRequestContext,
  type SessionResolution,
} from "@/modules/auth";
import { availableFeature } from "@/modules/feature-flags";

import type { NavigationModel } from "./contract";
import {
  requiredTenantCapabilities,
  resolvePlatformNavigation,
  resolveTenantNavigation,
} from "./resolve";

/**
 * Request-time navigation resolution (PRD §20, §21.1, §21.3, §21.4, §33, §63;
 * ticket #45).
 *
 * Called from `src/app/template.tsx` so every navigation gets fresh
 * authorization and capability visibility without keeping stale navigation
 * state across client transitions. `resolveRequestContext` is memoized per
 * request, so this shares one session resolution with the page below it.
 *
 * Infrastructure failures are logged and collapse into `null` (rendering no
 * shell), matching `resolvedTenant()` in `src/app/layout.tsx` so public routes
 * like `/sign-in` and `/design-tokens` keep rendering during an outage
 * (CODING_STANDARDS 7.1).
 */
export async function resolveNavigation(): Promise<NavigationModel | null> {
  let resolution: SessionResolution;

  try {
    resolution = await resolveRequestContext();
  } catch (error) {
    const logger = await requestLogger();

    logger.error(
      "Could not resolve request context for navigation; rendering without shell",
      { error },
    );

    return null;
  }

  if (resolution.kind !== "RESOLVED") {
    return null;
  }

  const { context } = resolution;

  if (isTenantRequestContext(context)) {
    const capabilities: Partial<Record<FeatureFlagKey, boolean>> = {};

    for (const key of requiredTenantCapabilities(context)) {
      try {
        capabilities[key] = (await availableFeature(context, key)) !== null;
      } catch (error) {
        const logger = await requestLogger();

        logger.error(
          "Could not evaluate feature flag for navigation; treating capability as unavailable",
          { featureFlag: key, error },
        );
        // CODING_STANDARDS 5.2: fail closed when a capability cannot be evaluated.
        capabilities[key] = false;
      }
    }

    return resolveTenantNavigation(context, capabilities);
  }

  if (context.organizationId !== null) {
    return null;
  }

  // §21.1: verify platform authority fresh on every render, never cached.
  let isSuperAdmin: boolean;

  try {
    isSuperAdmin = await readIsSuperAdmin(context.clerkUserId);
  } catch (error) {
    const logger = await requestLogger();

    logger.error(
      "Could not verify platform role for navigation; rendering without shell",
      { error },
    );

    return null;
  }

  return resolvePlatformNavigation({
    isSuperAdmin,
    municipalityId: context.municipalityId,
    organizationId: context.organizationId,
  });
}
