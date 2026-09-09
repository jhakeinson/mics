import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { SchemaDatabase } from "@/db/client";
import { auditLogs, municipalities, systemSettings } from "@/db/schema";
import type { RequestContext } from "@/lib/auth/request-context";
import { scopeAllowsBarangay } from "@/lib/auth/scope";
import { ERROR_MESSAGES } from "@/lib/errors/codes";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

/**
 * Session resolution at the route-handler seam (PRD §20, ticket #26).
 *
 * Every case here is a *denial* except the two controls, because
 * CODING_STANDARDS 8.2 is explicit that an approval-only test does not cover an
 * authorization rule. It runs against the local Postgres with the two seeded
 * municipalities, so "you do not belong to this one" is a real second tenant
 * rather than a stub (§79, §80).
 *
 * Clerk is the one thing faked: there is no Clerk instance in the test
 * environment. Everything else — the hostname lookup, the reconciliation, the
 * refusal, the error contract — is the code that runs in production.
 */

const request = vi.hoisted(() => ({
  headers: new Headers(),
  scope: {} as object,
}));

/** The Clerk session, the user's metadata, and the memberships Clerk holds. */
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
    /** The request scope React's own `cache` memoizes inside — see `current-tenant.test.ts`. */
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

/**
 * The Clerk SDK, faked at the SDK boundary rather than at the token.
 *
 * That is the point of §16.1: claims are read through `auth()`, so a test
 * supplies claims without minting a token — and the request below carries no
 * token, no cookie and no `Authorization` header at all, which is only
 * possible because nothing in the resolution path parses one.
 */
vi.mock("@clerk/nextjs/server", () => ({
  auth: async () => {
    clerk.calls.auth += 1;

    return clerk.session;
  },
  clerkClient: async () => ({
    users: {
      getUser: async (userId: string) => {
        clerk.calls.getUser += 1;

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
const { apiRoute } = await import("@/lib/api/route");
const { apiSuccess } = await import("@/lib/api/response");
const { GET: diagnostics } = await import("@/app/api/diagnostics/route");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");

const db: SchemaDatabase = appDb;

const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";

const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
/** A hostname no domain row names, so the tenant lookup misses (§13). */
const UNKNOWN_HOST = "nowhere.localhost:3000";

const BARANGAY = "0192f0e1-4c2a-7f3b-8a11-000000000012";

/** The contexts the handler was reached with. Empty is the proof it was not. */
let reached: RequestContext[] = [];

/**
 * A route handler built the only way routes are built (`apiRoute`), so what is
 * under test is the seam a real endpoint sits on rather than a re-implementation
 * of it. It reports what the context carries; reaching it at all is the
 * observable difference between served and refused.
 */
const GET = apiRoute(async (context) => {
  reached.push(context);

  return apiSuccess({
    municipalityId: context.municipalityId,
    organizationId: context.organizationId,
    actorRole: context.actorRole,
    scope: context.scope?.kind ?? null,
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

/** The signed-in Clerk session for the request. */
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

/**
 * A read as one actually arrives: carrying ADR-0004's scope key, appended the
 * way `serverApiFetch` appends it, from the same resolved context. A request
 * that resolves to no actor has none to carry and needs none — the refusal
 * comes first, which is what the cases below are about.
 */
async function readUrl(path: string): Promise<URL> {
  const url = new URL(`http://${request.headers.get("host")}${path}`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return url;
}

const get = async () => GET(new Request(await readUrl("/api/probe")));

type ErrorBody = { error: { code: string; message: string; correlationId: string } };

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);

  // Seeded once rather than per test: the two municipalities are read-only
  // fixtures here, and the only row any test writes is `clerk_org_id`, which
  // `beforeEach` puts back.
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

  // The seed leaves `clerk_org_id` null, as its comment says: "a ticket that
  // needs a real organization attaches one to these rows". §20 needs one, and
  // one test deliberately takes San Roque's away again.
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

describe("a member of the hostname's municipality", () => {
  it("is served that municipality, with the role and permissions of its organization", async () => {
    beginRequest(SAN_ROQUE_HOST);
    signIn({
      userId: "user_2local",
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:municipal_employee",
      orgPermissions: ["org:resident:read"],
    });

    const response = await get();

    expect(response.status).toBe(200);
    expect(reached).toHaveLength(1);
    expect(reached[0]).toMatchObject({
      municipalityId: sanRoqueId,
      organizationId: SAN_ROQUE_ORG,
      actorRole: "org:municipal_employee",
      permissions: ["org:resident:read"],
      scope: { kind: "MUNICIPALITY" },
      clerkUserId: "user_2local",
      // The mirror is Phase 5 (§16.2), so an audit row names no `users` row.
      actorId: null,
      ipAddress: "203.0.113.7",
      userAgent: "vitest",
    });
  });

  it("reads its claims through the SDK, from a request carrying no token (§16.1)", async () => {
    beginRequest(SAN_ROQUE_HOST);
    signIn({ userId: "user_2local", orgId: SAN_ROQUE_ORG, orgRole: "org:municipal_admin" });

    await get();

    expect(clerk.calls.auth).toBeGreaterThan(0);
    // Nothing to parse: no cookie, no Authorization header, no token anywhere.
    expect(request.headers.get("cookie")).toBeNull();
    expect(request.headers.get("authorization")).toBeNull();
  });

  it("is resolved once per request however many callers ask (ADR-0002)", async () => {
    beginRequest(SAN_ROQUE_HOST);
    signIn({ userId: "user_2local", orgId: SAN_ROQUE_ORG, orgRole: "org:municipal_admin" });

    const [first, second] = await Promise.all([get(), get()]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    // One `auth()`, one status read, and the two handlers ran behind the same
    // context object — not two resolutions that happened to agree.
    expect(clerk.calls.auth).toBe(1);
    expect(clerk.calls.getUser).toBe(1);
    expect(reached[0]).toBe(reached[1]);
  });

  it("carries the request's correlation id rather than minting a second one (§86)", async () => {
    beginRequest(SAN_ROQUE_HOST);
    signIn({ userId: "user_2local", orgId: SAN_ROQUE_ORG, orgRole: "org:municipal_admin" });

    const response = await get();
    const body = (await response.json()) as { data: { correlationId: string } };

    expect(reached[0]?.correlationId).toBe(CORRELATION_ID);
    expect(body.data.correlationId).toBe(CORRELATION_ID);
    expect(response.headers.get(CORRELATION_HEADER)).toBe(CORRELATION_ID);
  });
});

describe("a multi-organization user (§20.1)", () => {
  /** Active in Example City, a member of both. */
  function transferredStaff(): void {
    signIn({
      userId: "user_2consultant",
      orgId: EXAMPLE_CITY_ORG,
      orgRole: "org:municipal_admin",
      orgPermissions: ["org:resident:read", "org:resident:update"],
    });
    clerk.memberships = [
      {
        organization: { id: EXAMPLE_CITY_ORG },
        role: "org:municipal_admin",
        permissions: ["org:resident:read", "org:resident:update"],
      },
      {
        organization: { id: SAN_ROQUE_ORG },
        role: "org:municipal_employee",
        permissions: ["org:resident:read"],
      },
    ];
  }

  it("is re-scoped to the hostname's municipality, not to the active organization", async () => {
    beginRequest(SAN_ROQUE_HOST);
    transferredStaff();

    const response = await get();

    expect(response.status).toBe(200);
    // The hostname won: the tenant, the organization, and the role and
    // permissions all come from the San Roque membership, not from the claim
    // that said Example City (CODING_STANDARDS 1.7).
    expect(reached[0]).toMatchObject({
      municipalityId: sanRoqueId,
      organizationId: SAN_ROQUE_ORG,
      actorRole: "org:municipal_employee",
      permissions: ["org:resident:read"],
    });
    expect(clerk.calls.membershipList).toBe(1);

    const body = await response.text();
    expect(body).not.toContain(exampleCityId);
    expect(body).not.toContain(EXAMPLE_CITY_ORG);
  });

  it("is refused on a municipality it does not belong to, without a lookup of its rows", async () => {
    beginRequest(EXAMPLE_CITY_HOST);
    signIn({
      userId: "user_2local",
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:municipal_admin",
      orgPermissions: ["org:resident:update"],
    });
    clerk.memberships = [
      {
        organization: { id: SAN_ROQUE_ORG },
        role: "org:municipal_admin",
        permissions: ["org:resident:update"],
      },
    ];

    const response = await get();

    expect(response.status).toBe(404);
    // The handler never ran, so no query filtered by Example City was ever
    // issued: the refusal happens before any tenant row is read (§15).
    expect(reached).toEqual([]);
  });
});

describe("a refusal about the tenant", () => {
  /** The four ways a tenant request is refused, each set up on its own request. */
  const cases = {
    async NOT_A_MEMBER() {
      beginRequest(EXAMPLE_CITY_HOST);
      signIn({ userId: "user_2local", orgId: SAN_ROQUE_ORG, orgRole: "org:municipal_admin" });
      clerk.memberships = [
        { organization: { id: SAN_ROQUE_ORG }, role: "org:municipal_admin", permissions: [] },
      ];
    },
    async NO_TENANT() {
      beginRequest(UNKNOWN_HOST);
      signIn({ userId: "user_2local", orgId: SAN_ROQUE_ORG, orgRole: "org:municipal_admin" });
    },
    async NO_ACTIVE_ORGANIZATION() {
      beginRequest(SAN_ROQUE_HOST);
      signIn({ userId: "user_2local" });
      // Even though Clerk would list a membership: a session with no active
      // organization carries no role and no permissions to serve it with.
      clerk.memberships = [
        { organization: { id: SAN_ROQUE_ORG }, role: "org:municipal_admin", permissions: [] },
      ];
    },
    async TENANT_NOT_PROVISIONED() {
      beginRequest(SAN_ROQUE_HOST);
      signIn({ userId: "user_2local", orgId: SAN_ROQUE_ORG, orgRole: "org:municipal_admin" });
      await db
        .update(municipalities)
        .set({ clerkOrgId: null })
        .where(eq(municipalities.id, sanRoqueId));
    },
  };

  it.each(Object.keys(cases) as (keyof typeof cases)[])(
    "refuses %s without reaching the handler",
    async (name) => {
      await cases[name]();

      const response = await get();

      expect(response.status).toBe(404);
      expect(reached).toEqual([]);
    },
  );

  it("answers all four identically — status, body and headers (§15, CODING_STANDARDS 7.2)", async () => {
    const answers: { status: number; body: string; headers: [string, string][] }[] = [];

    for (const name of Object.keys(cases) as (keyof typeof cases)[]) {
      await cases[name]();

      const response = await diagnostics(new Request(await readUrl("/api/diagnostics")));

      answers.push({
        status: response.status,
        body: await response.text(),
        headers: [...response.headers].sort(),
      });
    }

    // A signed-in user cannot tell "not one of yours" from "no such
    // municipality" from "not finished provisioning" by anything on the wire.
    for (const answer of answers.slice(1)) {
      expect(answer).toEqual(answers[0]);
    }
  });

  it("names no municipality in the refusal, and nothing about which exist", async () => {
    await cases.NOT_A_MEMBER();

    const response = await get();
    const body = (await response.json()) as ErrorBody;

    expect(body.error).toEqual({
      code: "NOT_FOUND",
      message: ERROR_MESSAGES.NOT_FOUND,
      correlationId: CORRELATION_ID,
    });
    expect(JSON.stringify(body)).not.toMatch(/san\s*roque|example\s*city/i);
  });

  it("logs the reason the response withheld, under the request's id (§86)", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));

    await cases.NOT_A_MEMBER();
    await get();

    const logged = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(logged).toContainEqual(
      expect.objectContaining({
        refusalReason: "NOT_A_MEMBER",
        correlationId: CORRELATION_ID,
        path: "/api/probe",
      }),
    );
  });
});

describe("a deactivated account (§16.5, §56.2)", () => {
  it("is refused on its own municipality even with a valid token", async () => {
    beginRequest(SAN_ROQUE_HOST);
    signIn({
      userId: "user_2local",
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:municipal_admin",
      orgPermissions: ["org:resident:update"],
    });
    clerk.publicMetadata = { micsStatus: "INACTIVE" };

    const response = await get();

    expect(response.status).toBe(403);
    expect(reached).toEqual([]);
  });

  it("is refused before the hostname is looked at, so it discloses no tenant", async () => {
    for (const host of [SAN_ROQUE_HOST, EXAMPLE_CITY_HOST, UNKNOWN_HOST]) {
      beginRequest(host);
      signIn({ userId: "user_2local", orgId: SAN_ROQUE_ORG, orgRole: "org:municipal_admin" });
      clerk.publicMetadata = { micsStatus: "INACTIVE" };

      const response = await get();

      expect(response.status).toBe(403);
    }

    expect(reached).toEqual([]);
  });

  it("treats a status it does not recognise as inactive (CODING_STANDARDS 1.4)", async () => {
    beginRequest(SAN_ROQUE_HOST);
    signIn({ userId: "user_2local", orgId: SAN_ROQUE_ORG, orgRole: "org:municipal_admin" });
    clerk.publicMetadata = { micsStatus: "PENDING_REVIEW" };

    expect((await get()).status).toBe(403);
    expect(reached).toEqual([]);
  });
});

describe("no session at all", () => {
  it("is refused with the contract's own 401, on every hostname alike", async () => {
    for (const host of [SAN_ROQUE_HOST, UNKNOWN_HOST]) {
      beginRequest(host);

      const response = await get();
      const body = (await response.json()) as ErrorBody;

      expect(response.status).toBe(401);
      expect(body.error).toEqual({
        code: "UNAUTHENTICATED",
        message: ERROR_MESSAGES.UNAUTHENTICATED,
        correlationId: CORRELATION_ID,
      });
    }

    // The proxy no longer refuses `/api`, so this is the refusal that matters:
    // it is ours, it carries the id, and the handler never ran.
    expect(reached).toEqual([]);
  });
});

describe("a barangay role with no barangay assigned (§56.1)", () => {
  it("is served its municipality but reaches no barangay's rows", async () => {
    beginRequest(SAN_ROQUE_HOST);
    signIn({
      userId: "user_2barangay",
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:barangay_employee",
      orgPermissions: ["org:resident:read"],
    });

    const response = await get();
    const context = reached[0]!;

    expect(response.status).toBe(200);
    // The permission is held; the scope is absent, and absent denies rather
    // than widens (CODING_STANDARDS 1.3, 1.4). The assignment arrives with the
    // `users` mirror in Phase 5.
    expect(context.permissions).toEqual(["org:resident:read"]);
    expect(context.scope).toBeNull();
    expect(scopeAllowsBarangay(context.scope, BARANGAY)).toBe(false);
  });
});

describe("the platform's own hostname (§20.2)", () => {
  it("serves a signed-in user with no active organization, with no tenant and no scope", async () => {
    beginRequest("localhost:3000");
    signIn({ userId: "user_2super" });

    const response = await get();

    expect(response.status).toBe(200);
    expect(reached[0]).toMatchObject({
      municipalityId: null,
      organizationId: null,
      scope: null,
      permissions: [],
    });
  });
});
