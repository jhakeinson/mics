import { eq, isNull, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { PlatformContext } from "@/lib/api/platform-route";
import { auditLogs, featureFlags, municipalities, systemSettings, users } from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

/**
 * Ticket #108 (PRD §37, §46, §21.1, §21.4, §82; CODING_STANDARDS 4.7, 7.2):
 * the platform's audit viewer — the entries that belong to no municipality, and
 * the two directions in which they must not mix with a tenant's.
 *
 * Everything here runs over the real route handlers, both of them, because
 * every criterion this file is for is a property of what an *endpoint* answers:
 * the row set, the refusals, and — the pair that matters most — that reading
 * one trail is never a way to read the other's rows. The screen's half is
 * `tests/unit/platform-audit-viewer-page.test.tsx`, where the fetch is a spy.
 *
 * **The entries are written by the production writers**, not hand-built rows.
 * Which trail an event lands in is decided by the `municipalityId` those
 * writers put on it (`platformAuditContext`), so a fixture that chose it
 * directly would be asserting against its own opinion rather than against the
 * application's.
 *
 * Clerk is the one thing faked, at the SDK boundary (§16.1) — the shape
 * `tests/integration/platform-scope.test.ts` uses.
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
  organizations: [] as { id: string; slug: string }[],
}));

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

vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => clerk.session,
  clerkClient: async () => ({
    users: {
      getUser: async (userId: string) => ({ id: userId, publicMetadata: clerk.publicMetadata }),
      getOrganizationMembershipList: async () => ({ data: [], totalCount: 0 }),
    },
    organizations: {
      getOrganization: async ({ slug }: { slug: string }) => {
        const existing = clerk.organizations.find((organization) => organization.slug === slug);

        // `ensureMunicipalityOrganization` reads only "no such organization"
        // as absence, and a 404 is how Clerk says it.
        if (existing === undefined) throw Object.assign(new Error("not found"), { status: 404 });

        return existing;
      },
      createOrganization: async ({ slug }: { slug: string }) => {
        const created = { id: `org_${slug}`, slug };

        clerk.organizations.push(created);

        return created;
      },
    },
  }),
}));

const { db, closeClient } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { serverEnv } = await import("@/lib/env");
const { permissionsForRole } = await import("@/lib/authorization/role-matrix");
const { PLATFORM_ROLE_METADATA_KEY, SUPER_ADMIN_ROLE, resolveRequestContext } = await import(
  "@/modules/auth"
);
const { isTenantRequestContext } = await import("@/lib/auth/tenant-request-context");
const { archiveMunicipality, createMunicipality, updateMunicipality } = await import(
  "@/modules/municipalities"
);
const { assignPlatformSubdomain } = await import("@/modules/domains");
const { writeAuditLog } = await import("@/modules/audit");
const { writeFeatureFlag, writeDelegatedFeatureFlag } = await import("@/modules/feature-flags");
const { featureFlagRowCache } = await import("@/modules/feature-flags/source");
const { GET: platformTrail } = await import("@/app/api/platform/audit/route");
const { GET: tenantTrail } = await import("@/app/api/audit-logs/route");
const { mirrorMembership } = await import("../helpers/mirror");

type EntryBody = {
  id: string;
  action: string;
  entityType: string;
  entityId: string | null;
  actor: { kind: string };
  actorRole: string | null;
  subject: { kind: string; name: string | null; href: string | null };
  changes: { hasPrevious: boolean; fields: { field: string; label: string }[] };
};

type TrailBody = {
  data?: { entries: EntryBody[]; total: number; limit: number; offset: number };
  error?: { code: string; message: string };
};

const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
/** The platform's own hostname: no tenant, and no organization (§8.1, §20.2). */
const PLATFORM_HOST = "localhost:3000";

const PLATFORM_PATH = "/api/platform/audit";
const TENANT_PATH = "/api/audit-logs";
const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3308";

const SUPER_ADMIN_CLERK_ID = "user_2super";
const MUNICIPAL_ADMIN = "org:municipal_admin";

/** §36 marks this one delegable, which is what #52's write needs. */
const DELEGABLE_FLAG = "advanced_reports";

const HOSTNAMES = { platformHostnames: [PLATFORM_HOST], rootDomain: "localhost" };

let sanRoqueId = "";
let exampleCityId = "";

/** Starts a fresh request on `host`, carrying no session of any kind. */
function beginRequest(host: string): void {
  request.scope = {};
  request.headers = new Headers({
    host,
    [CORRELATION_HEADER]: CORRELATION_ID,
    "user-agent": "vitest",
    "x-forwarded-for": "203.0.113.7",
  });
}

/** Grants §21.1's platform role in Clerk user metadata. */
function grantSuperAdmin(): void {
  clerk.publicMetadata = { [PLATFORM_ROLE_METADATA_KEY]: SUPER_ADMIN_ROLE };
}

/** The platform administrator, on the platform's own hostname. */
function asSuperAdmin(host = PLATFORM_HOST): void {
  beginRequest(host);
  grantSuperAdmin();
  clerk.session = {
    userId: SUPER_ADMIN_CLERK_ID,
    orgId: undefined,
    orgRole: undefined,
    orgPermissions: undefined,
  };
}

/**
 * An organization member, holding everything §21.3 gives their role — read from
 * the matrix rather than listed, so a grant moved there moves what this suite
 * expects rather than leaving a fixture claiming something else. A municipal
 * administrator holds `org:audit:read`, which is the pair §21.4's last sentence
 * is about.
 */
async function asOrganizationMember(options: {
  host: string;
  orgId: string;
  role?: string;
  clerkUserId?: string;
  superAdmin?: boolean;
}): Promise<void> {
  const role = options.role ?? MUNICIPAL_ADMIN;
  const clerkUserId = options.clerkUserId ?? "user_2member";

  beginRequest(options.host);
  clerk.publicMetadata = options.superAdmin
    ? { [PLATFORM_ROLE_METADATA_KEY]: SUPER_ADMIN_ROLE }
    : {};
  clerk.session = {
    userId: clerkUserId,
    orgId: options.orgId,
    orgRole: role,
    orgPermissions: [...permissionsForRole(role as never)],
  };

  await mirrorMembership(db, {
    municipalityId: options.orgId === SAN_ROQUE_ORG ? sanRoqueId : exampleCityId,
    clerkOrgId: options.orgId,
    clerkUserId,
    role,
    status: "ACTIVE",
  });
}

/** A read as one arrives, carrying ADR-0004's scope key. */
async function read(
  handler: (request: Request) => Promise<Response>,
  path: string,
  params = "",
): Promise<{ status: number; body: TrailBody }> {
  const url = new URL(`http://${request.headers.get("host")}${path}${params}`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  const response = await handler(new Request(url));

  return { status: response.status, body: (await response.json()) as TrailBody };
}

const readPlatformTrail = (params = "") => read(platformTrail, PLATFORM_PATH, params);
const readTenantTrail = (params = "") => read(tenantTrail, TENANT_PATH, params);

const actions = (body: TrailBody) => (body.data?.entries ?? []).map((entry) => entry.action);
const entryFor = (body: TrailBody, action: string) =>
  body.data?.entries.find((entry) => entry.action === action);

/**
 * A platform context as `platformRoute` builds one, for driving the writers
 * directly. The route wrapper's own §21.4 check is what
 * `tests/integration/platform-scope.test.ts` proves and what the refusals below
 * exercise; this is the shape it hands a handler once it has.
 */
function platformContext(): PlatformContext {
  return {
    municipalityId: null,
    organizationId: null,
    platformPermission: "platform.feature_flag.update",
    correlationId: CORRELATION_ID,
    clerkUserId: SUPER_ADMIN_CLERK_ID,
    // Null, and not a fixture's choice: a request on the platform's own
    // hostname resolves to no mirror row, because there is no membership to
    // mirror (§20.2). It is what makes a platform entry read `ROLE_ONLY`.
    actorId: null,
    ipAddress: "203.0.113.7",
    userAgent: "vitest",
  };
}

/** The tenant context the signed-in member resolved to, for #52's write. */
async function tenantContext() {
  const resolution = await resolveRequestContext();

  if (resolution.kind !== "RESOLVED" || !isTenantRequestContext(resolution.context)) {
    throw new Error(`expected a resolved tenant context, got ${resolution.kind}`);
  }

  return resolution.context;
}

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
});

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});

  clerk.session = { userId: null, orgId: undefined, orgRole: undefined, orgPermissions: undefined };
  clerk.publicMetadata = {};
  clerk.organizations = [];

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings}, ${featureFlags}, ${users} cascade`,
  );
  await seed(db);
  featureFlagRowCache.clear();

  const psgcCodes = DEMO_MUNICIPALITIES.map((demo) => demo.municipality.psgcCode);

  [sanRoqueId, exampleCityId] = await Promise.all(
    psgcCodes.map(async (psgcCode) => {
      const [row] = await db
        .select({ id: municipalities.id })
        .from(municipalities)
        .where(eq(municipalities.psgcCode, psgcCode));

      return row!.id;
    }),
  );

  // The seed leaves `clerk_org_id` null; §20 needs one on both rows.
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
});

/** The four `municipality.*` writes, through the register's own operations. */
async function registerAMunicipality(): Promise<string> {
  asSuperAdmin();

  const created = await createMunicipality(platformContext(), db, {
    name: "Santa Ana",
    province: "Batangas",
    region: "IV-A",
    psgcCode: "0412345678",
  });

  return created.id;
}

describe("what the platform trail holds (§37, §46)", () => {
  it("answers with municipality creation, activation, update and archival", async () => {
    const id = await registerAMunicipality();

    await updateMunicipality(platformContext(), db, id, { name: "Santa Ana de Batangas" });
    await archiveMunicipality(platformContext(), db, id);

    const { status, body } = await readPlatformTrail();

    expect(status).toBe(200);
    // Newest first, which is the trail's one order (§83).
    expect(actions(body)).toEqual([
      "municipality.archived",
      "municipality.updated",
      "municipality.activated",
      "municipality.created",
    ]);
    expect(body.data!.total).toBe(4);
  });

  it("answers with a change to a capability's platform-wide default", async () => {
    asSuperAdmin();

    await writeFeatureFlag(
      platformContext(),
      db,
      { key: DELEGABLE_FLAG, municipalityId: null },
      { environment: serverEnv().FEATURE_FLAG_ENVIRONMENT, enabled: true },
    );

    const { body } = await readPlatformTrail();

    expect(actions(body)).toEqual(["feature_flag.enabled"]);
    // Named by its key, which is §28's own name for a flag, and linked to that
    // key's rollout page.
    expect(entryFor(body, "feature_flag.enabled")!.subject).toEqual({
      kind: "Feature flag",
      name: DELEGABLE_FLAG,
      href: `/platform/feature-flags/${DELEGABLE_FLAG}`,
    });
  });

  it("renders the actor, the role, the action and a labelled diff", async () => {
    const id = await registerAMunicipality();

    await updateMunicipality(platformContext(), db, id, { name: "Santa Ana de Batangas" });

    const entry = entryFor(await readPlatformTrail().then((result) => result.body), "municipality.updated")!;

    // §21.1's role, the row's own snapshot — and an actor this surface cannot
    // name, because §21.1's grant is Clerk user metadata and confers no
    // membership to resolve through (§20.2). `ROLE_ONLY` and never `SYSTEM`:
    // somebody acted, and saying the system did would be a false statement.
    expect(entry.actorRole).toBe(SUPER_ADMIN_ROLE);
    expect(entry.actor).toEqual({ kind: "ROLE_ONLY" });
    expect(entry.subject).toEqual({
      kind: "Municipality",
      name: "Santa Ana de Batangas",
      href: "/platform/municipalities",
    });
    // The labelled diff, in the reader's words rather than the column's.
    expect(entry.changes.hasPrevious).toBe(true);
    expect(entry.changes.fields).toEqual([{ field: "name", label: "Name", previous: { kind: "TEXT", text: "Santa Ana" }, next: { kind: "TEXT", text: "Santa Ana de Batangas" } }]);
    expect(JSON.stringify(entry)).not.toContain("previousValues");
  });

  it("does not name an actor even on a row that recorded one", async () => {
    /*
      No writer produces such a row today — a platform request resolves to no
      mirror row (§20.2), so `platformAuditContext` writes `actor_id` null — and
      this pins what happens if one ever does. The only way to put a name to
      that id is through some municipality's mirror (§16.2), which is the
      cross-tenant lookup §21.4 exists to prevent, so the honest answer is
      `ROLE_ONLY`: somebody acted, in the capacity the row recorded, and this
      surface cannot say who. Never `SYSTEM`, which would claim nobody did.
    */
    await asOrganizationMember({ host: SAN_ROQUE_HOST, orgId: SAN_ROQUE_ORG });

    const [mirrored] = await db.select({ id: users.id }).from(users);

    await writeAuditLog(
      {
        municipalityId: null,
        actorId: mirrored!.id,
        actorRole: SUPER_ADMIN_ROLE,
        correlationId: CORRELATION_ID,
      },
      db,
      { entityType: "municipality", entityId: sanRoqueId, action: "municipality.updated" },
    );

    asSuperAdmin();

    const entry = entryFor((await readPlatformTrail()).body, "municipality.updated")!;

    expect(entry.actor).toEqual({ kind: "ROLE_ONLY" });
    expect(entry.actorRole).toBe(SUPER_ADMIN_ROLE);
    expect(JSON.stringify(entry)).not.toContain(mirrored!.id);
  });

  it("every entry it holds carries no municipality", async () => {
    const id = await registerAMunicipality();

    await archiveMunicipality(platformContext(), db, id);

    const { body } = await readPlatformTrail();
    const rows = await db
      .select({ id: auditLogs.id })
      .from(auditLogs)
      .where(isNull(auditLogs.municipalityId));

    expect(body.data!.entries.map((entry) => entry.id).sort()).toEqual(
      rows.map((row) => row.id).sort(),
    );
  });
});

describe("the boundary between the two trails (§21.4, §61)", () => {
  it("keeps platform entries out of a tenant's viewer", async () => {
    const id = await registerAMunicipality();

    await archiveMunicipality(platformContext(), db, id);

    await asOrganizationMember({ host: SAN_ROQUE_HOST, orgId: SAN_ROQUE_ORG });

    const { status, body } = await readTenantTrail();

    expect(status).toBe(200);
    // Not refused — simply not in the result, which is the same answer an id
    // naming no row gets (§15, §79, CODING_STANDARDS 7.2).
    expect(body.data!.entries).toEqual([]);
    expect(body.data!.total).toBe(0);
  });

  it("keeps a delegated flag change in its municipality's viewer and out of this one", async () => {
    await asOrganizationMember({ host: SAN_ROQUE_HOST, orgId: SAN_ROQUE_ORG });

    // #52's write, through the module a municipal administrator reaches: its
    // row key is built from the resolved context's own tenant and from nowhere
    // else, so the event is about San Roque.
    await writeDelegatedFeatureFlag(await tenantContext(), db, DELEGABLE_FLAG, { enabled: true });

    const tenant = await readTenantTrail();

    // `created`, because the tenant had no override row until this write: the
    // seed writes §29's platform-wide default and nothing per municipality.
    expect(actions(tenant.body)).toEqual(["feature_flag.created"]);

    asSuperAdmin();

    const platform = await readPlatformTrail();

    expect(platform.body.data!.entries).toEqual([]);
    expect(platform.body.data!.total).toBe(0);
  });

  it("keeps the global default's change out of every tenant's viewer", async () => {
    asSuperAdmin();
    await writeFeatureFlag(
      platformContext(),
      db,
      { key: DELEGABLE_FLAG, municipalityId: null },
      { environment: serverEnv().FEATURE_FLAG_ENVIRONMENT, enabled: true },
    );

    for (const [host, orgId] of [
      [SAN_ROQUE_HOST, SAN_ROQUE_ORG],
      [EXAMPLE_CITY_HOST, EXAMPLE_CITY_ORG],
    ]) {
      await asOrganizationMember({ host: host!, orgId: orgId! });

      const { body } = await readTenantTrail();

      expect(body.data!.entries).toEqual([]);
    }
  });

  it("leaves a subdomain assignment in the municipality's trail, not this one", async () => {
    /*
      The one platform-administered write that is deliberately *not* here. The
      writer records the municipality the hostname was given to, because the
      assignment happened to an existing tenant and a domain is tenant-owned
      (#29, `@/modules/domains/assignment`) — so the municipality that received
      its address keeps the record of who gave it. Pinned from this side so the
      absence reads as the decision it is rather than as a predicate somebody
      should widen.
    */
    asSuperAdmin();
    await assignPlatformSubdomain(
      platformContext(),
      db,
      { municipalityId: sanRoqueId, hostname: "sanroque-two.localhost" },
      HOSTNAMES,
    );

    const platform = await readPlatformTrail();

    expect(platform.body.data!.entries).toEqual([]);

    await asOrganizationMember({ host: SAN_ROQUE_HOST, orgId: SAN_ROQUE_ORG });

    const tenant = await readTenantTrail();

    expect(actions(tenant.body)).toEqual(["municipality_domain.assigned"]);
  });
});

describe("who is refused (§21.4, §15)", () => {
  it("refuses a municipal administrator holding org:audit:read, on their own hostname", async () => {
    await registerAMunicipality();
    await asOrganizationMember({ host: SAN_ROQUE_HOST, orgId: SAN_ROQUE_ORG });

    const { status, body } = await readPlatformTrail();

    expect(status).toBe(403);
    expect(body.error!.code).toBe("FORBIDDEN");
    expect(body.data).toBeUndefined();
  });

  it("refuses one who also holds the platform grant, because the request carries a tenant", async () => {
    // §21.4's own sentence: a permission carried in an organization token can
    // never authorize a platform-scoped operation. The grant is real and the
    // hostname is a municipality's, and that is enough to refuse.
    await asOrganizationMember({
      host: SAN_ROQUE_HOST,
      orgId: SAN_ROQUE_ORG,
      superAdmin: true,
    });

    const { status, body } = await readPlatformTrail();

    expect(status).toBe(403);
    expect(body.error!.code).toBe("FORBIDDEN");
  });

  it("refuses a signed-in user on the platform hostname with no grant at all", async () => {
    beginRequest(PLATFORM_HOST);
    clerk.publicMetadata = {};
    clerk.session = {
      userId: "user_2nobody",
      orgId: undefined,
      orgRole: undefined,
      orgPermissions: undefined,
    };

    const { status, body } = await readPlatformTrail();

    expect(status).toBe(403);
    expect(body.error!.code).toBe("FORBIDDEN");
  });

  it("says the same thing to every refused caller, whichever municipality they are in", async () => {
    await registerAMunicipality();

    const refusals: TrailBody["error"][] = [];

    for (const [host, orgId] of [
      [SAN_ROQUE_HOST, SAN_ROQUE_ORG],
      [EXAMPLE_CITY_HOST, EXAMPLE_CITY_ORG],
    ]) {
      await asOrganizationMember({ host: host!, orgId: orgId! });

      refusals.push((await readPlatformTrail()).body.error);
    }

    // Identical, and naming nothing behind the page: not which municipalities
    // exist, not what the trail holds, and not which check refused them.
    expect(refusals[0]!.code).toBe(refusals[1]!.code);
    expect(refusals[0]!.message).toBe(refusals[1]!.message);
    expect(JSON.stringify(refusals)).not.toContain("TENANT_SCOPED");
    expect(JSON.stringify(refusals)).not.toContain("PERMISSION_NOT_GRANTED");
    expect(JSON.stringify(refusals)).not.toContain("Santa Ana");
  });
});

describe("the window (§82, CODING_STANDARDS 4.7)", () => {
  beforeEach(async () => {
    const id = await registerAMunicipality();

    await updateMunicipality(platformContext(), db, id, { name: "Santa Ana II" });
    await archiveMunicipality(platformContext(), db, id);
    asSuperAdmin();
  });

  it("serves the page asked for, and counts the trail behind it in the database", async () => {
    const { body } = await readPlatformTrail("?limit=2&offset=1");

    expect(actions(body)).toEqual(["municipality.updated", "municipality.activated"]);
    expect(body.data!.total).toBe(4);
    expect(body.data!.limit).toBe(2);
    expect(body.data!.offset).toBe(1);
  });

  it("falls back to the first page's size above §82's ceiling, and says which it used", async () => {
    // The contract's own reading of an unusable value: a page size over the
    // ceiling falls back to the default rather than being clamped to it, and
    // the payload echoes the window the query actually ran with.
    const { body } = await readPlatformTrail("?limit=5000");

    expect(body.data!.limit).toBe(20);
    expect(body.data!.entries).toHaveLength(4);
  });

  it("answers a window past the end with an empty page and the real total", async () => {
    const { body } = await readPlatformTrail("?limit=20&offset=400");

    expect(body.data!.entries).toEqual([]);
    expect(body.data!.total).toBe(4);
  });

  it("serves the first page rather than a 400 for an unusable window", async () => {
    const { status, body } = await readPlatformTrail("?limit=everything&offset=-3");

    expect(status).toBe(200);
    expect(body.data!.offset).toBe(0);
    expect(body.data!.entries).toHaveLength(4);
  });

  it("ignores a municipalityId a caller appends, because the schema does not name one", async () => {
    const { body } = await readPlatformTrail(`?municipalityId=${sanRoqueId}`);

    expect(body.data!.total).toBe(4);
  });
});
