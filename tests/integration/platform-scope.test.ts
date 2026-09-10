import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { SchemaDatabase } from "@/db/client";
import type { PlatformContext } from "@/lib/api/platform-route";
import { auditLogs, municipalities, systemSettings, users } from "@/db/schema";
import { ERROR_MESSAGES } from "@/lib/errors/codes";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

/**
 * Platform scope at the route-handler seam (PRD §21.4, ticket #27).
 *
 * The approval and the denial are both here, as the ticket asks, and the
 * denials outnumber the approval because CODING_STANDARDS 8.2 does not accept
 * an approval-only test of an authorization rule. It runs against the local
 * Postgres with the two seeded municipalities, so "an organization member" is
 * a member of a real second tenant.
 *
 * Clerk is the one thing faked, at the SDK boundary (§16.1) — the same shape
 * `session-resolution.test.ts` uses. Everything else is production code: the
 * hostname lookup, session resolution, `platformRoute`, the error contract.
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
  calls: { auth: 0, getUser: 0, membershipList: 0 },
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
  auth: async () => {
    clerk.calls.auth += 1;

    return clerk.session;
  },
  clerkClient: async () => ({
    users: {
      getUser: async (userId: string) => {
        clerk.calls.getUser += 1;

        // The metadata is read at call time, so a test that changes it
        // mid-request changes what the next read sees.
        return { id: userId, publicMetadata: clerk.publicMetadata };
      },
      getOrganizationMembershipList: async () => {
        clerk.calls.membershipList += 1;

        return { data: clerk.memberships, totalCount: clerk.memberships.length };
      },
    },
  }),
}));

const { db: appDb, closeClient } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { apiSuccess } = await import("@/lib/api/response");
const { platformRoute } = await import("@/lib/api/platform-route");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { PLATFORM_ROLE_METADATA_KEY, SUPER_ADMIN_ROLE } = await import("@/modules/auth");
const { mirrorMembership } = await import("../helpers/mirror");

const db: SchemaDatabase = appDb;

const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";

const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
/** The platform's own hostname: no tenant, and no organization required (§8.1, §20.2). */
const PLATFORM_HOST = "localhost:3000";

/** Every §21.3 permission at once — the most privileged organization member there can be. */
const EVERY_ORGANIZATION_PERMISSION = [
  "org:resident:read",
  "org:resident:create",
  "org:resident:update",
  "org:resident:archive",
  "org:resident:restore",
  "org:barangay:read",
  "org:barangay:create",
  "org:barangay:update",
  "org:user:read",
  "org:user:invite",
  "org:user:update",
  "org:user:deactivate",
  "org:audit:read",
  "org:report:read",
  "org:report:export",
  "org:branding:read",
  "org:branding:update",
  "org:domain:read",
  "org:domain:create",
  "org:domain:verify",
  "org:domain:update",
  "org:domain:remove",
  "org:duplicate:read",
  "org:duplicate:review",
  "org:duplicate:merge",
  "org:feature_flag:read",
  "org:feature_flag:update",
];

/** The contexts the handler was reached with. Empty is the proof it was not. */
let reached: PlatformContext[] = [];

/**
 * A platform-scoped route, built the only way one is built. The permission is
 * `platform.feature_flag.update` because §21.3 has a same-named organization
 * permission — `org:feature_flag:update` — which is the pair §21.4's last
 * sentence is about.
 */
const GET = platformRoute("platform.feature_flag.update", async (context) => {
  reached.push(context);

  return apiSuccess({
    municipalityId: context.municipalityId,
    organizationId: context.organizationId,
    platformPermission: context.platformPermission,
    correlationId: context.correlationId,
  });
});

let sanRoqueId = "";
let exampleCityId = "";

/** Starts a fresh request on `host`, carrying no session token of any kind. */
function beginRequest(host: string): void {
  request.scope = {};
  request.headers = new Headers({
    host,
    [CORRELATION_HEADER]: CORRELATION_ID,
    "user-agent": "vitest",
    "x-forwarded-for": "203.0.113.7, 10.0.0.1",
  });
}

/**
 * The Clerk session, and the mirror row behind any organization it names.
 *
 * §21.1's grant is user metadata and needs no membership, so a platform-only
 * actor has no mirror row and needs none (§20.2). An actor whose session names
 * an organization gets one, because a *tenant* request without it is refused
 * before the platform check this file is about is ever reached
 * (`NOT_MIRRORED`).
 */
async function signIn(session: {
  userId: string;
  orgId?: string;
  orgRole?: string;
  orgPermissions?: string[];
  status?: "ACTIVE" | "INACTIVE";
}): Promise<void> {
  clerk.session = {
    userId: session.userId,
    orgId: session.orgId,
    orgRole: session.orgRole,
    orgPermissions: session.orgPermissions,
  };

  if (session.orgId) {
    await mirrorMembership(db, {
      municipalityId: session.orgId === SAN_ROQUE_ORG ? sanRoqueId : exampleCityId,
      clerkOrgId: session.orgId,
      clerkUserId: session.userId,
      role: session.orgRole ?? "org:municipal_employee",
      status: session.status ?? "ACTIVE",
    });
  }
}

/** Grants the §21.1 platform role in Clerk user metadata. */
function grantSuperAdmin(): void {
  clerk.publicMetadata = { ...clerk.publicMetadata, [PLATFORM_ROLE_METADATA_KEY]: SUPER_ADMIN_ROLE };
}

/**
 * A read as one arrives: with ADR-0004's scope key, appended from the same
 * resolved context `serverApiFetch` reads it from. A platform read is keyed
 * too — its identity is "no tenant, no role, no scope", which is a scope of its
 * own and not a tenant read's twin. A request that resolved to no actor has no
 * key to carry, and the refusal comes before the key is looked at.
 */
const get = async () => {
  const url = new URL(`http://${request.headers.get("host")}/api/platform/probe`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return GET(new Request(url));
};

type ErrorBody = { error: { code: string; message: string; correlationId: string } };

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings} cascade`,
  );
  await seed(db);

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
});

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});

  reached = [];
  clerk.session = { userId: null, orgId: undefined, orgRole: undefined, orgPermissions: undefined };
  clerk.publicMetadata = {};
  clerk.memberships = [];
  clerk.calls = { auth: 0, getUser: 0, membershipList: 0 };

  await db.delete(users);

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
  await closeClient(appDb);
});

describe("a super_admin on the platform domain (§20.2, §21.4)", () => {
  it("reaches a platform-scoped route with no active organization at all", async () => {
    beginRequest(PLATFORM_HOST);
    await signIn({ userId: "user_2super" });
    grantSuperAdmin();

    const response = await get();

    expect(response.status).toBe(200);
    expect(reached).toHaveLength(1);
    expect(reached[0]).toMatchObject({
      municipalityId: null,
      organizationId: null,
      platformPermission: "platform.feature_flag.update",
      clerkUserId: "user_2super",
      correlationId: CORRELATION_ID,
    });
  });

  it("is handed no organization permissions and no scope to act on", async () => {
    beginRequest(PLATFORM_HOST);
    await signIn({ userId: "user_2super" });
    grantSuperAdmin();

    await get();

    // Not merely empty: absent, so §21.4 holds at compile time too — a
    // platform handler has no organization permission to consult.
    expect(reached[0]).not.toHaveProperty("permissions");
    expect(reached[0]).not.toHaveProperty("scope");
    expect(reached[0]).not.toHaveProperty("actorRole");
  });

  it("is refused on a tenant hostname, where the request is a tenant's (§20.2)", async () => {
    beginRequest(SAN_ROQUE_HOST);
    await signIn({
      userId: "user_2super",
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:municipal_admin",
      orgPermissions: EVERY_ORGANIZATION_PERMISSION,
    });
    grantSuperAdmin();

    const response = await get();

    // The grant is real; the request is being served inside a municipality,
    // and a platform-scoped operation is not one of those (§21.4).
    expect(response.status).toBe(403);
    expect(reached).toEqual([]);
  });
});

describe("an organization member", () => {
  /** The most privileged member of `organizationId` there can be, on its own hostname. */
  async function municipalAdminOf(organizationId: string, host: string): Promise<void> {
    beginRequest(host);
    await signIn({
      userId: "user_2admin",
      orgId: organizationId,
      orgRole: "org:municipal_admin",
      orgPermissions: EVERY_ORGANIZATION_PERMISSION,
    });
  }

  it("is refused however privileged it is inside its municipality (§21.4)", async () => {
    await municipalAdminOf(SAN_ROQUE_ORG, SAN_ROQUE_HOST);

    const response = await get();
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(403);
    expect(reached).toEqual([]);
    expect(body.error).toEqual({
      code: "FORBIDDEN",
      message: ERROR_MESSAGES.FORBIDDEN,
      correlationId: CORRELATION_ID,
    });
  });

  it("is refused identically whichever organization it is in", async () => {
    const answers: { status: number; body: string; headers: [string, string][] }[] = [];

    for (const [organizationId, host] of [
      [SAN_ROQUE_ORG, SAN_ROQUE_HOST],
      [EXAMPLE_CITY_ORG, EXAMPLE_CITY_HOST],
    ]) {
      await municipalAdminOf(organizationId!, host!);

      const response = await get();

      answers.push({
        status: response.status,
        body: await response.text(),
        headers: [...response.headers].sort(),
      });
    }

    // Nothing on the wire varies with the municipality, so the refusal cannot
    // be read as a statement about one (§15, CODING_STANDARDS 7.2).
    expect(answers[1]).toEqual(answers[0]);
    expect(reached).toEqual([]);
  });

  it("is refused on the platform domain too, where it carries no organization", async () => {
    beginRequest(PLATFORM_HOST);
    await signIn({
      userId: "user_2admin",
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:municipal_admin",
      orgPermissions: EVERY_ORGANIZATION_PERMISSION,
    });

    const response = await get();

    // Being on the platform's hostname is not the grant: §21.1 is verified
    // against Clerk, never inferred from the domain.
    expect(response.status).toBe(403);
    expect(reached).toEqual([]);
  });

  it("gains nothing from the same-named organization permission (§21.4)", async () => {
    beginRequest(PLATFORM_HOST);
    await signIn({
      userId: "user_2admin",
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:municipal_admin",
      // The nearest organization permission there is to this route's
      // `platform.feature_flag.update`, and it authorizes nothing here.
      orgPermissions: ["org:feature_flag:read", "org:feature_flag:update"],
    });

    expect((await get()).status).toBe(403);
    expect(reached).toEqual([]);
  });

  it("cannot promote itself with a metadata value of its own choosing", async () => {
    beginRequest(PLATFORM_HOST);
    await signIn({ userId: "user_2admin" });

    for (const value of [true, "SUPER_ADMIN", "org:super_admin", { role: "super_admin" }]) {
      clerk.publicMetadata = { [PLATFORM_ROLE_METADATA_KEY]: value };

      expect((await get()).status).toBe(403);
    }

    expect(reached).toEqual([]);
  });

  it("has its refusal logged with the reason the response withheld (§86)", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));

    await municipalAdminOf(SAN_ROQUE_ORG, SAN_ROQUE_HOST);
    await get();

    const logged = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(logged).toContainEqual(
      expect.objectContaining({
        refusalReason: "TENANT_SCOPED",
        correlationId: CORRELATION_ID,
        path: "/api/platform/probe",
      }),
    );
  });
});

describe("the grant itself (§21.1)", () => {
  it("is re-read from Clerk on every call, not carried from an earlier one", async () => {
    beginRequest(PLATFORM_HOST);
    await signIn({ userId: "user_2super" });
    grantSuperAdmin();

    expect((await get()).status).toBe(200);

    // Revoked in Clerk with nothing else changed: the same request scope, the
    // same session, the same resolved context — which is memoized, and would
    // have carried a cached answer with it.
    clerk.publicMetadata = {};

    expect((await get()).status).toBe(403);
    expect(reached).toHaveLength(1);
  });

  it("costs a Clerk read per platform call, on top of the once-per-request resolution", async () => {
    beginRequest(PLATFORM_HOST);
    await signIn({ userId: "user_2super" });
    grantSuperAdmin();

    await get();
    await get();

    // One `auth()` for the request (ADR-0002) — the status now comes from the
    // mirror, not from Clerk — and one grant read for each of the two calls,
    // which is the cost §21.1 asks for.
    expect(clerk.calls.auth).toBe(1);
    expect(clerk.calls.getUser).toBe(2);
  });

  it("does not survive the account being deactivated (§16.5)", async () => {
    beginRequest(PLATFORM_HOST);
    // A super administrator who is also a member of a municipality, closed out
    // there: the status is `users.status` now (§56.2), and it is checked before
    // the hostname, so it refuses the platform hostname too.
    await signIn({
      userId: "user_2super",
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:municipal_admin",
      status: "INACTIVE",
    });
    grantSuperAdmin();

    expect((await get()).status).toBe(403);
    expect(reached).toEqual([]);
  });
});

describe("an unauthenticated request to a platform route", () => {
  it("is refused as unauthenticated, before the grant is asked about", async () => {
    beginRequest(PLATFORM_HOST);

    const response = await get();
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(401);
    expect(body.error.code).toBe("UNAUTHENTICATED");
    expect(clerk.calls.getUser).toBe(0);
    expect(reached).toEqual([]);
  });
});
