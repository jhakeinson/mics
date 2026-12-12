import type { NavigationItemId } from "./contract";

/**
 * Pure active-route matching for the navigation shell (#45).
 *
 * Kept client-safe and free of Next.js imports so unit tests can exhaustively
 * prove that at most one navigation entry carries `aria-current="page"` for
 * every top-level and nested route in the application (CODING_STANDARDS 8.1).
 */

const DUPLICATE_MERGE_DETAIL = /^\/duplicates\/[^/]+\/merge$/;

function normalizePathname(pathname: string): string {
  const withoutQueryOrHash = pathname.split(/[?#]/, 1)[0] ?? "";

  if (withoutQueryOrHash.length > 1 && withoutQueryOrHash.endsWith("/")) {
    return withoutQueryOrHash.slice(0, -1);
  }

  return withoutQueryOrHash;
}

const ACTIVE_MATCHERS: Readonly<Record<NavigationItemId, (path: string) => boolean>> = {
  dashboard: (path) => path === "/dashboard",
  residents: (path) =>
    path === "/residents" ||
    (path.startsWith("/residents/") && path !== "/residents/new"),
  "register-resident": (path) => path === "/residents/new",
  duplicates: (path) => path === "/duplicates",
  "duplicate-merges": (path) =>
    path === "/duplicates/merges" || DUPLICATE_MERGE_DETAIL.test(path),
  reports: (path) => path === "/reports" || path.startsWith("/reports/"),
  audit: (path) => path === "/audit",
  "settings-branding": (path) => path === "/settings/branding",
  "settings-barangays": (path) => path === "/settings/barangays",
  "settings-users": (path) => path === "/settings/users",
  "settings-thresholds": (path) => path === "/settings/thresholds",
  "settings-feature-flags": (path) => path === "/settings/feature-flags",
  "settings-domains": (path) => path === "/settings/domains",
  "platform-municipalities": (path) => path === "/platform/municipalities",
  "platform-domains": (path) => path === "/platform/domains",
  "platform-feature-flags": (path) =>
    path === "/platform/feature-flags" ||
    path.startsWith("/platform/feature-flags/"),
  "platform-audit": (path) => path === "/platform/audit",
};

/**
 * Whether the navigation item identified by `id` represents the current page
 * for `pathname`.
 */
export function isNavigationItemActive(
  pathname: string,
  id: NavigationItemId,
): boolean {
  return ACTIVE_MATCHERS[id](normalizePathname(pathname));
}
