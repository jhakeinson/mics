import { NextRequest } from "next/server";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  auditLogs,
  barangays,
  featureFlags,
  municipalities,
  systemSettings,
} from "@/db/schema";
import type { OrganizationRole } from "@/lib/auth/scope";
import { ROLE_PERMISSION_MATRIX } from "@/lib/authorization/role-matrix";
import type { FeatureFlagKey } from "@/lib/feature-flags/registry";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";
import { PLATFORM_ROLE_METADATA_KEY, SUPER_ADMIN_ROLE } from "@/modules/auth/super-admin";
import { DASHBOARD_FLAG } from "@/modules/dashboard/capability";
import { DUPLICATE_DETECTION_FLAG } from "@/modules/duplicates/capability";
import { RESIDENT_REGISTRY_FLAG } from "@/modules/residents/capability";

/**
 * End-to-end server resolution of the navigation shell over real tenant,
 * barangay, users-mirror and feature-flag rows (PRD §14, §16.5, §20, §21.1,
 * §21.3, §21.4, §22.1, §33, §63; ticket #45).
 *
 * Clerk is the one external dependency faked; hostname resolution, session
 * reconciliation, mirror lookups, scope narrowing and OpenFeature evaluation
 * all run against the real local test database (CODING_STANDARDS 8.3).
 */

const request = vi.hoisted(() => ({
  headers: new Headers(),
  scope: {} as object,
}));

const clerk = vi.hoisted(() => ({
  session: {
    userId: null as string | null,
    orgId: undefined as string | undefined,
    orgRole: undefined as string | undefined,
    orgPermissions: undefined as string[] | undefined,
  },
  publicMetadata: {} as Record<string, unknown>,
  memberships: [] as { organization: { id: string }; role: string; permissions: string[] }[],
}));

vi.mock("next/headers", () => ({
  headers: async () => request.headers,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();

  return {
    ...actual,
    cache: <Args extends unknown[], Result>(fn: (...args: Args) => Result) => {
      const memo = new WeakMap<object, Result>();

      return (...args: Args): Result => {
        if (!memo.has(request.scope)) {
          memo.set(request.scope, fn(...args));
        }

        return memo.get(request.scope)!;
      };
    },
  };
});

vi.mock("@clerk/nextjs/server", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();

  return {
    ...actual,
    auth: async () => clerk.session,
    clerkClient: async () => ({
      users: {
        getUser: async (userId: string) => ({
          id: userId,
          publicMetadata: clerk.publicMetadata,
        }),
        getOrganizationMembershipList: async () => ({
          data: clerk.memberships,
          totalCount: clerk.memberships.length,
        }),
      },
    }),
  };
});

const { db, closeClient } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { trustedRequestHeaders } = await import("@/proxy");
const { featureFlagRowCache } = await import("@/modules/feature-flags/source");
const { resolveNavigation } = await import("@/modules/navigation/server");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";
const ENVIRONMENT = "test";

const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
const PLATFORM_HOST = "localhost:3000";
const UNKNOWN_HOST = "nobody.localhost:3000";

let sanRoqueId = "";
let exampleCityId = "";
let sanRoqueBarangayId = "";

function beginRequest(host: string): void {
  const raw = new Headers({
    host,
    "user-agent": "vitest",
    "x-forwarded-for": "203.0.113.7",
  });
  const headers = trustedRequestHeaders(
    new NextRequest(`http://${host}/`, { headers: raw }),
  );

  headers.set(CORRELATION_HEADER, CORRELATION_ID);

  request.scope = {};
  request.headers = headers;
}

async function signInAtTenant(
  host: string,
  orgId: string,
  options: {
    userId?: string;
    role: OrganizationRole;
    barangayId?: string | null;
    status?: "ACTIVE" | "INACTIVE";
  },
): Promise<void> {
  const userId = options.userId ?? "user_2member";

  beginRequest(host);
  clerk.session = {
    userId,
    orgId,
    orgRole: options.role,
    orgPermissions: [...ROLE_PERMISSION_MATRIX[options.role]],
  };

  await mirrorMembership(db, {
    clerkOrgId: orgId,
    clerkUserId: userId,
    role: options.role,
    barangayId: options.barangayId ?? null,
    status: options.status ?? "ACTIVE",
  });
}

async function enableFlags(
  municipalityId: string,
  keys: readonly FeatureFlagKey[],
): Promise<void> {
  for (const key of keys) {
    await db.insert(featureFlags).values({
      key,
      municipalityId,
      environment: ENVIRONMENT,
      enabled: true,
      config: null,
    });
  }

  featureFlagRowCache.clear();
}

beforeAll(() => {
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
});

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});

  featureFlagRowCache.clear();

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings}, ${featureFlags} cascade`,
  );
  await seed(db);

  clerk.session = {
    userId: null,
    orgId: undefined,
    orgRole: undefined,
    orgPermissions: undefined,
  };
  clerk.publicMetadata = {};
  clerk.memberships = [];

  const [sanRoque, exampleCity] = await Promise.all(
    DEMO_MUNICIPALITIES.map(async (demo) => {
      const [row] = await db
        .select({ id: municipalities.id })
        .from(municipalities)
        .where(eq(municipalities.psgcCode, demo.municipality.psgcCode));

      return row!.id;
    }),
  );

  sanRoqueId = sanRoque!;
  exampleCityId = exampleCity!;

  await Promise.all(
    [
      [sanRoqueId, SAN_ROQUE_ORG],
      [exampleCityId, EXAMPLE_CITY_ORG],
    ].map(([id, clerkOrgId]) =>
      db.update(municipalities).set({ clerkOrgId }).where(eq(municipalities.id, id!)),
    ),
  );

  const [barangay] = await db
    .select({ id: barangays.id })
    .from(barangays)
    .where(eq(barangays.municipalityId, sanRoqueId))
    .limit(1);

  sanRoqueBarangayId = barangay!.id;
});

afterAll(async () => {
  await closeClient(db);
});

describe("resolveNavigation across real tenant, session and feature-flag state", () => {
  it("returns null for an unauthenticated visitor or an unknown hostname", async () => {
    beginRequest(SAN_ROQUE_HOST);
    expect(await resolveNavigation()).toBeNull();

    beginRequest(UNKNOWN_HOST);
    clerk.session = {
      userId: "user_2admin",
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:municipal_admin",
      orgPermissions: [...ROLE_PERMISSION_MATRIX["org:municipal_admin"]],
    };
    expect(await resolveNavigation()).toBeNull();
  });

  it("returns null for an unassigned barangay user or a deactivated account (§56.1, §16.5)", async () => {
    await enableFlags(sanRoqueId, [DASHBOARD_FLAG, RESIDENT_REGISTRY_FLAG, DUPLICATE_DETECTION_FLAG]);

    await signInAtTenant(SAN_ROQUE_HOST, SAN_ROQUE_ORG, {
      userId: "user_2unassigned",
      role: "org:barangay_employee",
      barangayId: null,
    });
    expect(await resolveNavigation()).toBeNull();

    await signInAtTenant(SAN_ROQUE_HOST, SAN_ROQUE_ORG, {
      userId: "user_2inactive",
      role: "org:municipal_admin",
      status: "INACTIVE",
    });
    expect(await resolveNavigation()).toBeNull();
  });

  it("isolates tenant capabilities by hostname for the same municipal administrator", async () => {
    await enableFlags(sanRoqueId, [DASHBOARD_FLAG, RESIDENT_REGISTRY_FLAG, DUPLICATE_DETECTION_FLAG]);

    await signInAtTenant(SAN_ROQUE_HOST, SAN_ROQUE_ORG, {
      role: "org:municipal_admin",
    });
    const enabled = await resolveNavigation();

    expect(enabled?.kind).toBe("TENANT");
    expect(enabled?.label).toBe("Municipal navigation");
    expect(enabled?.sections.map((section) => section.label)).toEqual([
      "Workspace",
      "Settings",
    ]);
    expect(enabled?.sections[0]?.items.map((item) => item.href)).toEqual([
      "/dashboard",
      "/residents",
      "/duplicates",
      "/duplicates/merges",
      "/reports",
      "/audit",
    ]);
    expect(enabled?.sections[1]?.items.map((item) => item.href)).toEqual([
      "/settings/branding",
      "/settings/barangays",
      "/settings/users",
      "/settings/thresholds",
      "/settings/feature-flags",
      "/settings/domains",
    ]);

    // Same actor on Example City where all flags remain at their seeded default (off).
    await signInAtTenant(EXAMPLE_CITY_HOST, EXAMPLE_CITY_ORG, {
      role: "org:municipal_admin",
    });
    const disabled = await resolveNavigation();

    expect(disabled?.sections[0]?.items.map((item) => item.href)).toEqual([
      "/reports",
      "/audit",
    ]);
    expect(disabled?.sections[1]?.items.map((item) => item.href)).toEqual([
      "/settings/branding",
      "/settings/barangays",
      "/settings/users",
      "/settings/thresholds",
      "/settings/feature-flags",
      "/settings/domains",
    ]);
  });

  it("omits Settings for a scoped barangay employee and includes Register resident", async () => {
    await enableFlags(sanRoqueId, [DASHBOARD_FLAG, RESIDENT_REGISTRY_FLAG, DUPLICATE_DETECTION_FLAG]);

    await signInAtTenant(SAN_ROQUE_HOST, SAN_ROQUE_ORG, {
      userId: "user_2clerk",
      role: "org:barangay_employee",
      barangayId: sanRoqueBarangayId,
    });
    const nav = await resolveNavigation();

    expect(nav?.sections.map((section) => section.label)).toEqual(["Workspace"]);
    expect(nav?.sections[0]?.items.map((item) => item.href)).toEqual([
      "/dashboard",
      "/residents",
      "/residents/new",
      "/duplicates",
      "/reports",
    ]);
  });

  it("renders Platform navigation only for a freshly verified super_admin on the platform hostname (§21.1, §21.4)", async () => {
    clerk.publicMetadata = { [PLATFORM_ROLE_METADATA_KEY]: SUPER_ADMIN_ROLE };
    clerk.session = {
      userId: "user_2super",
      orgId: undefined,
      orgRole: undefined,
      orgPermissions: undefined,
    };

    beginRequest(PLATFORM_HOST);
    const platformNav = await resolveNavigation();

    expect(platformNav?.kind).toBe("PLATFORM");
    expect(platformNav?.label).toBe("Platform navigation");
    expect(platformNav?.sections[0]?.items.map((item) => item.href)).toEqual([
      "/platform/municipalities",
      "/platform/domains",
      "/platform/feature-flags",
      "/platform/audit",
    ]);

    // Revoking super_admin immediately removes the platform shell on the next request.
    clerk.publicMetadata = {};
    beginRequest(PLATFORM_HOST);
    expect(await resolveNavigation()).toBeNull();

    // A verified super_admin browsing a tenant hostname receives tenant navigation, never platform entries.
    clerk.publicMetadata = { [PLATFORM_ROLE_METADATA_KEY]: SUPER_ADMIN_ROLE };
    await signInAtTenant(SAN_ROQUE_HOST, SAN_ROQUE_ORG, {
      userId: "user_2super",
      role: "org:municipal_admin",
    });
    const tenantNav = await resolveNavigation();

    expect(tenantNav?.kind).toBe("TENANT");
    expect(
      tenantNav?.sections.flatMap((s) => s.items.map((i) => i.href)).some((href) =>
        href.startsWith("/platform"),
      ),
    ).toBe(false);
  });
});
