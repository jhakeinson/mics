import { NextRequest } from "next/server";
import { and, eq, isNull, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { auditLogs, featureFlags, municipalities, systemSettings } from "@/db/schema";
import { delegableFeatureFlagKeys } from "@/lib/feature-flags/registry";
import type { FeatureFlagEnvironment } from "@/lib/feature-flags/environment";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

/**
 * Ticket #52 end to end (PRD §36, §37, §21.3): a municipal administrator
 * adopts an optional capability for their own municipality, and the flags the
 * platform keeps to itself are neither visible nor writable to them.
 *
 * It runs against the local Postgres through the real route handlers, so §62's
 * pipeline, the permission and scope pairing (CODING_STANDARDS 1.3), the
 * transaction the audit row shares with its mutation (§84) and the error
 * contract (§85) are the production ones. Clerk is the one thing faked, at the
 * SDK boundary (§16.1), the same shape
 * `tests/integration/feature-flag-administration.test.ts` uses for #51's
 * platform half.
 *
 * The audit module is faked too, and only in the one case that needs it: an
 * audit row that fails to write has to take the flag change down with it, and
 * there is no input to a healthy database that produces that.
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

/** Set for the one case about §84's other direction: the audit row failing. */
const audit = vi.hoisted(() => ({ failWith: null as Error | null }));

vi.mock("next/headers", () => ({
  headers: async () => request.headers,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();

  return {
    ...actual,
    /** The request scope React's own `cache` memoizes inside. */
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
        getUser: async (userId: string) => ({ id: userId, publicMetadata: clerk.publicMetadata }),
        getOrganizationMembershipList: async () => ({
          data: clerk.memberships,
          totalCount: clerk.memberships.length,
        }),
      },
    }),
  };
});

vi.mock("@/modules/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/audit")>();

  return {
    ...actual,
    writeAuditLog: async (
      ...args: Parameters<typeof actual.writeAuditLog>
    ): ReturnType<typeof actual.writeAuditLog> => {
      if (audit.failWith !== null) {
        throw audit.failWith;
      }

      return actual.writeAuditLog(...args);
    },
  };
});

const { db, closeClient, transactionalDb } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { trustedRequestHeaders } = await import("@/proxy");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { FEATURE_FLAGS } = await import("@/lib/feature-flags/registry");
const {
  FEATURE_FLAG_CREATED,
  FEATURE_FLAG_DISABLED,
  FEATURE_FLAG_ENTITY_TYPE,
  FEATURE_FLAG_UPDATED,
} = await import("@/modules/feature-flags");
const { featureFlagRowCache } = await import("@/modules/feature-flags/source");
const { GET: SETTINGS } = await import("@/app/api/feature-flags/settings/route");
const { PUT: ADOPT } = await import("@/app/api/feature-flags/settings/[key]/route");
const { GET: TENANT_FLAGS } = await import("@/app/api/feature-flags/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "5c1a1f26-6a0f-4d69-9f6a-3f4c1f2d5e07";

const PLATFORM_HOST = "localhost:3000";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";

/** §88's two delegable keys, and one of the three that stay platform controlled. */
const DELEGABLE = "advanced_reports";
const OTHER_DELEGABLE = "bulk_import";
const PLATFORM_CONTROLLED = "household_registry";

/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT: FeatureFlagEnvironment = "test";

const MUNICIPAL_ADMIN = "org:municipal_admin";
const MUNICIPAL_EMPLOYEE = "org:municipal_employee";
const BARANGAY_ADMIN = "org:barangay_admin";

const READ = "org:feature_flag:read";
const UPDATE = "org:feature_flag:update";

let sanRoqueId = "";
let exampleCityId = "";

type ErrorBody = { error: { code: string; message: string; correlationId: string } };

type FlagPayload = {
  key: string;
  enabled: boolean;
  overridden: boolean;
  updatedAt: string | null;
};

type SettingsBody = { data?: { flags: FlagPayload[] } };

type WriteBody = {
  data?: { key: string; enabled: boolean; action: string; updatedAt: string };
};

function beginRequest(host: string, path: string, inbound: Record<string, string> = {}): void {
  const headers = trustedRequestHeaders(
    new NextRequest(`http://${host}${path}`, {
      headers: new Headers({
        host,
        "user-agent": "vitest",
        "x-forwarded-for": "203.0.113.9",
        // Whatever a caller sent under the names the proxy sets for itself
        // (§80, CODING_STANDARDS 2.2). Empty for every request but the one
        // case that spoofs a tenant.
        ...inbound,
      }),
    }),
  );

  headers.set(CORRELATION_HEADER, CORRELATION_ID);

  request.scope = {};
  request.headers = headers;
}

/**
 * A signed-in member of one municipality, on that municipality's own hostname
 * — which is the only way a delegated request exists (§14,
 * CODING_STANDARDS 1.1).
 */
async function signIn(options: {
  host: string;
  organizationId: string;
  path?: string;
  role?: string;
  permissions?: string[];
  inbound?: Record<string, string>;
}): Promise<void> {
  beginRequest(options.host, options.path ?? "/api/feature-flags/settings", options.inbound);
  clerk.session = {
    userId: "user_2admin",
    orgId: options.organizationId,
    orgRole: options.role ?? MUNICIPAL_ADMIN,
    orgPermissions: options.permissions ?? [READ, UPDATE],
  };
  clerk.publicMetadata = {};

  // The mirror row behind the membership Clerk asserts: session resolution
  // names its actor from `users`, and a tenant request with no row is refused
  // before this surface (§16.2, #59).
  await mirrorMembership(db, {
    clerkOrgId: options.organizationId,
    clerkUserId: "user_2admin",
    role: options.role ?? MUNICIPAL_ADMIN,
  });
}

/** San Roque's own administrator, holding both of §21.3's flag grants. */
async function asSanRoqueAdmin(permissions: string[] = [READ, UPDATE]): Promise<void> {
  await signIn({ host: SAN_ROQUE_HOST, organizationId: SAN_ROQUE_ORG, permissions });
}

/**
 * A read as one arrives: with ADR-0004's scope key, appended from the same
 * resolved context `serverApiFetch` reads it from.
 */
async function readUrl(path: string): Promise<URL> {
  const url = new URL(`http://${request.headers.get("host")}${path}`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return url;
}

const readSettings = async () =>
  SETTINGS(new Request(await readUrl("/api/feature-flags/settings")));

const settingsFlags = async (): Promise<Record<string, FlagPayload>> => {
  const response = await readSettings();
  const { data } = (await response.json()) as SettingsBody;

  return Object.fromEntries((data?.flags ?? []).map((flag) => [flag.key, flag]));
};

const adopt = (key: string, body: unknown, host = SAN_ROQUE_HOST) =>
  ADOPT(
    new Request(`http://${host}/api/feature-flags/settings/${key}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    {
      params: Promise.resolve({ key }),
    } as RouteContext<"/api/feature-flags/settings/[key]">,
  );

/** The tenant-facing evaluation (§31, §32), which is what the capability itself consults. */
async function evaluatedFlags(
  host: string,
  organizationId: string,
): Promise<Record<string, boolean>> {
  await signIn({ host, organizationId, path: "/api/feature-flags", permissions: [] });

  const response = await TENANT_FLAGS(new Request(await readUrl("/api/feature-flags")));
  const body = (await response.json()) as { data?: { flags: { key: string; enabled: boolean }[] } };

  return Object.fromEntries((body.data?.flags ?? []).map((flag) => [flag.key, flag.enabled]));
}

const flagRow = async (municipalityId: string | null, key = DELEGABLE) => {
  const [row] = await db
    .select()
    .from(featureFlags)
    .where(
      and(
        eq(featureFlags.key, key),
        eq(featureFlags.environment, ENVIRONMENT),
        municipalityId === null
          ? isNull(featureFlags.municipalityId)
          : eq(featureFlags.municipalityId, municipalityId),
      ),
    );

  return row;
};

const flagAudit = () =>
  db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.entityType, FEATURE_FLAG_ENTITY_TYPE))
    .orderBy(auditLogs.createdAt, auditLogs.id);

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
});

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings}, ${featureFlags} cascade`,
  );
  // The seed writes §29's platform-wide default for every declared key, in
  // every environment, and every one of them is off (CODING_STANDARDS 5.2).
  await seed(db);

  audit.failWith = null;
  clerk.session = { userId: null, orgId: undefined, orgRole: undefined, orgPermissions: undefined };
  clerk.publicMetadata = {};
  clerk.memberships = [];
  featureFlagRowCache.clear();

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

  // The seed leaves `clerk_org_id` null; §20's reconciliation needs one.
  await Promise.all(
    [
      [sanRoqueId, SAN_ROQUE_ORG],
      [exampleCityId, EXAMPLE_CITY_ORG],
    ].map(([id, clerkOrgId]) =>
      db.update(municipalities).set({ clerkOrgId }).where(eq(municipalities.id, id!)),
    ),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

describe("reading what a municipality may adopt (§36)", () => {
  it("lists the delegable flags and nothing else", async () => {
    await asSanRoqueAdmin();

    const flags = await settingsFlags();

    // Derived from the registry rather than restated: §36's line belongs to
    // the flag definition, so a key made delegable there is covered here by
    // being declared (#92).
    expect(Object.keys(flags).sort()).toEqual([...delegableFeatureFlagKeys()].sort());
  });

  it("resolves each value for this municipality, and says which it chose", async () => {
    // One tenant's own row, written the way §29's override is; the platform
    // default the seed wrote stays off.
    await db
      .insert(featureFlags)
      .values({ key: DELEGABLE, municipalityId: sanRoqueId, environment: ENVIRONMENT, enabled: true });

    await asSanRoqueAdmin();

    const flags = await settingsFlags();

    expect(flags[DELEGABLE]).toMatchObject({ enabled: true, overridden: true });
    // Inherited rather than chosen: the tenant has no row for this one, and
    // the platform-wide default is what answers (§29).
    expect(flags[OTHER_DELEGABLE]).toMatchObject({ enabled: false, overridden: false });
  });

  it("answers one municipality about itself and never about another", async () => {
    await db
      .insert(featureFlags)
      .values({ key: DELEGABLE, municipalityId: sanRoqueId, environment: ENVIRONMENT, enabled: true });

    await asSanRoqueAdmin();
    expect((await settingsFlags())[DELEGABLE]).toMatchObject({ enabled: true, overridden: true });

    // The same actor, the same grants, the other hostname — which is the only
    // difference between the two requests (§14, CODING_STANDARDS 1.1).
    await signIn({ host: EXAMPLE_CITY_HOST, organizationId: EXAMPLE_CITY_ORG });
    expect((await settingsFlags())[DELEGABLE]).toMatchObject({
      enabled: false,
      overridden: false,
    });
  });

  it("hides the platform-controlled flags from every role that can read at all", async () => {
    // A platform rollout is not a tenant's to see, whoever is asking: §36
    // keeps system-level flags platform controlled, and a key absent from the
    // list is a key nobody can infer anything from (CODING_STANDARDS 7.2).
    // The municipality-wide roles are the ones that can read this surface at
    // all; a barangay-scoped actor is refused before a list is built, which
    // the denial case below asserts. Between the two, no role sees the key.
    for (const role of [MUNICIPAL_ADMIN, MUNICIPAL_EMPLOYEE]) {
      await signIn({ host: SAN_ROQUE_HOST, organizationId: SAN_ROQUE_ORG, role });

      const keys = Object.keys(await settingsFlags());

      expect(keys, role).not.toContain(PLATFORM_CONTROLLED);
      expect(keys, role).not.toContain("new_dashboard");
      expect(keys, role).not.toContain("resident_registry");
    }
  });

  it("still evaluates every flag on the tenant-facing surface (§31)", async () => {
    // The delegated list is narrower than the platform's registry; the
    // evaluation is not. A capability being invisible to its administrator
    // does not make it invisible to the application (§32).
    const evaluated = await evaluatedFlags(SAN_ROQUE_HOST, SAN_ROQUE_ORG);

    expect(Object.keys(evaluated)).toContain(PLATFORM_CONTROLLED);
  });
});

describe("adopting a capability (§36, §37)", () => {
  it("writes the municipality's own row and audits it", async () => {
    await asSanRoqueAdmin();

    const response = await adopt(DELEGABLE, { enabled: true });
    const { data } = (await response.json()) as WriteBody;

    expect(response.status).toBe(200);
    expect(data).toMatchObject({ key: DELEGABLE, enabled: true, action: FEATURE_FLAG_CREATED });

    expect(await flagRow(sanRoqueId)).toMatchObject({
      municipalityId: sanRoqueId,
      environment: ENVIRONMENT,
      enabled: true,
    });

    const [entry, ...rest] = await flagAudit();

    expect(rest).toEqual([]);
    expect(entry).toMatchObject({
      // §46's trail names the municipality the change was about and the role
      // the actor held at the time — which for a delegated change is their
      // organization role, not §21.1's platform one.
      municipalityId: sanRoqueId,
      actorRole: MUNICIPAL_ADMIN,
      action: FEATURE_FLAG_CREATED,
      entityType: FEATURE_FLAG_ENTITY_TYPE,
      correlationId: CORRELATION_ID,
      // Only the dimension the administrator wrote: a delegated caller says
      // nothing about §28's config or §27's targeting, and an unsupplied field
      // is not a cleared one (§46).
      newValues: { enabled: true },
      changedFields: ["enabled"],
    });
  });

  it("records the transition when the row already exists (§37)", async () => {
    await asSanRoqueAdmin();

    await adopt(DELEGABLE, { enabled: true });
    await adopt(DELEGABLE, { enabled: true });
    await adopt(DELEGABLE, { enabled: false });

    expect((await flagAudit()).map((entry) => entry.action)).toEqual([
      FEATURE_FLAG_CREATED,
      // The same value written twice is not a transition, and the trail says
      // so rather than claiming an enablement that already held.
      FEATURE_FLAG_UPDATED,
      FEATURE_FLAG_DISABLED,
    ]);
    expect(await flagRow(sanRoqueId)).toMatchObject({ enabled: false });
  });

  it("moves the capability the tenant's own staff evaluate (§34)", async () => {
    await asSanRoqueAdmin();

    await adopt(DELEGABLE, { enabled: true });

    // The write dropped the process's flag cache, so the very next evaluation
    // on this instance is the adopted one (ADR-0011) — and it is the tenant's
    // members who see it, not just the administrator who wrote it.
    expect(await evaluatedFlags(SAN_ROQUE_HOST, SAN_ROQUE_ORG)).toMatchObject({
      [DELEGABLE]: true,
    });
    expect(await evaluatedFlags(EXAMPLE_CITY_HOST, EXAMPLE_CITY_ORG)).toMatchObject({
      [DELEGABLE]: false,
    });
  });

  it("leaves the platform-wide default alone", async () => {
    await asSanRoqueAdmin();

    await adopt(DELEGABLE, { enabled: true });

    // §29's global row is the platform's, and adopting a capability for one
    // municipality must not be a way to switch it on for every other.
    expect(await flagRow(null)).toMatchObject({ enabled: false, municipalityId: null });
    expect(await flagRow(exampleCityId)).toBeUndefined();
  });

  it("takes the flag change down with a failed audit row (§84)", async () => {
    await asSanRoqueAdmin();
    audit.failWith = new Error("audit unavailable");

    await expect(adopt(DELEGABLE, { enabled: true })).resolves.toMatchObject({ status: 500 });

    expect(await flagRow(sanRoqueId)).toBeUndefined();
    expect(await flagAudit()).toEqual([]);
  });
});

describe("what a delegated caller may not do (CODING_STANDARDS 8.2)", () => {
  it("refuses a platform-controlled flag, and says nothing about it", async () => {
    await asSanRoqueAdmin();

    const refused = await adopt(PLATFORM_CONTROLLED, { enabled: true });
    const declared = (await refused.json()) as ErrorBody;

    expect(refused.status).toBe(404);
    expect(await flagRow(sanRoqueId, PLATFORM_CONTROLLED)).toBeUndefined();
    expect(await flagAudit()).toEqual([]);

    // The identical refusal for a key nobody declared: the response cannot be
    // used to learn which platform-controlled flags exist
    // (CODING_STANDARDS 7.2).
    const undeclared = await adopt("hosuehold_registry", { enabled: true });

    expect(undeclared.status).toBe(refused.status);
    expect((await undeclared.json()) as ErrorBody).toEqual(declared);
  });

  it("refuses a caller without org:feature_flag:update", async () => {
    // The read grant on its own reaches no write: §21.3 separates them.
    await asSanRoqueAdmin([READ]);

    const response = await adopt(DELEGABLE, { enabled: true });

    expect(response.status).toBe(403);
    expect(await flagRow(sanRoqueId)).toBeUndefined();
    expect(await flagAudit()).toEqual([]);
  });

  it("refuses a caller without org:feature_flag:read", async () => {
    await asSanRoqueAdmin([UPDATE]);

    expect((await readSettings()).status).toBe(403);
  });

  it("refuses a caller holding no flag grant at all, whatever key they name", async () => {
    await asSanRoqueAdmin([]);

    // Authorization comes before the key is looked at, so a caller who may not
    // write is refused identically for a delegable flag and for a
    // platform-controlled one.
    expect((await adopt(DELEGABLE, { enabled: true })).status).toBe(403);
    expect((await adopt(PLATFORM_CONTROLLED, { enabled: true })).status).toBe(403);
    expect(await flagAudit()).toEqual([]);
  });

  it("refuses a barangay-scoped actor (CODING_STANDARDS 1.3, 1.4)", async () => {
    // A flag row for a municipality carries no `barangay_id`, so a
    // barangay-scoped actor reaches none of them — and until Phase 5 assigns a
    // barangay the scope is absent, which denies rather than widens.
    await signIn({ host: SAN_ROQUE_HOST, organizationId: SAN_ROQUE_ORG, role: BARANGAY_ADMIN });

    expect((await readSettings()).status).toBe(403);
    expect((await adopt(DELEGABLE, { enabled: true })).status).toBe(403);
    expect(await flagAudit()).toEqual([]);
  });

  it("writes its own row when the request names another municipality", async () => {
    await asSanRoqueAdmin();

    // A `municipalityId` in the body is untrusted input and not a tenant
    // (CODING_STANDARDS 1.1). Nothing reads it, so the caller is not refused
    // by name: they are served their own row, and Example City's is untouched.
    const response = await adopt(DELEGABLE, { enabled: true, municipalityId: exampleCityId });

    expect(response.status).toBe(200);
    expect(await flagRow(sanRoqueId)).toMatchObject({ enabled: true });
    expect(await flagRow(exampleCityId)).toBeUndefined();
    expect(await flagRow(null)).toMatchObject({ enabled: false });

    const [entry] = await flagAudit();

    expect(entry).toMatchObject({ municipalityId: sanRoqueId });
  });

  it("refuses a member of one municipality on another's hostname", async () => {
    // The nearest thing to "writing another municipality's row" that a request
    // can express: the actor's Clerk membership is San Roque's, the hostname is
    // Example City's, and §20's reconciliation resolves against the hostname
    // rather than the token (CODING_STANDARDS 1.7). They hold no membership
    // there, so they are refused — and nothing is written for either tenant.
    await signIn({ host: EXAMPLE_CITY_HOST, organizationId: SAN_ROQUE_ORG });
    clerk.memberships = [];

    const read = await readSettings();
    const write = await adopt(DELEGABLE, { enabled: true }, EXAMPLE_CITY_HOST);

    expect(read.status).toBeGreaterThanOrEqual(400);
    expect(write.status).toBeGreaterThanOrEqual(400);
    expect(await flagRow(exampleCityId)).toBeUndefined();
    expect(await flagRow(sanRoqueId)).toBeUndefined();
    expect(await flagAudit()).toEqual([]);
  });

  it("ignores a tenant header and a query parameter naming another municipality", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      // The header the proxy sets for itself, arriving from outside: deleted
      // before it is read, so it never becomes a tenant (§14, §80,
      // CODING_STANDARDS 1.1, 2.2).
      inbound: { "x-mics-municipality-id": exampleCityId },
    });

    const response = await ADOPT(
      new Request(
        `http://${SAN_ROQUE_HOST}/api/feature-flags/settings/${DELEGABLE}?municipalityId=${exampleCityId}`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ enabled: true }),
        },
      ),
      {
        params: Promise.resolve({ key: DELEGABLE }),
      } as RouteContext<"/api/feature-flags/settings/[key]">,
    );

    expect(response.status).toBe(200);
    expect(await flagRow(sanRoqueId)).toMatchObject({ enabled: true });
    expect(await flagRow(exampleCityId)).toBeUndefined();
    expect((await settingsFlags())[DELEGABLE]).toMatchObject({ enabled: true });
  });

  it("refuses the platform's own hostname, which has no tenant to configure", async () => {
    // §21.4's surface is `/api/platform/feature-flags`; this one is a tenant's,
    // and a hostname with no tenant is refused as a missing record would be
    // (§15, CODING_STANDARDS 7.2).
    await signIn({ host: PLATFORM_HOST, organizationId: SAN_ROQUE_ORG });

    expect((await readSettings()).status).toBe(404);
    expect((await adopt(DELEGABLE, { enabled: true }, PLATFORM_HOST)).status).toBe(404);
  });

  it("refuses a body that changes nothing", async () => {
    await asSanRoqueAdmin();

    // `VALIDATION_FAILED`, the contract's own code (§85): the route exists and
    // the body said nothing to record (§46).
    expect((await adopt(DELEGABLE, {})).status).toBe(422);
    expect(await flagAudit()).toEqual([]);
  });
});

describe("making a flag delegable (§36)", () => {
  /**
   * The claim the ticket makes: delegability is a property of the flag, so a
   * registry edit is the whole change. Made here as the smallest possible
   * version of that edit — the definition's own field — because a test that
   * added a sixth key would prove something about the key set instead.
   *
   * `new_dashboard` is §29's platform-driven rollout, which is exactly what
   * the two cases below need: invisible and unwritable before the edit,
   * visible and writable after it, with no route, no payload and no contract
   * touched in between.
   */
  const definition = () => FEATURE_FLAGS.new_dashboard as { delegable: boolean };
  const declared = definition().delegable;

  afterEach(() => {
    // What the registry said when this file loaded, not a literal: were
    // `new_dashboard` ever made delegable for real, a hardcoded `false` here
    // would quietly rewrite the registry for the rest of the run.
    definition().delegable = declared;
  });

  it("is refused and hidden while the registry says it is not", async () => {
    await asSanRoqueAdmin();

    expect(Object.keys(await settingsFlags())).not.toContain("new_dashboard");
    expect((await adopt("new_dashboard", { enabled: true })).status).toBe(404);
  });

  it("appears and becomes writable with no route change", async () => {
    definition().delegable = true;

    await asSanRoqueAdmin();

    const response = await adopt("new_dashboard", { enabled: true });
    const { data } = (await response.json()) as WriteBody;

    expect(response.status).toBe(200);
    expect(data).toMatchObject({ key: "new_dashboard", enabled: true, action: FEATURE_FLAG_CREATED });

    const flags = await settingsFlags();

    expect(flags["new_dashboard"]).toMatchObject({ enabled: true, overridden: true });
    expect(await flagRow(sanRoqueId, "new_dashboard")).toMatchObject({
      municipalityId: sanRoqueId,
      enabled: true,
    });
    expect((await flagAudit()).map((entry) => entry.action)).toEqual([FEATURE_FLAG_CREATED]);
  });
});
