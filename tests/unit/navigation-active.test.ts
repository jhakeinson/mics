import { describe, expect, it } from "vitest";

import { isNavigationItemActive } from "@/modules/navigation/active";
import {
  NAVIGATION_ITEM_IDS,
  type NavigationItemId,
} from "@/modules/navigation/contract";

/**
 * Active-route matching for the navigation shell (#45).
 *
 * Proves that every top-level and nested route activates its exact owning item
 * and never marks two items as `aria-current="page"` at once.
 */

function activeIdsFor(pathname: string): NavigationItemId[] {
  return NAVIGATION_ITEM_IDS.filter((id) => isNavigationItemActive(pathname, id));
}

describe("active navigation item matching", () => {
  it.each<[string, NavigationItemId]>([
    ["/dashboard", "dashboard"],
    ["/dashboard/", "dashboard"],
    ["/residents", "residents"],
    ["/residents?page=2", "residents"],
    ["/residents/0192f0e1-4c2a-7f3b-8a11-0000000000a1", "residents"],
    ["/residents/0192f0e1-4c2a-7f3b-8a11-0000000000a1/edit", "residents"],
    ["/residents/new", "register-resident"],
    ["/residents/new/", "register-resident"],
    ["/duplicates", "duplicates"],
    ["/duplicates/merges", "duplicate-merges"],
    ["/duplicates/0192f0e1-4c2a-7f3b-8a11-0000000000c1/merge", "duplicate-merges"],
    ["/reports", "reports"],
    ["/reports/residents-by-barangay", "reports"],
    ["/reports/data-quality-issues", "reports"],
    ["/audit", "audit"],
    ["/settings/branding", "settings-branding"],
    ["/settings/barangays", "settings-barangays"],
    ["/settings/users", "settings-users"],
    ["/settings/thresholds", "settings-thresholds"],
    ["/settings/feature-flags", "settings-feature-flags"],
    ["/settings/domains", "settings-domains"],
    ["/platform/municipalities", "platform-municipalities"],
    ["/platform/domains", "platform-domains"],
    ["/platform/feature-flags", "platform-feature-flags"],
    ["/platform/feature-flags/resident_registry", "platform-feature-flags"],
    ["/platform/audit", "platform-audit"],
  ])("matches %s to %s and nothing else", (pathname, expected) => {
    expect(activeIdsFor(pathname)).toEqual([expected]);
  });

  it.each([
    "/",
    "/sign-in",
    "/sign-up",
    "/design-tokens",
    "/diagnostics",
    "/residents-archive",
    "/dashboard/extra",
    "/duplicates/abc",
    "/duplicates/abc/merge/extra",
    "/settings",
    "/settings/branding/extra",
    "/platform",
    "/platform/municipalities/123",
    "/platform/audit/extra",
  ])("activates no item for %s", (pathname) => {
    expect(activeIdsFor(pathname)).toEqual([]);
  });
});
