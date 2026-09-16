import { desc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { auditLogs, municipalities, municipalityDomains, systemSettings } from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

/**
 * ADR-0005 end to end (ticket #29, PRD §57): the row is inserted
 * `PROVISIONING`, the Clerk organization is created, and only then does the
 * row become `ACTIVE` with its `clerk_org_id`.
 *
 * It runs against the local Postgres through the real route handlers, so the
 * §62 pipeline, `platformRoute`'s §21.4 check, the transaction the audit row
 * shares with its mutation (§84) and the error contract (§85) are all the
 * production ones. Clerk is the one thing faked, at the SDK boundary (§16.1) —
 * the same shape `platform-scope.test.ts` uses — and the fake keeps its
 * organizations in a map so "no duplicate organization" is a fact about it
 * rather than an assertion about a call count alone.
 */

const request = vi.hoisted(() => ({
  headers: new Headers(),
  scope: {} as object,
}));

type FakeOrganization = {
  id: string;
  name: string;
  slug: string;
  publicMetadata: Record<string, unknown>;
};

const clerk = vi.hoisted(() => ({
  session: {
    userId: null as string | null,
    orgId: undefined as string | undefined,
    orgRole: undefined as string | undefined,
    orgPermissions: undefined as string[] | undefined,
  },
  publicMetadata: {} as Record<string, unknown>,
  /** Clerk's organizations, by slug — the second system a municipality lives in. */
  organizations: new Map<string, FakeOrganization>(),
  /** When set, every organization call fails with it. */
  outage: null as (Error & { status?: number }) | null,
  calls: { getOrganization: 0, createOrganization: 0 },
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

vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => clerk.session,
  clerkClient: async () => ({
    users: {
      getUser: async (userId: string) => ({ id: userId, publicMetadata: clerk.publicMetadata }),
      getOrganizationMembershipList: async () => ({ data: [], totalCount: 0 }),
    },
    organizations: {
      getOrganization: async ({ slug }: { slug: string }) => {
        clerk.calls.getOrganization += 1;

        if (clerk.outage) throw clerk.outage;

        const existing = clerk.organizations.get(slug);

        if (!existing) {
          // Clerk's own answer for a slug that names nothing.
          throw Object.assign(new Error("Not Found"), { status: 404 });
        }

        return existing;
      },
      createOrganization: async ({
        name,
        slug,
        publicMetadata,
      }: {
        name: string;
        slug: string;
        publicMetadata: Record<string, unknown>;
      }) => {
        clerk.calls.createOrganization += 1;

        if (clerk.outage) throw clerk.outage;

        const organization: FakeOrganization = {
          id: `org_${clerk.organizations.size + 1}`,
          name,
          slug,
          publicMetadata,
        };

        clerk.organizations.set(slug, organization);

        return organization;
      },
    },
  }),
}));

const { db, closeClient, transactionalDb } = await import("@/db/client");
const { DEMO_MUNICIPALITIES, seed } = await import("@/db/seed");
const { PLATFORM_ROLE_METADATA_KEY, SUPER_ADMIN_ROLE } = await import("@/modules/auth");
const { municipalityOrganizationSlug, MUNICIPALITY_ID_METADATA_KEY } = await import(
  "@/modules/municipalities"
);
const { resolveTenant } = await import("@/modules/tenants/resolution");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { GET, POST } = await import("@/app/api/municipalities/route");
const { POST: RETRY } = await import("@/app/api/municipalities/[id]/retry/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "5f2504e0-4f89-41d3-9a0c-0305e82c3355";
const PLATFORM_HOST = "localhost:3000";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const HOSTNAME_CONFIG = { platformHostnames: ["localhost:3000"], rootDomain: "localhost:3000" };

const BACOOR = {
  name: "City of Bacoor",
  province: "Cavite",
  region: "Region IV-A (CALABARZON)",
  psgcCode: "0421910000",
};

type MunicipalityBody = {
  data: {
    id: string;
    name: string;
    status: "PROVISIONING" | "ACTIVE" | "ARCHIVED";
    clerkOrgId: string | null;
    psgcCode: string | null;
  };
};

type ListBody = { data: { municipalities: MunicipalityBody["data"][] } };
type ErrorBody = { error: { code: string; message: string; correlationId: string } };

function beginRequest(host: string): void {
  request.scope = {};
  request.headers = new Headers({
    host,
    [CORRELATION_HEADER]: CORRELATION_ID,
    "user-agent": "vitest",
    "x-forwarded-for": "203.0.113.7",
  });
}

function signIn(session: {
  userId: string;
  orgId?: string;
  orgRole?: string;
  orgPermissions?: string[];
}): void {
  clerk.session = {
    userId: session.userId,
    orgId: session.orgId,
    orgRole: session.orgRole,
    orgPermissions: session.orgPermissions,
  };
}

function asSuperAdmin(): void {
  beginRequest(PLATFORM_HOST);
  signIn({ userId: "user_2super" });
  clerk.publicMetadata = { [PLATFORM_ROLE_METADATA_KEY]: SUPER_ADMIN_ROLE };
}

const createRequest = (body: unknown) =>
  new Request(`http://${PLATFORM_HOST}/api/municipalities`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

/**
 * The list read as one actually arrives: carrying ADR-0004's scope key,
 * appended from the same resolved context `serverApiFetch` reads it from
 * (ticket #32). A platform read is keyed too — its identity is "no tenant, no
 * role, no scope", which is a scope of its own. A request that resolved to no
 * actor has no key to carry, and its refusal comes before the key is read.
 */
const listRequest = async () => {
  const url = new URL(`http://${PLATFORM_HOST}/api/municipalities`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return new Request(url);
};

const retry = (id: string) =>
  RETRY(
    new Request(`http://${PLATFORM_HOST}/api/municipalities/${id}/retry`, { method: "POST" }),
    { params: Promise.resolve({ id }) } as RouteContext<"/api/municipalities/[id]/retry">,
  );

/** Clerk is unreachable for the duration of `act`. */
async function duringClerkOutage<T>(act: () => Promise<T>): Promise<T> {
  clerk.outage = Object.assign(new Error("Clerk is unavailable"), { status: 503 });

  try {
    return await act();
  } finally {
    clerk.outage = null;
  }
}

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
});

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings} cascade`,
  );
  await seed(db);

  clerk.session = { userId: null, orgId: undefined, orgRole: undefined, orgPermissions: undefined };
  clerk.publicMetadata = {};
  clerk.organizations = new Map();
  clerk.outage = null;
  clerk.calls = { getOrganization: 0, createOrganization: 0 };
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

describe("a super administrator creating a municipality (§57, ADR-0005)", () => {
  it("gets back an ACTIVE municipality carrying its clerk_org_id", async () => {
    asSuperAdmin();

    const response = await POST(createRequest(BACOOR));
    const { data } = (await response.json()) as MunicipalityBody;

    expect(response.status).toBe(201);
    expect(data).toMatchObject({
      name: BACOOR.name,
      psgcCode: BACOOR.psgcCode,
      status: "ACTIVE",
    });
    expect(data.clerkOrgId).toMatch(/^org_/);

    const [row] = await db
      .select()
      .from(municipalities)
      .where(eq(municipalities.id, data.id));

    expect(row).toMatchObject({ status: "ACTIVE", clerkOrgId: data.clerkOrgId });
  });

  it("creates the Clerk organization under the slug derived from the row's id", async () => {
    asSuperAdmin();

    const { data } = (await (await POST(createRequest(BACOOR))).json()) as MunicipalityBody;
    const organization = clerk.organizations.get(municipalityOrganizationSlug(data.id));

    expect(organization).toMatchObject({
      id: data.clerkOrgId,
      name: BACOOR.name,
      publicMetadata: { [MUNICIPALITY_ID_METADATA_KEY]: data.id },
    });
  });

  it("writes the audit row §46 asks for: actor, new values and correlation id", async () => {
    asSuperAdmin();

    const { data } = (await (await POST(createRequest(BACOOR))).json()) as MunicipalityBody;

    const events = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.entityId, data.id))
      .orderBy(auditLogs.createdAt, auditLogs.id);

    expect(events.map((event) => event.action)).toEqual([
      "municipality.created",
      "municipality.activated",
    ]);

    const [created, activated] = events;

    expect(created).toMatchObject({
      entityType: "municipality",
      // A platform-level event belongs to no tenant; the municipality it
      // created is named by `entityId`.
      municipalityId: null,
      actorRole: SUPER_ADMIN_ROLE,
      correlationId: CORRELATION_ID,
      ipAddress: "203.0.113.7",
      userAgent: "vitest",
    });
    expect(created!.newValues).toMatchObject({ ...BACOOR, status: "PROVISIONING" });

    // The second half of ADR-0005 is audited as its own event, with the
    // before-and-after §46 wants.
    expect(activated!.previousValues).toMatchObject({ status: "PROVISIONING", clerkOrgId: null });
    expect(activated!.newValues).toMatchObject({ status: "ACTIVE", clerkOrgId: data.clerkOrgId });
  });
});

describe("when Clerk fails (ADR-0005's reason for PROVISIONING)", () => {
  it("leaves the row PROVISIONING rather than discarding it", async () => {
    asSuperAdmin();

    const response = await duringClerkOutage(() => POST(createRequest(BACOOR)));
    const { data } = (await response.json()) as MunicipalityBody;

    expect(response.status).toBe(201);
    expect(data).toMatchObject({ status: "PROVISIONING", clerkOrgId: null });

    const [row] = await db
      .select()
      .from(municipalities)
      .where(eq(municipalities.id, data.id));

    expect(row).toMatchObject({ status: "PROVISIONING", clerkOrgId: null });
  });

  it("leaves no organization behind in Clerk", async () => {
    asSuperAdmin();

    await duringClerkOutage(() => POST(createRequest(BACOOR)));

    expect(clerk.organizations.size).toBe(0);
  });

  it("still lists the row, marked as unfinished, so it can be acted on", async () => {
    asSuperAdmin();

    await duringClerkOutage(() => POST(createRequest(BACOOR)));

    const { data } = (await (await GET(await listRequest())).json()) as ListBody;
    const listed = data.municipalities.find((row) => row.psgcCode === BACOOR.psgcCode);

    expect(listed).toMatchObject({ status: "PROVISIONING", clerkOrgId: null });
  });

  it("does not let the half-created municipality's hostname resolve (#25)", async () => {
    asSuperAdmin();

    const { data } = (await (
      await duringClerkOutage(() => POST(createRequest(BACOOR)))
    ).json()) as MunicipalityBody;

    // Even given an active, verified domain — the state a Phase 11 operator
    // could reach — a PROVISIONING municipality is no tenant.
    await db.insert(municipalityDomains).values({
      municipalityId: data.id,
      hostname: "bacoor.localhost",
      domainType: "PLATFORM_SUBDOMAIN",
      isPrimary: true,
      isVerified: true,
      isActive: true,
      // `status` has no column default (#137); a verified, serving row is ACTIVE.
      status: "ACTIVE",
    });

    const resolution = await resolveTenant(db, "bacoor.localhost:3000", HOSTNAME_CONFIG);

    expect(resolution).toEqual({
      kind: "NO_TENANT",
      reason: "UNKNOWN_HOSTNAME",
      hostname: "bacoor.localhost",
    });
  });
});

describe("when the activation itself fails", () => {
  it("still leaves a visible PROVISIONING row rather than a failed request", async () => {
    asSuperAdmin();

    // A first municipality, provisioned normally, holding `org_1`.
    const { data: first } = (await (await POST(createRequest(BACOOR))).json()) as MunicipalityBody;

    const { data: second } = (await (
      await duringClerkOutage(() =>
        POST(createRequest({ ...BACOOR, name: "Municipality of Imus", psgcCode: "0421907000" })),
      )
    ).json()) as MunicipalityBody;

    // Clerk hands the second municipality the organization the first already
    // has, which `clerk_org_id`'s uniqueness refuses (§16): the activation
    // transaction rolls back after the Clerk call succeeded.
    const slug = municipalityOrganizationSlug(second.id);
    clerk.organizations.set(slug, {
      id: first.clerkOrgId!,
      name: "Municipality of Imus",
      slug,
      publicMetadata: { [MUNICIPALITY_ID_METADATA_KEY]: second.id },
    });

    const response = await retry(second.id);
    const { data } = (await response.json()) as MunicipalityBody;

    expect(response.status).toBe(200);
    expect(data).toMatchObject({ id: second.id, status: "PROVISIONING", clerkOrgId: null });

    // The row is intact and still listed, and no half-written activation was
    // audited (CODING_STANDARDS 4.2).
    const [row] = await db.select().from(municipalities).where(eq(municipalities.id, second.id));
    expect(row).toMatchObject({ status: "PROVISIONING", clerkOrgId: null });

    const events = await db.select().from(auditLogs).where(eq(auditLogs.entityId, second.id));
    expect(events.map((event) => event.action)).toEqual(["municipality.created"]);

    const { data: listed } = (await (await GET(await listRequest())).json()) as ListBody;
    expect(listed.municipalities.find((entry) => entry.id === second.id)).toMatchObject({
      status: "PROVISIONING",
    });
  });
});

describe("retrying a PROVISIONING municipality", () => {
  it("completes it to ACTIVE without creating a duplicate of either record", async () => {
    asSuperAdmin();

    const { data: provisioning } = (await (
      await duringClerkOutage(() => POST(createRequest(BACOOR)))
    ).json()) as MunicipalityBody;

    const response = await retry(provisioning.id);
    const { data: active } = (await response.json()) as MunicipalityBody;

    expect(response.status).toBe(200);
    expect(active).toMatchObject({ id: provisioning.id, status: "ACTIVE" });
    expect(active.clerkOrgId).toMatch(/^org_/);

    // One municipality, and one organization.
    const rows = await db
      .select()
      .from(municipalities)
      .where(eq(municipalities.psgcCode, BACOOR.psgcCode));

    expect(rows).toHaveLength(1);
    expect(clerk.organizations.size).toBe(1);
  });

  it("adopts an organization a failed attempt already created, rather than a second one", async () => {
    asSuperAdmin();

    const { data: provisioning } = (await (
      await duringClerkOutage(() => POST(createRequest(BACOOR)))
    ).json()) as MunicipalityBody;

    // The orphan case: Clerk holds an organization under the derived slug that
    // MICS never got to record. This is what a deterministic slug is for.
    const slug = municipalityOrganizationSlug(provisioning.id);
    clerk.organizations.set(slug, {
      id: "org_orphaned",
      name: BACOOR.name,
      slug,
      publicMetadata: { [MUNICIPALITY_ID_METADATA_KEY]: provisioning.id },
    });
    clerk.calls.createOrganization = 0;

    const { data: active } = (await (await retry(provisioning.id)).json()) as MunicipalityBody;

    expect(active).toMatchObject({ status: "ACTIVE", clerkOrgId: "org_orphaned" });
    expect(clerk.calls.createOrganization).toBe(0);
    expect(clerk.organizations.size).toBe(1);
  });

  it("audits the completion", async () => {
    asSuperAdmin();

    const { data: provisioning } = (await (
      await duringClerkOutage(() => POST(createRequest(BACOOR)))
    ).json()) as MunicipalityBody;

    await retry(provisioning.id);

    const events = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.entityId, provisioning.id))
      .orderBy(auditLogs.createdAt, auditLogs.id);

    expect(events.map((event) => event.action)).toEqual([
      "municipality.created",
      "municipality.activated",
    ]);
  });

  it("refuses to retry a municipality that is already ACTIVE", async () => {
    asSuperAdmin();

    const { data } = (await (await POST(createRequest(BACOOR))).json()) as MunicipalityBody;
    const response = await retry(data.id);

    expect(response.status).toBe(409);
    expect(((await response.json()) as ErrorBody).error.code).toBe("CONFLICT");
  });

  it("answers an id that names nothing the way it answers anything else it cannot reach", async () => {
    asSuperAdmin();

    const response = await retry("0195a1b2-c3d4-7abc-8def-0123456789ab");

    expect(response.status).toBe(404);
  });
});

describe("who may reach the operation (§21.4, CODING_STANDARDS 8.2)", () => {
  it("refuses an organization member however privileged, and writes nothing", async () => {
    beginRequest(SAN_ROQUE_HOST);
    signIn({
      userId: "user_2admin",
      orgId: "org_2sanroque",
      orgRole: "org:municipal_admin",
      orgPermissions: ["org:audit:read", "org:branding:update", "org:feature_flag:update"],
    });
    await db
      .update(municipalities)
      .set({ clerkOrgId: "org_2sanroque" })
      .where(eq(municipalities.psgcCode, "0484822000"));

    // The mirror row behind the membership Clerk asserts: without one, session
    // resolution refuses before §21.4's platform check is reached, and this
    // case is about the platform check (§16.2, #59).
    await mirrorMembership(db, {
      clerkOrgId: "org_2sanroque",
      clerkUserId: "user_2admin",
      role: "org:municipal_admin",
    });

    const before = await db.select().from(municipalities);
    const response = await POST(createRequest(BACOOR));

    expect(response.status).toBe(403);
    expect(((await response.json()) as ErrorBody).error.code).toBe("FORBIDDEN");
    expect(await db.select().from(municipalities)).toHaveLength(before.length);
    expect(clerk.organizations.size).toBe(0);
  });

  it("refuses a signed-in user with no platform grant on the platform's own hostname", async () => {
    beginRequest(PLATFORM_HOST);
    signIn({ userId: "user_2nobody" });

    expect((await POST(createRequest(BACOOR))).status).toBe(403);
    expect((await GET(await listRequest())).status).toBe(403);
  });

  it("refuses an unauthenticated request before anything else", async () => {
    beginRequest(PLATFORM_HOST);

    const response = await POST(createRequest(BACOOR));

    expect(response.status).toBe(401);
    expect(((await response.json()) as ErrorBody).error.code).toBe("UNAUTHENTICATED");
  });
});

describe("the contract at the boundary (§62, CODING_STANDARDS 2.4)", () => {
  it("refuses a body that is missing a field, and creates nothing", async () => {
    asSuperAdmin();

    const response = await POST(createRequest({ name: "Nowhere" }));

    expect(response.status).toBe(422);
    expect(((await response.json()) as ErrorBody).error.code).toBe("VALIDATION_FAILED");
    expect(clerk.organizations.size).toBe(0);
  });

  it("refuses a body that is not JSON at all rather than failing on our side", async () => {
    asSuperAdmin();

    const response = await POST(
      new Request(`http://${PLATFORM_HOST}/api/municipalities`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{ not json",
      }),
    );

    expect(response.status).toBe(422);
  });

  it("ignores a status or an organization id a caller tries to supply", async () => {
    asSuperAdmin();

    const { data } = (await (
      await duringClerkOutage(() =>
        POST(createRequest({ ...BACOOR, status: "ACTIVE", clerkOrgId: "org_smuggled" })),
      )
    ).json()) as MunicipalityBody;

    // ADR-0005 decides both, and a request body decides neither.
    expect(data).toMatchObject({ status: "PROVISIONING", clerkOrgId: null });
  });

  it("reports a second municipality with the same PSGC code as a conflict", async () => {
    asSuperAdmin();

    await POST(createRequest(BACOOR));

    const response = await POST(createRequest({ ...BACOOR, name: "City of Bacoor (again)" }));

    expect(response.status).toBe(409);
    expect(((await response.json()) as ErrorBody).error.code).toBe("CONFLICT");
  });
});

describe("the register the retry is performed from", () => {
  it("lists every municipality, newest first", async () => {
    asSuperAdmin();

    await POST(createRequest(BACOOR));

    const { data } = (await (await GET(await listRequest())).json()) as ListBody;
    const [newest] = await db
      .select({ psgcCode: municipalities.psgcCode })
      .from(municipalities)
      .orderBy(desc(municipalities.createdAt), desc(municipalities.id))
      .limit(1);

    // Every seeded demo tenant plus the one just created.
    expect(data.municipalities).toHaveLength(DEMO_MUNICIPALITIES.length + 1);
    expect(data.municipalities[0]!.psgcCode).toBe(newest!.psgcCode);
  });
});
