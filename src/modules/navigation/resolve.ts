import { mayReadAuditHistory } from "@/app/api/audit-logs/authorize";
import { mayReadBarangays } from "@/app/api/barangays/authorize";
import { mayEditBranding } from "@/app/api/branding/authorize";
import { mayReadDashboard } from "@/app/api/dashboard/predicates";
import { mayReadDomains } from "@/app/api/domains/authorize";
import {
  mayMergeDuplicates,
  mayReadDuplicates,
} from "@/app/api/duplicates/predicates";
import { mayReadFeatureFlagSettings } from "@/app/api/feature-flags/settings/authorize";
import { mayReadReports } from "@/app/api/reports/predicates";
import {
  mayReadResidents,
  mayRegisterResidents,
} from "@/app/api/residents/predicates";
import { mayReadSettings } from "@/app/api/settings/authorize";
import { mayReadUsers } from "@/app/api/users/authorize";
import {
  resolvePlatformAccess,
  type PlatformPermission,
} from "@/lib/auth/platform";
import type { RequestContext } from "@/lib/auth/request-context";
import { isTenantRequestContext } from "@/lib/auth/tenant-request-context";
import type { FeatureFlagKey } from "@/lib/feature-flags/registry";
import { DASHBOARD_FLAG } from "@/modules/dashboard/capability";
import { DUPLICATE_DETECTION_FLAG } from "@/modules/duplicates/capability";
import { ADVANCED_REPORTS_FLAG } from "@/modules/reports/capability";
import { availableReports } from "@/modules/reports/contract";
import { RESIDENT_REGISTRY_FLAG } from "@/modules/residents/capability";

import type {
  NavigationItem,
  NavigationModel,
  NavigationSection,
} from "./contract";

/**
 * Pure navigation resolution (PRD §21.3, §21.4, §22.1, §33, §63; ticket #45).
 *
 * Every entry delegates its authorization check to the route's own pure
 * predicate rather than restating a permission or scope check here, so the
 * navigation shell and the routes behind it cannot drift (CODING_STANDARDS
 * 1.3, 1.4, 1.5, 1.6).
 *
 * Free of database, OpenFeature and Clerk calls so the entire role, scope and
 * capability matrix is unit-testable directly (CODING_STANDARDS 8.1, 8.2).
 */

export type TenantNavigationCapabilities = Readonly<
  Partial<Record<FeatureFlagKey, boolean>>
>;

type TenantNavigationEntry = NavigationItem & {
  readonly mayOpen: (context: RequestContext) => boolean;
  /**
   * Direct capability gate, if this surface is absent when the flag is off.
   * Absent for ungated surfaces (ADR-0023 for `/audit`, and all Settings
   * routes) and for `/reports`, which uses `availableReports`.
   */
  readonly capability?: FeatureFlagKey;
  /**
   * Custom capability check when availability is derived from a contract
   * rather than a single boolean flag (today: `/reports`, which stays
   * available whenever any core report is offered).
   */
  readonly isAvailable?: (capabilities: TenantNavigationCapabilities) => boolean;
  readonly requiredCapability?: () => FeatureFlagKey | null;
};

type TenantNavigationSectionSpec = {
  readonly id: string;
  readonly label: string;
  readonly entries: readonly TenantNavigationEntry[];
};

const TENANT_SECTIONS: readonly TenantNavigationSectionSpec[] = [
  {
    id: "workspace",
    label: "Workspace",
    entries: [
      {
        id: "dashboard",
        label: "Dashboard",
        href: "/dashboard",
        mayOpen: mayReadDashboard,
        capability: DASHBOARD_FLAG,
      },
      {
        id: "residents",
        label: "Residents",
        href: "/residents",
        mayOpen: mayReadResidents,
        capability: RESIDENT_REGISTRY_FLAG,
      },
      {
        id: "register-resident",
        label: "Register resident",
        href: "/residents/new",
        mayOpen: mayRegisterResidents,
        capability: RESIDENT_REGISTRY_FLAG,
      },
      {
        id: "duplicates",
        label: "Duplicate review",
        href: "/duplicates",
        mayOpen: mayReadDuplicates,
        capability: DUPLICATE_DETECTION_FLAG,
      },
      {
        id: "duplicate-merges",
        label: "Duplicates to merge",
        href: "/duplicates/merges",
        mayOpen: mayMergeDuplicates,
        capability: DUPLICATE_DETECTION_FLAG,
      },
      {
        id: "reports",
        label: "Reports",
        href: "/reports",
        mayOpen: mayReadReports,
        isAvailable: (capabilities) =>
          availableReports({
            advanced: capabilities[ADVANCED_REPORTS_FLAG] === true,
          }).length > 0,
        requiredCapability: () =>
          availableReports({ advanced: false }).length > 0
            ? null
            : ADVANCED_REPORTS_FLAG,
      },
      {
        id: "audit",
        label: "Audit trail",
        href: "/audit",
        // ADR-0023: the audit trail is ungated accountability, never behind a flag.
        mayOpen: mayReadAuditHistory,
      },
    ],
  },
  {
    id: "settings",
    label: "Settings",
    entries: [
      {
        id: "settings-branding",
        label: "Branding",
        href: "/settings/branding",
        mayOpen: mayEditBranding,
      },
      {
        id: "settings-barangays",
        label: "Barangays",
        href: "/settings/barangays",
        mayOpen: mayReadBarangays,
      },
      {
        id: "settings-users",
        label: "Users",
        href: "/settings/users",
        mayOpen: mayReadUsers,
      },
      {
        id: "settings-thresholds",
        label: "Age classification",
        href: "/settings/thresholds",
        mayOpen: mayReadSettings,
      },
      {
        id: "settings-feature-flags",
        label: "Optional features",
        href: "/settings/feature-flags",
        mayOpen: mayReadFeatureFlagSettings,
      },
      {
        id: "settings-domains",
        label: "Domains",
        href: "/settings/domains",
        mayOpen: mayReadDomains,
      },
    ],
  },
];

type PlatformNavigationEntry = NavigationItem & {
  readonly permission: PlatformPermission;
};

const PLATFORM_ENTRIES: readonly PlatformNavigationEntry[] = [
  {
    id: "platform-municipalities",
    label: "Municipalities",
    href: "/platform/municipalities",
    permission: "municipality.read",
  },
  {
    id: "platform-domains",
    label: "Domains",
    href: "/platform/domains",
    permission: "municipality.read",
  },
  {
    id: "platform-feature-flags",
    label: "Feature flags",
    href: "/platform/feature-flags",
    permission: "platform.feature_flag.read",
  },
  {
    id: "platform-audit",
    label: "Audit trail",
    href: "/platform/audit",
    permission: "platform.audit.read",
  },
];

function entryAvailable(
  entry: TenantNavigationEntry,
  capabilities: TenantNavigationCapabilities,
): boolean {
  if (entry.isAvailable !== undefined) {
    return entry.isAvailable(capabilities);
  }

  if (entry.capability !== undefined) {
    // CODING_STANDARDS 5.2: an unevaluated capability defaults closed.
    return capabilities[entry.capability] === true;
  }

  return true;
}

/**
 * The deduplicated set of feature flags the server needs to evaluate to build
 * tenant navigation for `context`.
 *
 * Only flags for entries this actor actually has permission and scope to open
 * are requested, avoiding unnecessary flag reads for unscoped actors or
 * surfaces the caller cannot reach anyway. For `/reports`, core reports are
 * checked first and `advanced_reports` is only needed if no core report is
 * offered.
 */
export function requiredTenantCapabilities(
  context: RequestContext,
): readonly FeatureFlagKey[] {
  if (!isTenantRequestContext(context)) {
    return [];
  }

  const keys: FeatureFlagKey[] = [];

  for (const section of TENANT_SECTIONS) {
    for (const entry of section.entries) {
      if (!entry.mayOpen(context)) {
        continue;
      }

      const key =
        entry.requiredCapability !== undefined
          ? entry.requiredCapability()
          : (entry.capability ?? null);

      if (key !== null && !keys.includes(key)) {
        keys.push(key);
      }
    }
  }

  return keys;
}

/**
 * Resolves the tenant navigation shell from an actor's resolved context and
 * evaluated capabilities, or `null` when nothing is reachable.
 *
 * Empty sections (such as Settings for a barangay employee) are omitted along
 * with their heading. An unscoped or platform context resolves to `null`.
 */
export function resolveTenantNavigation(
  context: RequestContext,
  capabilities: TenantNavigationCapabilities,
): NavigationModel | null {
  if (!isTenantRequestContext(context)) {
    return null;
  }

  const sections: NavigationSection[] = [];

  for (const section of TENANT_SECTIONS) {
    const items: NavigationItem[] = [];

    for (const entry of section.entries) {
      if (entry.mayOpen(context) && entryAvailable(entry, capabilities)) {
        items.push({ id: entry.id, label: entry.label, href: entry.href });
      }
    }

    if (items.length > 0) {
      sections.push({ id: section.id, label: section.label, items });
    }
  }

  if (sections.length === 0) {
    return null;
  }

  return {
    kind: "TENANT",
    label: "Municipal navigation",
    sections,
  };
}

/**
 * Resolves the platform navigation shell for the platform hostname, or `null`
 * when the request is tenant-scoped or carries no granted platform entry.
 *
 * Delegates every entry to `resolvePlatformAccess`, so a tenant hostname or
 * active organization is refused even when `isSuperAdmin` is true (§21.4).
 */
export function resolvePlatformNavigation(request: {
  readonly isSuperAdmin: boolean;
  readonly municipalityId: string | null;
  readonly organizationId: string | null;
}): NavigationModel | null {
  const items: NavigationItem[] = [];

  for (const entry of PLATFORM_ENTRIES) {
    const access = resolvePlatformAccess({
      ...request,
      permission: entry.permission,
    });

    if (access.kind === "GRANTED") {
      items.push({ id: entry.id, label: entry.label, href: entry.href });
    }
  }

  if (items.length === 0) {
    return null;
  }

  return {
    kind: "PLATFORM",
    label: "Platform navigation",
    sections: [
      {
        id: "platform",
        label: "Platform",
        items,
      },
    ],
  };
}
