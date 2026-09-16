import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { auditLogs, municipalities, municipalityDomains, systemSettings } from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

/**
 * Ticket #31 end to end (PRD §8.2, §12, §57): a super administrator assigns a
 * platform subdomain, and the hostname serves that municipality from then on.
 *
 * It runs against the local Postgres through the real route handler, so the
 * §62 pipeline, `platformRoute`'s §21.4 check, the transaction the audit row
 * shares with its mutation (§84) and the error contract (§85) are the
 * production ones. Clerk is faked at the SDK boundary (§16.1), the same shape
 * `municipality-provisioning.test.ts` uses, because nothing in this operation
 * touches the second system.
 *
 * That the hostname then resolves is asserted through `resolveTenant` — the
 * reader every request goes through (§13) — rather than by re-reading the row
 * this test just wrote, which would only prove the insert happened.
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
  }),
}));

const { db, closeClient, transactionalDb } = await import("@/db/client");
const { seed } = await import("@/db/seed");
const { PLATFORM_ROLE_METADATA_KEY, SUPER_ADMIN_ROLE } = await import("@/modules/auth");
const { resolveTenant } = await import("@/modules/tenants/resolution");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { GET: LIST } = await import("@/app/api/municipalities/route");
const { POST: ASSIGN } = await import("@/app/api/municipalities/[id]/domains/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "8c7a2f16-3d5e-4a7b-9c1d-2e3f4a5b6c7d";
const PLATFORM_HOST = "localhost:3000";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const HOSTNAME_CONFIG = { platformHostnames: ["localhost:3000"], rootDomain: "localhost:3000" };

/** The two seeded demo tenants, by the PSGC code the seed re-recognizes them by. */
const SAN_ROQUE_PSGC = "0484822000";
const EXAMPLE_CITY_PSGC = "0410510000";

type DomainBody = {
  data: {
    id: string;
    municipalityId: string;
    hostname: string;
    domainType: "PLATFORM_SUBDOMAIN" | "CUSTOM_DOMAIN";
    isPrimary: boolean;
    isVerified: boolean;
    isActive: boolean;
    verifiedAt: string | null;
  };
};

type ListBody = {
  data: {
    municipalities: { id: string; name: string }[];
    domains: DomainBody["data"][];
  };
};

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

const assign = (municipalityId: string, body: unknown) =>
  ASSIGN(
    new Request(`http://${PLATFORM_HOST}/api/municipalities/${municipalityId}/domains`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id: municipalityId }) } as RouteContext<"/api/municipalities/[id]/domains">,
  );

/** The register read as one actually arrives: carrying ADR-0004's scope key. */
const listRequest = async () => {
  const url = new URL(`http://${PLATFORM_HOST}/api/municipalities`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return new Request(url);
};

async function municipalityId(psgcCode: string): Promise<string> {
  const [row] = await db
    .select({ id: municipalities.id })
    .from(municipalities)
    .where(eq(municipalities.psgcCode, psgcCode));

  return row!.id;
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

  // The seed gives both demo tenants a hostname already; this ticket's subject
  // is assigning one, so the map starts empty and each case says what is on it.
  await db.delete(municipalityDomains);

  clerk.session = { userId: null, orgId: undefined, orgRole: undefined, orgPermissions: undefined };
  clerk.publicMetadata = {};
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

describe("a super administrator assigning a platform subdomain (§8.2, §12)", () => {
  it("makes the hostname serve that municipality straight away", async () => {
    asSuperAdmin();

    const id = await municipalityId(SAN_ROQUE_PSGC);
    const response = await assign(id, { hostname: "sanroque.localhost" });
    const { data } = (await response.json()) as DomainBody;

    expect(response.status).toBe(201);
    expect(data).toMatchObject({
      municipalityId: id,
      hostname: "sanroque.localhost",
      domainType: "PLATFORM_SUBDOMAIN",
      // Nothing verified it, and nothing has to: the platform answers for its
      // own root domain (§11). Phase 11 owns custom-domain verification.
      isVerified: true,
      isActive: true,
      // The municipality's first hostname is its canonical one (§12).
      isPrimary: true,
    });
    // Verified, but with no verification moment to record: nothing checked
    // anything in this phase, and Phase 11 writes the two together (§8.3).
    expect(data.verifiedAt).toBeNull();

    const resolution = await resolveTenant(db, SAN_ROQUE_HOST, HOSTNAME_CONFIG);

    expect(resolution).toMatchObject({
      kind: "TENANT",
      tenant: { municipalityId: id, hostname: "sanroque.localhost" },
    });
  });

  it("stores the normalized hostname, whatever spelling it arrived in", async () => {
    asSuperAdmin();

    const id = await municipalityId(SAN_ROQUE_PSGC);
    const { data } = (await (
      await assign(id, { hostname: "  SanRoque.Localhost:3000  " })
    ).json()) as DomainBody;

    expect(data.hostname).toBe("sanroque.localhost");

    const [row] = await db
      .select()
      .from(municipalityDomains)
      .where(eq(municipalityDomains.municipalityId, id));

    expect(row).toMatchObject({ hostname: "sanroque.localhost" });
  });

  it("refuses a second spelling of a hostname it already holds", async () => {
    asSuperAdmin();

    const id = await municipalityId(SAN_ROQUE_PSGC);

    expect((await assign(id, { hostname: "sanroque.localhost" })).status).toBe(201);

    const response = await assign(id, { hostname: "SANROQUE.localhost:3000" });

    expect(response.status).toBe(409);
    expect(await db.select().from(municipalityDomains)).toHaveLength(1);
  });

  it("leaves a second hostname non-primary, so the canonical URL stays one", async () => {
    asSuperAdmin();

    const id = await municipalityId(SAN_ROQUE_PSGC);

    await assign(id, { hostname: "sanroque.localhost" });
    const { data } = (await (
      await assign(id, { hostname: "san-roque.localhost" })
    ).json()) as DomainBody;

    expect(data).toMatchObject({ hostname: "san-roque.localhost", isPrimary: false });

    // Both serve the municipality; only one is its canonical name.
    const resolution = await resolveTenant(db, "san-roque.localhost:3000", HOSTNAME_CONFIG);
    expect(resolution).toMatchObject({ kind: "TENANT", tenant: { municipalityId: id } });
  });

  it("lists the hostname beside its municipality on the register (§57)", async () => {
    asSuperAdmin();

    const id = await municipalityId(SAN_ROQUE_PSGC);
    await assign(id, { hostname: "sanroque.localhost" });

    const { data } = (await (await LIST(await listRequest())).json()) as ListBody;

    expect(data.domains).toHaveLength(1);
    expect(data.domains[0]).toMatchObject({
      municipalityId: id,
      hostname: "sanroque.localhost",
    });
    // Every municipality is still listed, including the one with no hostname:
    // that is the row an administrator came here to give one to.
    expect(data.municipalities.length).toBeGreaterThan(1);
  });

  it("writes the audit row §46 asks for: actor, values and correlation id", async () => {
    asSuperAdmin();

    const id = await municipalityId(SAN_ROQUE_PSGC);
    const { data } = (await (
      await assign(id, { hostname: "sanroque.localhost" })
    ).json()) as DomainBody;

    const [event] = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.entityId, data.id));

    expect(event).toMatchObject({
      entityType: "municipality_domain",
      action: "municipality_domain.assigned",
      // The event happened to an existing tenant, so it belongs to that
      // municipality's trail — unlike creating one, which belongs to no tenant.
      municipalityId: id,
      actorRole: SUPER_ADMIN_ROLE,
      correlationId: CORRELATION_ID,
      ipAddress: "203.0.113.7",
      userAgent: "vitest",
    });
    expect(event!.newValues).toMatchObject({
      municipalityId: id,
      // The normalized hostname, which is what now serves the municipality.
      hostname: "sanroque.localhost",
      domainType: "PLATFORM_SUBDOMAIN",
      isPrimary: true,
      isVerified: true,
      isActive: true,
    });
  });
});

describe("a hostname another municipality holds (§12's UNIQUE(hostname))", () => {
  it("is refused, and the refusal names nobody", async () => {
    asSuperAdmin();

    const holder = await municipalityId(SAN_ROQUE_PSGC);
    const claimant = await municipalityId(EXAMPLE_CITY_PSGC);

    await assign(holder, { hostname: "sanroque.localhost" });

    const response = await assign(claimant, { hostname: "SanRoque.localhost" });
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(409);
    expect(body.error.code).toBe("CONFLICT");

    // Nothing in the answer says who holds it — not the municipality's name,
    // its id, or the hostname itself (CODING_STANDARDS 7.2, §15, §79).
    const disclosed = JSON.stringify(body);
    expect(disclosed).not.toContain("San Roque");
    expect(disclosed).not.toContain(holder);
    expect(disclosed).not.toContain("sanroque");
    expect(body.error.correlationId).toBe(CORRELATION_ID);
  });

  it("does not steal it: the hostname still serves the municipality that had it", async () => {
    asSuperAdmin();

    const holder = await municipalityId(SAN_ROQUE_PSGC);
    const claimant = await municipalityId(EXAMPLE_CITY_PSGC);

    await assign(holder, { hostname: "sanroque.localhost" });
    await assign(claimant, { hostname: "sanroque.localhost" });

    const resolution = await resolveTenant(db, SAN_ROQUE_HOST, HOSTNAME_CONFIG);

    expect(resolution).toMatchObject({ kind: "TENANT", tenant: { municipalityId: holder } });
    expect(await db.select().from(municipalityDomains)).toHaveLength(1);
  });

  it("audits nothing for the refused attempt (CODING_STANDARDS 4.2)", async () => {
    asSuperAdmin();

    const holder = await municipalityId(SAN_ROQUE_PSGC);
    const claimant = await municipalityId(EXAMPLE_CITY_PSGC);

    await assign(holder, { hostname: "sanroque.localhost" });
    await assign(claimant, { hostname: "sanroque.localhost" });

    const events = await db
      .select()
      .from(auditLogs)
      .where(eq(auditLogs.action, "municipality_domain.assigned"));

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ municipalityId: holder });
  });
});

describe("the contract at the boundary (§62, CODING_STANDARDS 2.4)", () => {
  it.each([
    ["the platform's own hostname (§8.1)", "localhost:3000"],
    ["a reserved slug", "admin.localhost"],
    ["a municipality's own domain, which Phase 11 verifies (§8.3)", "mis.sanroque.gov.ph"],
    ["a value that is no hostname at all", "http://sanroque.localhost"],
  ])("refuses %s, and writes nothing", async (_case, hostname) => {
    asSuperAdmin();

    const id = await municipalityId(SAN_ROQUE_PSGC);
    const response = await assign(id, { hostname });

    expect(response.status).toBe(422);
    expect(((await response.json()) as ErrorBody).error.code).toBe("VALIDATION_FAILED");
    expect(await db.select().from(municipalityDomains)).toHaveLength(0);
  });

  it("refuses a body with no hostname in it", async () => {
    asSuperAdmin();

    const id = await municipalityId(SAN_ROQUE_PSGC);

    expect((await assign(id, {})).status).toBe(422);
  });

  it("answers a municipality id that names nothing the way it answers anything else it cannot reach", async () => {
    asSuperAdmin();

    const response = await assign("0195a1b2-c3d4-7abc-8def-0123456789ab", {
      hostname: "nowhere.localhost",
    });

    expect(response.status).toBe(404);
    expect(await db.select().from(municipalityDomains)).toHaveLength(0);
  });

  it.each(["PROVISIONING", "ARCHIVED"] as const)(
    "refuses a %s municipality, which no hostname could serve",
    async (status) => {
      asSuperAdmin();

      const id = await municipalityId(SAN_ROQUE_PSGC);
      await db.update(municipalities).set({ status }).where(eq(municipalities.id, id));

      const response = await assign(id, { hostname: "sanroque.localhost" });

      expect(response.status).toBe(409);
      expect(((await response.json()) as ErrorBody).error.code).toBe("CONFLICT");
      expect(await db.select().from(municipalityDomains)).toHaveLength(0);
      expect(await db.select().from(auditLogs)).toHaveLength(0);
    },
  );

  it("answers an id that is not a UUID as a validation failure, not a 500", async () => {
    asSuperAdmin();

    expect((await assign("not-a-uuid", { hostname: "nowhere.localhost" })).status).toBe(422);
  });
});

describe("who may reach the operation (§21.4, CODING_STANDARDS 8.2)", () => {
  it("refuses an organization member however privileged, and writes nothing", async () => {
    const id = await municipalityId(SAN_ROQUE_PSGC);

    beginRequest(SAN_ROQUE_HOST);
    signIn({
      userId: "user_2admin",
      orgId: "org_2sanroque",
      orgRole: "org:municipal_admin",
      orgPermissions: ["org:domain:create", "org:domain:update", "org:branding:update"],
    });
    await db
      .update(municipalities)
      .set({ clerkOrgId: "org_2sanroque" })
      .where(eq(municipalities.id, id));

    // The mirror row behind the membership Clerk asserts: without one, session
    // resolution refuses before §21.4's platform check is reached, and this
    // case is about the platform check (§16.2, #59).
    await mirrorMembership(db, {
      clerkOrgId: "org_2sanroque",
      clerkUserId: "user_2admin",
      role: "org:municipal_admin",
    });
    // The tenant the request is served as, so the session reconciles (§20) and
    // the refusal below is §21.4's rather than a hostname that resolved to
    // nothing.
    await db.insert(municipalityDomains).values({
      municipalityId: id,
      hostname: "sanroque.localhost",
      domainType: "PLATFORM_SUBDOMAIN",
      isPrimary: true,
      isVerified: true,
      isActive: true,
      // `status` has no column default (#137); a verified, serving row is ACTIVE.
      status: "ACTIVE",
    });

    const response = await assign(id, { hostname: "other.localhost" });

    expect(response.status).toBe(403);
    expect(((await response.json()) as ErrorBody).error.code).toBe("FORBIDDEN");
    expect(await db.select().from(municipalityDomains)).toHaveLength(1);
    expect(await db.select().from(auditLogs)).toHaveLength(0);
  });

  it("refuses a signed-in user with no platform grant on the platform's own hostname", async () => {
    beginRequest(PLATFORM_HOST);
    signIn({ userId: "user_2nobody" });

    const id = await municipalityId(SAN_ROQUE_PSGC);

    expect((await assign(id, { hostname: "sanroque.localhost" })).status).toBe(403);
    expect(await db.select().from(municipalityDomains)).toHaveLength(0);
  });

  it("refuses an unauthenticated request before anything else", async () => {
    beginRequest(PLATFORM_HOST);

    const id = await municipalityId(SAN_ROQUE_PSGC);
    const response = await assign(id, { hostname: "sanroque.localhost" });

    expect(response.status).toBe(401);
    expect(((await response.json()) as ErrorBody).error.code).toBe("UNAUTHENTICATED");
  });
});
