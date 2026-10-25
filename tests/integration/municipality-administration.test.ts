import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { auditLogs, municipalities, municipalityDomains, systemSettings } from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

/**
 * Ticket #30 (PRD §57, §21.4): a super administrator corrects a municipality's
 * details and withdraws one, and both are traceable afterwards.
 *
 * It runs against the local Postgres through the real route handlers, so the
 * §62 pipeline, `platformRoute`'s §21.4 check, the transaction the audit row
 * shares with its mutation (§84) and the error contract (§85) are all the
 * production ones. Clerk is faked at the SDK boundary (§16.1), the same shape
 * `municipality-provisioning.test.ts` uses — neither operation calls it, and
 * the fake is here so the municipality under test can be created the way one
 * really is.
 */

const request = vi.hoisted(() => ({
  headers: new Headers(),
  scope: {} as object,
}));

type FakeOrganization = { id: string; name: string; slug: string };

const clerk = vi.hoisted(() => ({
  session: {
    userId: null as string | null,
    orgId: undefined as string | undefined,
    orgRole: undefined as string | undefined,
    orgPermissions: undefined as string[] | undefined,
  },
  publicMetadata: {} as Record<string, unknown>,
  organizations: new Map<string, FakeOrganization>(),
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
        const existing = clerk.organizations.get(slug);

        if (!existing) throw Object.assign(new Error("Not Found"), { status: 404 });

        return existing;
      },
      createOrganization: async ({ name, slug }: { name: string; slug: string }) => {
        const organization: FakeOrganization = {
          id: `org_${clerk.organizations.size + 1}`,
          name,
          slug,
        };

        clerk.organizations.set(slug, organization);

        return organization;
      },
    },
  }),
}));

const { db, closeClient, transactionalDb } = await import("@/db/client");
const { seed } = await import("@/db/seed");
const { PLATFORM_ROLE_METADATA_KEY, SUPER_ADMIN_ROLE } = await import("@/modules/auth");
const { resolveTenant } = await import("@/modules/tenants/resolution");
const { POST } = await import("@/app/api/municipalities/route");
const { PATCH } = await import("@/app/api/municipalities/[id]/route");
const { POST: ARCHIVE } = await import("@/app/api/municipalities/[id]/archive/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "5f2504e0-4f89-41d3-9a0c-0305e82c3355";
const PLATFORM_HOST = "localhost:3000";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const HOSTNAME_CONFIG = { platformHostnames: ["localhost:3000"], rootDomain: "localhost:3000" };
const BACOOR_HOSTNAME = "bacoor.localhost";

const BACOOR = {
  name: "City of Bacoor",
  province: "Cavite",
  region: "Region IV-A (CALABARZON)",
  psgcCode: "0421910000",
};

type MunicipalityData = {
  id: string;
  name: string;
  province: string;
  region: string;
  status: "PROVISIONING" | "ACTIVE" | "ARCHIVED";
  clerkOrgId: string | null;
  psgcCode: string | null;
};

type MunicipalityBody = { data: MunicipalityData };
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

/** The one municipality every case here acts on: created the way one really is. */
async function createBacoor(): Promise<MunicipalityData> {
  const response = await POST(
    new Request(`http://${PLATFORM_HOST}/api/municipalities`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(BACOOR),
    }),
  );

  return ((await response.json()) as MunicipalityBody).data;
}

const edit = (id: string, patch: unknown) =>
  PATCH(
    new Request(`http://${PLATFORM_HOST}/api/municipalities/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }),
    { params: Promise.resolve({ id }) } as RouteContext<"/api/municipalities/[id]">,
  );

const archive = (id: string) =>
  ARCHIVE(
    new Request(`http://${PLATFORM_HOST}/api/municipalities/${id}/archive`, { method: "POST" }),
    { params: Promise.resolve({ id }) } as RouteContext<"/api/municipalities/[id]/archive">,
  );

const auditRowsFor = (id: string) =>
  db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.entityId, id))
    .orderBy(auditLogs.createdAt, auditLogs.id);

const municipalityRow = async (id: string) => {
  const [row] = await db.select().from(municipalities).where(eq(municipalities.id, id));

  return row;
};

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
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

describe("editing a municipality's details (§57)", () => {
  it("persists every field §57 lets a super administrator correct", async () => {
    asSuperAdmin();

    const bacoor = await createBacoor();
    const corrected = {
      name: "City of Bacoor, Cavite",
      province: "Cavite Province",
      region: "Region IV-A",
      psgcCode: "042191000",
    };

    const response = await edit(bacoor.id, corrected);
    const { data } = (await response.json()) as MunicipalityBody;

    expect(response.status).toBe(200);
    expect(data).toMatchObject({ id: bacoor.id, ...corrected });
    expect(await municipalityRow(bacoor.id)).toMatchObject(corrected);
  });

  it("leaves the fields the patch did not name alone", async () => {
    asSuperAdmin();

    const bacoor = await createBacoor();

    await edit(bacoor.id, { name: "City of Bacoor, Cavite" });

    expect(await municipalityRow(bacoor.id)).toMatchObject({
      name: "City of Bacoor, Cavite",
      province: BACOOR.province,
      region: BACOOR.region,
      psgcCode: BACOOR.psgcCode,
    });
  });

  it("cannot move the state machine ADR-0005 owns", async () => {
    asSuperAdmin();

    const bacoor = await createBacoor();

    const { data } = (await (
      await edit(bacoor.id, {
        name: "City of Bacoor, Cavite",
        status: "PROVISIONING",
        clerkOrgId: "org_smuggled",
      })
    ).json()) as MunicipalityBody;

    expect(data).toMatchObject({ status: "ACTIVE", clerkOrgId: bacoor.clerkOrgId });
  });

  it("audits only the keys that actually changed (§46)", async () => {
    asSuperAdmin();

    const bacoor = await createBacoor();

    // `province` is sent unchanged on purpose: a field the administrator
    // retyped identically is not a change, and must not appear in the trail.
    await edit(bacoor.id, { name: "City of Bacoor, Cavite", province: BACOOR.province });

    const events = await auditRowsFor(bacoor.id);
    const updated = events.at(-1);

    expect(events.map((event) => event.action)).toEqual([
      "municipality.created",
      "municipality.activated",
      "municipality.updated",
    ]);
    expect(updated).toMatchObject({
      entityType: "municipality",
      // A platform-level event belongs to no tenant; the municipality it
      // happened to is named by `entityId`.
      municipalityId: null,
      actorRole: SUPER_ADMIN_ROLE,
      correlationId: CORRELATION_ID,
      ipAddress: "203.0.113.7",
      userAgent: "vitest",
    });
    expect(updated!.changedFields).toEqual(["name"]);
    expect(updated!.previousValues).toEqual({ name: BACOOR.name });
    expect(updated!.newValues).toEqual({ name: "City of Bacoor, Cavite" });
  });

  it("refuses a patch that names no field at all", async () => {
    asSuperAdmin();

    const bacoor = await createBacoor();
    const response = await edit(bacoor.id, {});

    expect(response.status).toBe(422);
    expect(((await response.json()) as ErrorBody).error.code).toBe("VALIDATION_FAILED");
    expect((await auditRowsFor(bacoor.id)).map((event) => event.action)).toEqual([
      "municipality.created",
      "municipality.activated",
    ]);
  });

  it("reports a PSGC code another municipality already holds as a conflict", async () => {
    asSuperAdmin();

    const bacoor = await createBacoor();
    const response = await edit(bacoor.id, { psgcCode: "0484822000" });

    expect(response.status).toBe(409);
    expect(((await response.json()) as ErrorBody).error.code).toBe("CONFLICT");
    // The refused edit left neither the row nor the trail changed
    // (CODING_STANDARDS 4.2).
    expect(await municipalityRow(bacoor.id)).toMatchObject({ psgcCode: BACOOR.psgcCode });
    expect((await auditRowsFor(bacoor.id)).map((event) => event.action)).toEqual([
      "municipality.created",
      "municipality.activated",
    ]);
  });

  it("answers an id that names nothing the way it answers anything else it cannot reach", async () => {
    asSuperAdmin();

    const response = await edit("0195a1b2-c3d4-7abc-8def-0123456789ab", { name: "Nowhere" });

    expect(response.status).toBe(404);
  });

  it("refuses to edit an archived municipality, however the caller reaches the route", async () => {
    asSuperAdmin();

    const bacoor = await createBacoor();

    await archive(bacoor.id);

    // The table hides the button, and the handler is what enforces it (§63,
    // CODING_STANDARDS 1.6).
    const response = await edit(bacoor.id, { name: "Reopened by the back door" });

    expect(response.status).toBe(409);
    expect(((await response.json()) as ErrorBody).error.code).toBe("CONFLICT");
    expect(await municipalityRow(bacoor.id)).toMatchObject({ name: BACOOR.name });
    expect(
      (await auditRowsFor(bacoor.id)).some((event) => event.action === "municipality.updated"),
    ).toBe(false);
  });
});

describe("archiving a municipality (§21.4, CODING_STANDARDS 4.5)", () => {
  it("moves the row to ARCHIVED without deleting it", async () => {
    asSuperAdmin();

    const bacoor = await createBacoor();
    const response = await archive(bacoor.id);
    const { data } = (await response.json()) as MunicipalityBody;

    expect(response.status).toBe(200);
    expect(data).toMatchObject({ id: bacoor.id, status: "ARCHIVED" });
    expect(await municipalityRow(bacoor.id)).toMatchObject({
      status: "ARCHIVED",
      name: BACOOR.name,
      province: BACOOR.province,
      region: BACOOR.region,
      psgcCode: BACOOR.psgcCode,
      // The organization outlives the archive: identity is independent of the
      // municipality's state (§57), and a withdrawn tenant still has to be
      // readable.
      clerkOrgId: bacoor.clerkOrgId,
    });
  });

  it("deletes no rows anywhere and preserves the history already written", async () => {
    asSuperAdmin();

    const bacoor = await createBacoor();

    await db.insert(municipalityDomains).values({
      municipalityId: bacoor.id,
      hostname: BACOOR_HOSTNAME,
      domainType: "PLATFORM_SUBDOMAIN",
      isPrimary: true,
      isVerified: true,
      isActive: true,
      // `status` has no column default (#137); a verified, serving row is ACTIVE.
      status: "ACTIVE",
    });

    const municipalitiesBefore = await db.select().from(municipalities);
    const domainsBefore = await db.select().from(municipalityDomains);
    const auditBefore = await auditRowsFor(bacoor.id);

    await archive(bacoor.id);

    expect(await db.select().from(municipalities)).toHaveLength(municipalitiesBefore.length);
    expect(await db.select().from(municipalityDomains)).toHaveLength(domainsBefore.length);

    // The trail is appended to, never rewritten (CODING_STANDARDS 4.6).
    const auditAfter = await auditRowsFor(bacoor.id);

    expect(auditAfter.slice(0, auditBefore.length)).toEqual(auditBefore);
    expect(auditAfter).toHaveLength(auditBefore.length + 1);
  });

  it("stops the hostname resolving as a live tenant", async () => {
    asSuperAdmin();

    const bacoor = await createBacoor();

    await db.insert(municipalityDomains).values({
      municipalityId: bacoor.id,
      hostname: BACOOR_HOSTNAME,
      domainType: "PLATFORM_SUBDOMAIN",
      isPrimary: true,
      isVerified: true,
      isActive: true,
      // `status` has no column default (#137); a verified, serving row is ACTIVE.
      status: "ACTIVE",
    });

    // Active, verified and primary — the hostname served the tenant a moment
    // ago, which is what makes the archive the thing that changed.
    expect(await resolveTenant(db, `${BACOOR_HOSTNAME}:3000`, HOSTNAME_CONFIG)).toMatchObject({
      kind: "TENANT",
      tenant: { municipalityId: bacoor.id },
    });

    await archive(bacoor.id);

    expect(await resolveTenant(db, `${BACOOR_HOSTNAME}:3000`, HOSTNAME_CONFIG)).toEqual({
      kind: "NO_TENANT",
      reason: "UNKNOWN_HOSTNAME",
      hostname: BACOOR_HOSTNAME,
    });
  });

  it("audits the one field that moved, and nothing else (§46)", async () => {
    asSuperAdmin();

    const bacoor = await createBacoor();

    await archive(bacoor.id);

    const archived = (await auditRowsFor(bacoor.id)).at(-1);

    expect(archived).toMatchObject({
      action: "municipality.archived",
      entityType: "municipality",
      entityId: bacoor.id,
      municipalityId: null,
      actorRole: SUPER_ADMIN_ROLE,
      correlationId: CORRELATION_ID,
    });
    expect(archived!.changedFields).toEqual(["status"]);
    expect(archived!.previousValues).toEqual({ status: "ACTIVE" });
    expect(archived!.newValues).toEqual({ status: "ARCHIVED" });
  });

  it("withdraws a municipality stuck in PROVISIONING too (ADR-0005)", async () => {
    asSuperAdmin();

    const bacoor = await createBacoor();

    // Back to the state a Clerk outage leaves behind: unfinished, and until now
    // reachable only by a retry that may keep failing.
    await db
      .update(municipalities)
      .set({ status: "PROVISIONING", clerkOrgId: null })
      .where(eq(municipalities.id, bacoor.id));

    const response = await archive(bacoor.id);
    const { data } = (await response.json()) as MunicipalityBody;

    expect(response.status).toBe(200);
    expect(data.status).toBe("ARCHIVED");

    const archived = (await auditRowsFor(bacoor.id)).at(-1);

    expect(archived!.previousValues).toEqual({ status: "PROVISIONING" });
    expect(archived!.newValues).toEqual({ status: "ARCHIVED" });
  });

  it("refuses to archive the same municipality twice", async () => {
    asSuperAdmin();

    const bacoor = await createBacoor();

    await archive(bacoor.id);

    const response = await archive(bacoor.id);

    expect(response.status).toBe(409);
    expect(((await response.json()) as ErrorBody).error.code).toBe("CONFLICT");
    // One archive, one audit row for it.
    const archives = (await auditRowsFor(bacoor.id)).filter(
      (event) => event.action === "municipality.archived",
    );

    expect(archives).toHaveLength(1);
  });

  it("answers an id that names nothing the way it answers anything else it cannot reach", async () => {
    asSuperAdmin();

    expect((await archive("0195a1b2-c3d4-7abc-8def-0123456789ab")).status).toBe(404);
  });
});

describe("who may reach either operation (§21.4, CODING_STANDARDS 8.2)", () => {
  /** A municipality to act on, created before the actor stops being a super admin. */
  async function bacoorThenSignOutOfThePlatform(): Promise<MunicipalityData> {
    asSuperAdmin();

    const bacoor = await createBacoor();

    beginRequest(SAN_ROQUE_HOST);
    signIn({
      userId: "user_2admin",
      orgId: "org_2sanroque",
      orgRole: "org:municipal_admin",
      orgPermissions: ["org:audit:read", "org:branding:update", "org:feature_flag:update"],
    });
    clerk.publicMetadata = {};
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

    return bacoor;
  }

  it("refuses an organization member's edit however privileged, and writes nothing", async () => {
    const bacoor = await bacoorThenSignOutOfThePlatform();

    const response = await edit(bacoor.id, { name: "Not their municipality" });

    expect(response.status).toBe(403);
    expect(((await response.json()) as ErrorBody).error.code).toBe("FORBIDDEN");
    expect(await municipalityRow(bacoor.id)).toMatchObject({ name: BACOOR.name });
    expect((await auditRowsFor(bacoor.id)).map((event) => event.action)).toEqual([
      "municipality.created",
      "municipality.activated",
    ]);
  });

  it("refuses an organization member's archive however privileged, and writes nothing", async () => {
    const bacoor = await bacoorThenSignOutOfThePlatform();

    const response = await archive(bacoor.id);

    expect(response.status).toBe(403);
    expect(((await response.json()) as ErrorBody).error.code).toBe("FORBIDDEN");
    expect(await municipalityRow(bacoor.id)).toMatchObject({ status: "ACTIVE" });
    expect((await auditRowsFor(bacoor.id)).map((event) => event.action)).toEqual([
      "municipality.created",
      "municipality.activated",
    ]);
  });

  it("refuses a signed-in user with no platform grant on the platform's own hostname", async () => {
    asSuperAdmin();

    const bacoor = await createBacoor();

    beginRequest(PLATFORM_HOST);
    signIn({ userId: "user_2nobody" });
    clerk.publicMetadata = {};

    expect((await edit(bacoor.id, { name: "Nobody's" })).status).toBe(403);
    expect((await archive(bacoor.id)).status).toBe(403);
  });

  it("refuses an unauthenticated request before anything else", async () => {
    asSuperAdmin();

    const bacoor = await createBacoor();

    beginRequest(PLATFORM_HOST);
    clerk.session = {
      userId: null,
      orgId: undefined,
      orgRole: undefined,
      orgPermissions: undefined,
    };

    const response = await edit(bacoor.id, { name: "Nobody's" });

    expect(response.status).toBe(401);
    expect(((await response.json()) as ErrorBody).error.code).toBe("UNAUTHENTICATED");
    expect((await archive(bacoor.id)).status).toBe(401);
  });
});
