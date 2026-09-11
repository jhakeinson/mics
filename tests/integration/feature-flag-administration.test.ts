import { NextRequest } from "next/server";
import { and, eq, isNull, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { auditLogs, featureFlags, municipalities, systemSettings } from "@/db/schema";
import { FEATURE_FLAG_KEYS } from "@/lib/feature-flags/registry";
import type { FeatureFlagEnvironment } from "@/lib/feature-flags/environment";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";
import { ROLE_TARGETING_KEY } from "@/lib/feature-flags/targeting";

/**
 * Ticket #51 end to end (PRD §36, §37, §21.4): a super administrator governs a
 * rollout over the API, and every change they make is on the record.
 *
 * It runs against the local Postgres through the real route handlers, so §62's
 * pipeline, `platformRoute`'s §21.4 check, the transaction the audit row shares
 * with its mutation (§84) and the error contract (§85) are the production
 * ones. Clerk is the one thing faked, at the SDK boundary (§16.1), the same
 * shape `tests/integration/platform-scope.test.ts` uses.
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
const { PLATFORM_ROLE_METADATA_KEY, SUPER_ADMIN_ROLE } = await import("@/modules/auth");
const {
  FEATURE_FLAG_CREATED,
  FEATURE_FLAG_DISABLED,
  FEATURE_FLAG_ENABLED,
  FEATURE_FLAG_ENTITY_TYPE,
  FEATURE_FLAG_UPDATED,
} = await import("@/modules/feature-flags");
const { featureFlagRowCache } = await import("@/modules/feature-flags/source");
const { GET: LIST } = await import("@/app/api/platform/feature-flags/route");
const { GET: ROLLOUT, PUT: WRITE_DEFAULT } = await import(
  "@/app/api/platform/feature-flags/[key]/route"
);
const { PUT: WRITE_OVERRIDE } = await import(
  "@/app/api/platform/feature-flags/[key]/municipalities/[municipalityId]/route"
);
const { GET: TENANT_FLAGS } = await import("@/app/api/feature-flags/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "6f2504e0-4f89-41d3-9a0c-0305e82c3351";

const PLATFORM_HOST = "localhost:3000";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";

const KEY = "household_registry";
/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT: FeatureFlagEnvironment = "test";

const MUNICIPAL_ADMIN = "org:municipal_admin";
const BARANGAY_EMPLOYEE = "org:barangay_employee";

/** The §21.3 permissions nearest to §21.4's, held by an organization member. */
const NEAREST_ORGANIZATION_PERMISSIONS = ["org:feature_flag:read", "org:feature_flag:update"];

let sanRoqueId = "";
let exampleCityId = "";

type ErrorBody = { error: { code: string; message: string; correlationId: string } };

type StatePayload = {
  enabled: boolean;
  config: unknown;
  roles: string[] | null;
  layer: string;
  updatedAt: string | null;
};

type RolloutBody = {
  data?: {
    key: string;
    delegable: boolean;
    environments: {
      environment: string;
      default: StatePayload;
      municipalities: { id: string; name: string; overridden: boolean; state: StatePayload }[];
      enabledMunicipalityIds: string[];
    }[];
  };
};

type WriteBody = {
  data?: {
    key: string;
    municipalityId: string | null;
    environment: string;
    enabled: boolean;
    config: unknown;
    action: string;
    updatedAt: string;
  };
};

type SummaryBody = {
  data?: {
    flags: {
      key: string;
      delegable: boolean;
      municipalities: number;
      environments: {
        environment: string;
        default: StatePayload;
        overrides: number;
        enabled: number;
      }[];
    }[];
  };
};

function beginRequest(host: string, path = "/api/platform/feature-flags"): void {
  const headers = trustedRequestHeaders(
    new NextRequest(`http://${host}${path}`, {
      headers: new Headers({ host, "user-agent": "vitest", "x-forwarded-for": "203.0.113.7" }),
    }),
  );

  headers.set(CORRELATION_HEADER, CORRELATION_ID);

  request.scope = {};
  request.headers = headers;
}

async function signIn(session: {
  userId: string;
  orgId?: string;
  orgRole?: string;
  orgPermissions?: string[];
}): Promise<void> {
  clerk.session = {
    userId: session.userId,
    orgId: session.orgId,
    orgRole: session.orgRole,
    orgPermissions: session.orgPermissions,
  };

  // The mirror row behind the membership Clerk asserts: session resolution
  // names its actor from `users`, and a tenant request with no row is refused
  // before this surface (§16.2, #59).
  if (session.orgId) {
    await mirrorMembership(db, {
      clerkOrgId: session.orgId,
      clerkUserId: session.userId,
      role: session.orgRole ?? "org:municipal_employee",
    });
  }
}

/** The one actor §21.4 admits, on the platform's own hostname (§20.2). */
async function asSuperAdmin(): Promise<void> {
  beginRequest(PLATFORM_HOST);
  await signIn({ userId: "user_2super" });
  clerk.publicMetadata = { [PLATFORM_ROLE_METADATA_KEY]: SUPER_ADMIN_ROLE };
}

/**
 * A read as one arrives: with ADR-0004's scope key, appended from the same
 * resolved context `serverApiFetch` reads it from. A request that resolved to
 * no actor has no key to carry, and the refusal comes before the key is looked
 * at.
 */
async function readUrl(path: string): Promise<URL> {
  const url = new URL(`http://${request.headers.get("host")}${path}`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return url;
}

const listFlags = async () => LIST(new Request(await readUrl("/api/platform/feature-flags")));

const rolloutOf = async (key: string) =>
  ROLLOUT(new Request(await readUrl(`/api/platform/feature-flags/${key}`)), {
    params: Promise.resolve({ key }),
  } as RouteContext<"/api/platform/feature-flags/[key]">);

const writeDefault = (key: string, body: unknown) =>
  WRITE_DEFAULT(
    new Request(`http://${PLATFORM_HOST}/api/platform/feature-flags/${key}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ key }) } as RouteContext<"/api/platform/feature-flags/[key]">,
  );

const writeOverride = (key: string, municipalityId: string, body: unknown) =>
  WRITE_OVERRIDE(
    new Request(
      `http://${PLATFORM_HOST}/api/platform/feature-flags/${key}/municipalities/${municipalityId}`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    ),
    {
      params: Promise.resolve({ key, municipalityId }),
    } as RouteContext<"/api/platform/feature-flags/[key]/municipalities/[municipalityId]">,
  );

/** The tenant-facing read, on a municipality's own hostname (§31, §32). */
async function readAsMember(host: string, organizationId: string, role = MUNICIPAL_ADMIN) {
  beginRequest(host, "/api/feature-flags");
  await signIn({ userId: "user_2admin", orgId: organizationId, orgRole: role, orgPermissions: [] });
  clerk.publicMetadata = {};

  const response = await TENANT_FLAGS(new Request(await readUrl("/api/feature-flags")));
  const body = (await response.json()) as { data?: { flags: { key: string; enabled: boolean }[] } };

  return Object.fromEntries((body.data?.flags ?? []).map((flag) => [flag.key, flag.enabled]));
}

const flagRow = async (
  municipalityId: string | null,
  environment: FeatureFlagEnvironment = ENVIRONMENT,
  key = KEY,
) => {
  const [row] = await db
    .select()
    .from(featureFlags)
    .where(
      and(
        eq(featureFlags.key, key),
        eq(featureFlags.environment, environment),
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

describe("governing a rollout (§36)", () => {
  it("gives a capability a global default, so it starts off for everyone", async () => {
    await asSuperAdmin();

    const response = await writeDefault(KEY, { environment: ENVIRONMENT, enabled: false });
    const { data } = (await response.json()) as WriteBody;

    expect(response.status).toBe(200);
    expect(data).toMatchObject({ municipalityId: null, enabled: false });
    expect(await flagRow(null)).toMatchObject({ enabled: false });
    expect(await readAsMember(SAN_ROQUE_HOST, SAN_ROQUE_ORG)).toMatchObject({ [KEY]: false });
  });

  it("turns it on for one pilot municipality and nobody else (§26)", async () => {
    await asSuperAdmin();

    await writeOverride(KEY, sanRoqueId, { environment: ENVIRONMENT, enabled: true });

    expect(await flagRow(sanRoqueId)).toMatchObject({ enabled: true, municipalityId: sanRoqueId });
    // The hostname is the only difference between these two requests (§14).
    expect(await readAsMember(SAN_ROQUE_HOST, SAN_ROQUE_ORG)).toMatchObject({ [KEY]: true });
    expect(await readAsMember(EXAMPLE_CITY_HOST, EXAMPLE_CITY_ORG)).toMatchObject({ [KEY]: false });
  });

  it("sets a different value per environment, so development runs ahead of production", async () => {
    await asSuperAdmin();

    await writeDefault(KEY, { environment: "development", enabled: true });
    await writeDefault(KEY, { environment: "production", enabled: false });

    expect(await flagRow(null, "development")).toMatchObject({ enabled: true });
    expect(await flagRow(null, "production")).toMatchObject({ enabled: false });
    // This deployment declares itself `test` (§30) and reads its own row,
    // never the one a request might have preferred.
    expect(await readAsMember(SAN_ROQUE_HOST, SAN_ROQUE_ORG)).toMatchObject({ [KEY]: false });
  });

  it("targets a flag by role, releasing administrative functionality first (§27)", async () => {
    await asSuperAdmin();

    await writeOverride(KEY, sanRoqueId, {
      environment: ENVIRONMENT,
      enabled: true,
      roles: [MUNICIPAL_ADMIN],
    });

    expect((await flagRow(sanRoqueId))?.config).toEqual({
      [ROLE_TARGETING_KEY]: [MUNICIPAL_ADMIN],
    });
    expect(await readAsMember(SAN_ROQUE_HOST, SAN_ROQUE_ORG, MUNICIPAL_ADMIN)).toMatchObject({
      [KEY]: true,
    });
    // Targeting only ever narrows (ADR-0009): the municipality is on, and this
    // role is not in the release yet.
    expect(await readAsMember(SAN_ROQUE_HOST, SAN_ROQUE_ORG, BARANGAY_EMPLOYEE)).toMatchObject({
      [KEY]: false,
    });
  });

  it("attaches JSON configuration without a deployment (§28)", async () => {
    await asSuperAdmin();

    await writeDefault("bulk_import", {
      environment: ENVIRONMENT,
      enabled: true,
      config: { maxImportRows: 5000 },
    });

    expect(await flagRow(null, ENVIRONMENT, "bulk_import")).toMatchObject({
      enabled: true,
      config: { maxImportRows: 5000 },
    });
  });

  it("keeps a feature's parameters and its role targeting apart (ADR-0009)", async () => {
    await asSuperAdmin();

    await writeOverride("bulk_import", sanRoqueId, {
      environment: ENVIRONMENT,
      enabled: true,
      config: { maxImportRows: 5000 },
      roles: [MUNICIPAL_ADMIN],
    });
    // Rewriting the parameters must not silently undo the rollout decision.
    await writeOverride("bulk_import", sanRoqueId, {
      environment: ENVIRONMENT,
      config: { maxImportRows: 10000 },
    });

    expect((await flagRow(sanRoqueId, ENVIRONMENT, "bulk_import"))?.config).toEqual({
      maxImportRows: 10000,
      [ROLE_TARGETING_KEY]: [MUNICIPAL_ADMIN],
    });
  });

  it("removes the targeting on request, leaving the layer below to stand", async () => {
    await asSuperAdmin();

    await writeDefault(KEY, { environment: ENVIRONMENT, enabled: true, roles: [MUNICIPAL_ADMIN] });
    await writeDefault(KEY, { environment: ENVIRONMENT, roles: null });

    // The whole config goes rather than being left as an empty object, which
    // would claim a configuration decision nobody made (§28).
    expect(await flagRow(null)).toMatchObject({ enabled: true, config: null });
    expect(await readAsMember(SAN_ROQUE_HOST, SAN_ROQUE_ORG, BARANGAY_EMPLOYEE)).toMatchObject({
      [KEY]: true,
    });
  });
});

describe("rollout status (§36)", () => {
  it("answers which municipalities have the flag on, in one response", async () => {
    await asSuperAdmin();

    await writeOverride(KEY, sanRoqueId, { environment: ENVIRONMENT, enabled: true });

    const { data } = (await (await rolloutOf(KEY)).json()) as RolloutBody;
    const environment = data?.environments.find((entry) => entry.environment === ENVIRONMENT);

    expect(data).toMatchObject({ key: KEY, delegable: false });
    expect(environment?.enabledMunicipalityIds).toEqual([sanRoqueId]);
    // Every municipality is named, including the ones no row mentions: those
    // are the tenants the rollout has not reached yet, and §29 says what they
    // get.
    expect(environment?.municipalities).toHaveLength(DEMO_MUNICIPALITIES.length);
    expect(environment?.municipalities.find((entry) => entry.id === exampleCityId)).toMatchObject({
      overridden: false,
      state: { enabled: false, layer: "GLOBAL" },
    });
  });

  it("shows every environment at once, which is what per-environment rollout is for", async () => {
    await asSuperAdmin();

    await writeDefault(KEY, { environment: "development", enabled: true });

    const { data } = (await (await rolloutOf(KEY)).json()) as RolloutBody;

    expect(
      Object.fromEntries(
        (data?.environments ?? []).map((entry) => [
          entry.environment,
          entry.enabledMunicipalityIds.length,
        ]),
      ),
    ).toEqual({
      // Every seeded municipality inherits the global default that was just
      // switched on for development, and none of them inherits anything in the
      // three environments it was not written for.
      development: DEMO_MUNICIPALITIES.length,
      test: 0,
      preview: 0,
      production: 0,
    });
  });

  it("lists every declared key with its counts (§88)", async () => {
    await asSuperAdmin();

    await writeOverride(KEY, sanRoqueId, { environment: ENVIRONMENT, enabled: true });

    const { data } = (await (await listFlags()).json()) as SummaryBody;
    const household = data?.flags.find((flag) => flag.key === KEY);
    const environment = household?.environments.find((entry) => entry.environment === ENVIRONMENT);

    // Every declared key, derived from §88's registry rather than counted
    // by hand, so a key added there is covered by being declared (#92).
    expect(data?.flags).toHaveLength(FEATURE_FLAG_KEYS.length);
    expect(household).toMatchObject({
      municipalities: DEMO_MUNICIPALITIES.length,
      delegable: false,
    });
    expect(environment).toMatchObject({ overrides: 1, enabled: 1 });
  });

  it("refuses a key §88 does not declare", async () => {
    await asSuperAdmin();

    const response = await rolloutOf("teleportation");

    // The route exists; the caller named a capability no code declares, which
    // is a bad request rather than a missing page (§85).
    expect(response.status).toBe(422);
    expect(((await response.json()) as ErrorBody).error.code).toBe("VALIDATION_FAILED");
  });
});

describe("turning a flag off (§36: without a release)", () => {
  it("takes effect on the next evaluation in the writing instance", async () => {
    await asSuperAdmin();

    await writeOverride(KEY, sanRoqueId, { environment: ENVIRONMENT, enabled: true });
    expect(await readAsMember(SAN_ROQUE_HOST, SAN_ROQUE_ORG)).toMatchObject({ [KEY]: true });

    const invalidate = vi.spyOn(featureFlagRowCache, "invalidate");

    await asSuperAdmin();
    await writeOverride(KEY, sanRoqueId, { environment: ENVIRONMENT, enabled: false });

    // The write drops this instance's §34 cache, so the administrator's own
    // next read is the new answer rather than one TTL old. Every other
    // instance is stale for at most its TTL, which ADR-0010 accepts. That the
    // drop actually reloads is `tests/unit/feature-flag-cache.test.ts`: this
    // suite runs with the TTL at zero, so nothing is held between requests
    // here to begin with.
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(await readAsMember(SAN_ROQUE_HOST, SAN_ROQUE_ORG)).toMatchObject({ [KEY]: false });
  });
});

describe("the audit row every change leaves (§37, §84)", () => {
  it("records a creation with the whole of the new state", async () => {
    await asSuperAdmin();

    // `household_registry` has a seeded global row, so a *municipality* row is
    // the one that does not exist yet.
    await writeOverride(KEY, sanRoqueId, { environment: ENVIRONMENT, enabled: true });

    const [event] = await flagAudit();

    expect(event).toMatchObject({
      entityType: FEATURE_FLAG_ENTITY_TYPE,
      entityId: (await flagRow(sanRoqueId))!.id,
      action: FEATURE_FLAG_CREATED,
      // §37's "Municipality: San Roque": the tenant the change was about.
      municipalityId: sanRoqueId,
      actorRole: SUPER_ADMIN_ROLE,
      correlationId: CORRELATION_ID,
      ipAddress: "203.0.113.7",
      userAgent: "vitest",
    });
    expect(event!.changedFields).toEqual(["enabled"]);
    expect(event!.previousValues).toEqual({ enabled: null });
    expect(event!.newValues).toEqual({ enabled: true });
  });

  it("records an enablement and a disablement by the transition, not the route", async () => {
    await asSuperAdmin();

    await writeDefault(KEY, { environment: ENVIRONMENT, enabled: true });
    await writeDefault(KEY, { environment: ENVIRONMENT, enabled: false });

    const events = await flagAudit();

    expect(events.map((event) => event.action)).toEqual([
      FEATURE_FLAG_ENABLED,
      FEATURE_FLAG_DISABLED,
    ]);
    // §37's before and after, on the row that turned it off again.
    expect(events.at(-1)).toMatchObject({
      previousValues: { enabled: true },
      newValues: { enabled: false },
      changedFields: ["enabled"],
      // A global default belongs to no tenant.
      municipalityId: null,
    });
  });

  it("names role targeting as the field that changed, not the column (ADR-0009)", async () => {
    await asSuperAdmin();

    await writeDefault(KEY, { environment: ENVIRONMENT, enabled: true });
    await writeDefault(KEY, { environment: ENVIRONMENT, roles: [MUNICIPAL_ADMIN] });

    // `roles` and `config` share one column, and the trail is meant to say
    // which of the two an administrator moved (§46).
    expect((await flagAudit()).at(-1)).toMatchObject({
      action: FEATURE_FLAG_UPDATED,
      previousValues: { roles: null },
      newValues: { roles: [MUNICIPAL_ADMIN] },
      changedFields: ["roles"],
    });
  });

  it("records a write that changes nothing, because the invocation is the fact", async () => {
    await asSuperAdmin();

    await writeDefault(KEY, { environment: ENVIRONMENT, enabled: true });
    // The same value again: the contract admits it — the caller named a field
    // — and §46's diff is empty, so the row records who asked and no change.
    const response = await writeDefault(KEY, { environment: ENVIRONMENT, enabled: true });
    const events = await flagAudit();

    expect(response.status).toBe(200);
    expect(events.map((event) => event.action)).toEqual([
      FEATURE_FLAG_ENABLED,
      FEATURE_FLAG_UPDATED,
    ]);
    expect(events.at(-1)).toMatchObject({
      previousValues: null,
      newValues: null,
      changedFields: null,
    });
  });

  it("records a configuration change as an update, with both values", async () => {
    await asSuperAdmin();

    await writeDefault("bulk_import", {
      environment: ENVIRONMENT,
      enabled: true,
      config: { maxImportRows: 5000 },
    });
    await writeDefault("bulk_import", {
      environment: ENVIRONMENT,
      config: { maxImportRows: 10000 },
    });

    expect((await flagAudit()).at(-1)).toMatchObject({
      action: FEATURE_FLAG_UPDATED,
      previousValues: { config: { maxImportRows: 5000 } },
      newValues: { config: { maxImportRows: 10000 } },
      changedFields: ["config"],
    });
  });

  it("leaves no audit row when the write itself fails (CODING_STANDARDS 4.2)", async () => {
    await asSuperAdmin();

    // A NUL character is valid JSON and cannot be stored in `jsonb`, so the
    // write fails inside the transaction — a genuine mid-write failure rather
    // than a validation refusal before one.
    const response = await writeOverride(KEY, sanRoqueId, {
      environment: ENVIRONMENT,
      enabled: true,
      config: { note: String.fromCharCode(0) },
    });

    expect(response.status).toBe(500);
    expect(await flagRow(sanRoqueId)).toBeUndefined();
    expect(await flagAudit()).toEqual([]);
  });

  it("rolls the change back when the audit row fails (§84)", async () => {
    await asSuperAdmin();

    audit.failWith = new Error("audit_logs is unavailable");

    const response = await writeDefault(KEY, { environment: ENVIRONMENT, enabled: true });

    expect(response.status).toBe(500);
    // A flag that is on with nothing saying who switched it on is the
    // data-integrity failure §84 exists to rule out.
    expect(await flagRow(null)).toMatchObject({ enabled: false });
    expect(await flagAudit()).toEqual([]);
  });
});

describe("who may do any of this (§21.4, CODING_STANDARDS 8.2)", () => {
  it("refuses a caller holding no platform grant", async () => {
    beginRequest(PLATFORM_HOST);
    await signIn({ userId: "user_2nobody" });

    const write = await writeDefault(KEY, { environment: ENVIRONMENT, enabled: true });

    expect((await listFlags()).status).toBe(403);
    expect((await rolloutOf(KEY)).status).toBe(403);
    expect(write.status).toBe(403);
    expect(await flagRow(null)).toMatchObject({ enabled: false });
    expect(await flagAudit()).toEqual([]);
  });

  it("refuses the same call inside a tenant hostname, however privileged the membership", async () => {
    beginRequest(SAN_ROQUE_HOST);
    await signIn({
      userId: "user_2super",
      orgId: SAN_ROQUE_ORG,
      orgRole: MUNICIPAL_ADMIN,
      orgPermissions: NEAREST_ORGANIZATION_PERMISSIONS,
    });
    // The platform grant is real, and it is not the point: a request being
    // served inside a municipality is not a platform-scoped operation (§21.4).
    clerk.publicMetadata = { [PLATFORM_ROLE_METADATA_KEY]: SUPER_ADMIN_ROLE };

    expect((await rolloutOf(KEY)).status).toBe(403);
    expect((await writeDefault(KEY, { environment: ENVIRONMENT, enabled: true })).status).toBe(403);
    expect(await flagRow(null)).toMatchObject({ enabled: false });
    expect(await flagAudit()).toEqual([]);
  });

  it("gains nothing from the same-named organization permission", async () => {
    beginRequest(PLATFORM_HOST);
    await signIn({
      userId: "user_2admin",
      orgId: SAN_ROQUE_ORG,
      orgRole: MUNICIPAL_ADMIN,
      orgPermissions: NEAREST_ORGANIZATION_PERMISSIONS,
    });

    expect((await writeDefault(KEY, { environment: ENVIRONMENT, enabled: true })).status).toBe(403);
    expect(await flagAudit()).toEqual([]);
  });

  it("refuses an anonymous caller", async () => {
    beginRequest(PLATFORM_HOST);

    expect((await listFlags()).status).toBe(401);
  });
});

describe("what a write may say (CODING_STANDARDS 2.4)", () => {
  it("refuses an unknown flag key", async () => {
    await asSuperAdmin();

    const response = await writeDefault("teleportation", {
      environment: ENVIRONMENT,
      enabled: true,
    });

    expect(response.status).toBe(422);
    expect(await flagAudit()).toEqual([]);
  });

  it("refuses an unknown environment", async () => {
    await asSuperAdmin();

    const response = await writeDefault(KEY, { environment: "staging", enabled: true });

    expect(response.status).toBe(422);
    expect(await flagAudit()).toEqual([]);
  });

  it("refuses a config that is not an object", async () => {
    await asSuperAdmin();

    for (const config of [["a"], "config", 5]) {
      expect((await writeDefault(KEY, { environment: ENVIRONMENT, config })).status).toBe(422);
    }

    expect(await flagAudit()).toEqual([]);
  });

  it("refuses a patch that changes nothing", async () => {
    await asSuperAdmin();

    const response = await writeDefault(KEY, { environment: ENVIRONMENT });

    // It would append an audit row describing no change (§46).
    expect(response.status).toBe(422);
    expect(await flagAudit()).toEqual([]);
  });

  it("refuses an override for a municipality that does not exist", async () => {
    await asSuperAdmin();

    const response = await writeOverride(KEY, "0195a1b2-c3d4-7abc-8def-0123456789ab", {
      environment: ENVIRONMENT,
      enabled: true,
    });

    expect(response.status).toBe(404);
    expect(await flagAudit()).toEqual([]);
  });

  it("still configures a withdrawn municipality, and says it is withdrawn", async () => {
    await asSuperAdmin();

    await db
      .update(municipalities)
      .set({ status: "ARCHIVED" })
      .where(eq(municipalities.id, exampleCityId));

    const response = await writeOverride(KEY, exampleCityId, {
      environment: ENVIRONMENT,
      enabled: true,
    });

    // §47 archives rather than deletes, so the rows are still there and
    // configuration about them costs nothing. What the rollout owes a reader
    // is the status, so a tenant nobody is serving is not read as a live one.
    expect(response.status).toBe(200);

    await asSuperAdmin();

    const { data } = (await (await rolloutOf(KEY)).json()) as RolloutBody;
    const environment = data?.environments.find((entry) => entry.environment === ENVIRONMENT);

    expect(
      environment?.municipalities.find((entry) => entry.id === exampleCityId),
    ).toMatchObject({ status: "ARCHIVED", state: { enabled: true } });
  });
});
