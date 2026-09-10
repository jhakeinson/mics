import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { SchemaDatabase } from "@/db/client";
import { auditLogs, barangays, municipalities, systemSettings, users } from "@/db/schema";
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

/** The Clerk session and the memberships Clerk holds. */
const clerk = vi.hoisted(() => ({
  session: {
    userId: null as string | null,
    orgId: undefined as string | undefined,
    orgRole: undefined as string | undefined,
    orgPermissions: undefined as string[] | undefined,
  },
  memberships: [] as { organization: { id: string }; role: string; permissions: string[] }[],
  calls: { auth: 0, membershipList: 0 },
}));

/**
 * How many times the mirror was actually queried, counted at the repository
 * rather than at the memoized reader above it — a counter on
 * `actorMemberships` would tick on a cache hit and prove nothing (ADR-0002).
 */
const mirror = vi.hoisted(() => ({ reads: 0 }));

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
      getOrganizationMembershipList: async () => {
        clerk.calls.membershipList += 1;

        return { data: clerk.memberships, totalCount: clerk.memberships.length };
      },
    },
  }),
}));

/**
 * The real mirror read, counted. The rows are the database's; only the tally is
 * the test's, which is what makes "one query per request" checkable without
 * stubbing the thing under test.
 */
vi.mock("@/modules/users/repository", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/users/repository")>();

  return {
    ...actual,
    findActorMemberships: async (
      ...args: Parameters<typeof actual.findActorMemberships>
    ) => {
      mirror.reads += 1;

      return actual.findActorMemberships(...args);
    },
  };
});

const { db: appDb, closeClient } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { apiRoute } = await import("@/lib/api/route");
const { apiSuccess } = await import("@/lib/api/response");
const { GET: diagnostics } = await import("@/app/api/diagnostics/route");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { mirrorMembership } = await import("../helpers/mirror");

const db: SchemaDatabase = appDb;

const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";

const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
/** A hostname no domain row names, so the tenant lookup misses (§13). */
const UNKNOWN_HOST = "nowhere.localhost:3000";

/** Two of San Roque's seeded barangays, read in `beforeAll` (§55). */
let sanRoqueBarangayOne = "";
let sanRoqueBarangayTwo = "";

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

/** Which municipality each demo organization belongs to. */
const municipalityOf = (clerkOrgId: string) =>
  clerkOrgId === SAN_ROQUE_ORG ? sanRoqueId : exampleCityId;

/** One membership as the mirror holds it (§16.2). */
type Mirrored = {
  clerkOrgId: string;
  role?: string;
  barangayId?: string | null;
  status?: "ACTIVE" | "INACTIVE";
};

/**
 * The signed-in Clerk session for the request, and the mirror rows behind it.
 *
 * Both, because since #59 they are one fact seen from two systems: Clerk
 * asserts the membership and the mirror names the actor, and a session
 * resolution test that set one up without the other would be testing a state
 * the platform refuses (`NOT_MIRRORED`). By default the mirror agrees with the
 * claim; a case that wants them to disagree says so.
 */
async function signIn(session: {
  userId: string;
  orgId?: string;
  orgRole?: string;
  orgPermissions?: string[];
  mirrored?: Mirrored[];
}): Promise<void> {
  clerk.session = {
    userId: session.userId,
    orgId: session.orgId,
    orgRole: session.orgRole,
    orgPermissions: session.orgPermissions,
  };

  const rows =
    session.mirrored ??
    (session.orgId ? [{ clerkOrgId: session.orgId, role: session.orgRole }] : []);

  for (const row of rows) {
    await mirrorMembership(db, {
      municipalityId: municipalityOf(row.clerkOrgId),
      clerkOrgId: row.clerkOrgId,
      clerkUserId: session.userId,
      role: row.role ?? "org:municipal_employee",
      barangayId: row.barangayId ?? null,
      status: row.status ?? "ACTIVE",
    });
  }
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

  const seededBarangays = await db
    .select({ id: barangays.id })
    .from(barangays)
    .where(eq(barangays.municipalityId, sanRoqueId))
    .orderBy(barangays.name)
    .limit(2);

  [sanRoqueBarangayOne, sanRoqueBarangayTwo] = seededBarangays.map((row) => row.id) as [
    string,
    string,
  ];
});

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});

  reached = [];
  clerk.session = { userId: null, orgId: undefined, orgRole: undefined, orgPermissions: undefined };
  clerk.memberships = [];
  clerk.calls = { auth: 0, membershipList: 0 };
  mirror.reads = 0;

  // The mirror is per-case: `signIn` writes the rows the case needs, and a
  // case about an unmirrored member needs the table genuinely empty.
  await db.delete(users);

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
    await signIn({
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
      // The actor is the mirror row, so an audit entry names a `users` row that
      // exists (§16.2, §46).
      actorId: expect.any(String),
      ipAddress: "203.0.113.7",
      userAgent: "vitest",
    });
  });

  it("reads its claims through the SDK, from a request carrying no token (§16.1)", async () => {
    beginRequest(SAN_ROQUE_HOST);
    await signIn({ userId: "user_2local", orgId: SAN_ROQUE_ORG, orgRole: "org:municipal_admin" });

    await get();

    expect(clerk.calls.auth).toBeGreaterThan(0);
    // Nothing to parse: no cookie, no Authorization header, no token anywhere.
    expect(request.headers.get("cookie")).toBeNull();
    expect(request.headers.get("authorization")).toBeNull();
  });

  it("is resolved once per request however many callers ask (ADR-0002)", async () => {
    beginRequest(SAN_ROQUE_HOST);
    await signIn({ userId: "user_2local", orgId: SAN_ROQUE_ORG, orgRole: "org:municipal_admin" });

    const [first, second] = await Promise.all([get(), get()]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    // One `auth()`, one mirror read, and the two handlers ran behind the same
    // context object — not two resolutions that happened to agree.
    expect(clerk.calls.auth).toBe(1);
    expect(mirror.reads).toBe(1);
    expect(reached[0]).toBe(reached[1]);
  });

  it("carries the request's correlation id rather than minting a second one (§86)", async () => {
    beginRequest(SAN_ROQUE_HOST);
    await signIn({ userId: "user_2local", orgId: SAN_ROQUE_ORG, orgRole: "org:municipal_admin" });

    const response = await get();
    const body = (await response.json()) as { data: { correlationId: string } };

    expect(reached[0]?.correlationId).toBe(CORRELATION_ID);
    expect(body.data.correlationId).toBe(CORRELATION_ID);
    expect(response.headers.get(CORRELATION_HEADER)).toBe(CORRELATION_ID);
  });
});

describe("a multi-organization user (§20.1)", () => {
  /** Active in Example City, a member of both, and mirrored in both. */
  async function transferredStaff(): Promise<void> {
    await signIn({
      userId: "user_2consultant",
      orgId: EXAMPLE_CITY_ORG,
      orgRole: "org:municipal_admin",
      orgPermissions: ["org:resident:read", "org:resident:update"],
      mirrored: [
        { clerkOrgId: EXAMPLE_CITY_ORG, role: "org:municipal_admin" },
        { clerkOrgId: SAN_ROQUE_ORG, role: "org:municipal_employee" },
      ],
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
    await transferredStaff();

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
    await signIn({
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
  /** The five ways a tenant request is refused, each set up on its own request. */
  const cases = {
    async NOT_A_MEMBER() {
      beginRequest(EXAMPLE_CITY_HOST);
      await signIn({ userId: "user_2local", orgId: SAN_ROQUE_ORG, orgRole: "org:municipal_admin" });
      clerk.memberships = [
        { organization: { id: SAN_ROQUE_ORG }, role: "org:municipal_admin", permissions: [] },
      ];
    },
    /**
     * Clerk asserts the membership; the mirror has never heard of it, which is
     * the member whose `organizationMembership.created` has not landed (§16.3).
     */
    async NOT_MIRRORED() {
      beginRequest(SAN_ROQUE_HOST);
      await signIn({
        userId: "user_2newhire",
        orgId: SAN_ROQUE_ORG,
        orgRole: "org:municipal_admin",
        mirrored: [],
      });
    },
    async NO_TENANT() {
      beginRequest(UNKNOWN_HOST);
      await signIn({ userId: "user_2local", orgId: SAN_ROQUE_ORG, orgRole: "org:municipal_admin" });
    },
    async NO_ACTIVE_ORGANIZATION() {
      beginRequest(SAN_ROQUE_HOST);
      await signIn({ userId: "user_2local" });
      // Even though Clerk would list a membership: a session with no active
      // organization carries no role and no permissions to serve it with.
      clerk.memberships = [
        { organization: { id: SAN_ROQUE_ORG }, role: "org:municipal_admin", permissions: [] },
      ];
    },
    async TENANT_NOT_PROVISIONED() {
      beginRequest(SAN_ROQUE_HOST);
      await signIn({ userId: "user_2local", orgId: SAN_ROQUE_ORG, orgRole: "org:municipal_admin" });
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

  it("answers all five identically — status, body and headers (§15, CODING_STANDARDS 7.2)", async () => {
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
    // municipality" from "not finished provisioning" from "the webhook has not
    // landed yet" by anything on the wire.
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

  it.each(["NOT_A_MEMBER", "NOT_MIRRORED"] as const)(
    "logs %s, the reason the response withheld, under the request's id (§86)",
    async (reason) => {
      const lines: string[] = [];
      vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));

      await cases[reason]();
      await get();

      const logged = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(logged).toContainEqual(
        expect.objectContaining({
          refusalReason: reason,
          correlationId: CORRELATION_ID,
          path: "/api/probe",
        }),
      );
    },
  );
});

describe("a deactivated account (§16.5, §56.2)", () => {
  /** Signed in, mirrored, and closed out in the database — a still-valid token. */
  async function deactivated(host: string): Promise<void> {
    beginRequest(host);
    await signIn({
      userId: "user_2local",
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:municipal_admin",
      orgPermissions: ["org:resident:update"],
      mirrored: [{ clerkOrgId: SAN_ROQUE_ORG, role: "org:municipal_admin", status: "INACTIVE" }],
    });
  }

  it("is refused on its own municipality even with a valid token", async () => {
    await deactivated(SAN_ROQUE_HOST);

    const response = await get();

    expect(response.status).toBe(403);
    expect(reached).toEqual([]);
  });

  it("is refused before the hostname is looked at, so it discloses no tenant", async () => {
    for (const host of [SAN_ROQUE_HOST, EXAMPLE_CITY_HOST, UNKNOWN_HOST]) {
      await deactivated(host);

      const response = await get();

      expect(response.status).toBe(403);
    }

    expect(reached).toEqual([]);
  });

  it("refuses the *next* request when the status is flipped mid-session (§16.5)", async () => {
    // One session, two requests, and nothing about the token changes between
    // them: the only difference is a column, which is what makes `users.status`
    // the immediate authority rather than the claim (CODING_STANDARDS 1.8).
    beginRequest(SAN_ROQUE_HOST);
    await signIn({
      userId: "user_2local",
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:municipal_admin",
      orgPermissions: ["org:resident:update"],
    });

    expect((await get()).status).toBe(200);
    expect(reached).toHaveLength(1);

    await db
      .update(users)
      .set({ status: "INACTIVE" })
      .where(eq(users.clerkUserId, "user_2local"));

    // A new request, the same session object and the same claims.
    beginRequest(SAN_ROQUE_HOST);

    expect((await get()).status).toBe(403);
    expect(reached).toHaveLength(1);
  });

  it("is refused on the municipality it was deactivated in, active elsewhere or not", async () => {
    // The denial half of the case below, and the one §16.5 is actually about:
    // Clerk's claim still asserts the San Roque membership — the token has not
    // refreshed — and the column says the membership is closed. The column
    // wins (CODING_STANDARDS 1.8).
    beginRequest(SAN_ROQUE_HOST);
    await signIn({
      userId: "user_2consultant",
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:municipal_admin",
      orgPermissions: ["org:resident:update"],
      mirrored: [
        { clerkOrgId: SAN_ROQUE_ORG, role: "org:municipal_admin", status: "INACTIVE" },
        { clerkOrgId: EXAMPLE_CITY_ORG, role: "org:municipal_admin" },
      ],
    });

    expect((await get()).status).toBe(403);
    expect(reached).toEqual([]);

    // And still served where the membership is live, on the same session.
    beginRequest(EXAMPLE_CITY_HOST);
    clerk.session.orgId = EXAMPLE_CITY_ORG;

    expect((await get()).status).toBe(200);
    expect(reached[0]).toMatchObject({ municipalityId: exampleCityId });
  });

  it("keeps §20.1's other membership, which one closed-out row does not revoke", async () => {
    // Deactivation is a column on a *membership* (§56.2), so a consultant
    // removed from Example City is still San Roque's employee. Refusing them
    // everywhere would be the one inactive row deciding for all of them.
    beginRequest(SAN_ROQUE_HOST);
    await signIn({
      userId: "user_2consultant",
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:municipal_employee",
      orgPermissions: ["org:resident:read"],
      mirrored: [
        { clerkOrgId: SAN_ROQUE_ORG, role: "org:municipal_employee" },
        { clerkOrgId: EXAMPLE_CITY_ORG, role: "org:municipal_admin", status: "INACTIVE" },
      ],
    });

    expect((await get()).status).toBe(200);
    expect(reached[0]).toMatchObject({ municipalityId: sanRoqueId });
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

describe("a barangay role (§22.1, §56.1)", () => {
  it("with no barangay assigned, is served its municipality but reaches no rows", async () => {
    beginRequest(SAN_ROQUE_HOST);
    await signIn({
      userId: "user_2barangay",
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:barangay_employee",
      orgPermissions: ["org:resident:read"],
      mirrored: [{ clerkOrgId: SAN_ROQUE_ORG, role: "org:barangay_employee" }],
    });

    const response = await get();
    const context = reached[0]!;

    expect(response.status).toBe(200);
    // The permission is held and the mirror row exists; the assignment is what
    // is missing, and absent scope denies rather than widens
    // (CODING_STANDARDS 1.3, 1.4).
    expect(context.permissions).toEqual(["org:resident:read"]);
    expect(context.scope).toBeNull();
    expect(scopeAllowsBarangay(context.scope, sanRoqueBarangayOne)).toBe(false);
  });

  it("with one assigned, is scoped to it and to no other barangay", async () => {
    beginRequest(SAN_ROQUE_HOST);
    await signIn({
      userId: "user_2barangay",
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:barangay_employee",
      orgPermissions: ["org:resident:read"],
      mirrored: [
        {
          clerkOrgId: SAN_ROQUE_ORG,
          role: "org:barangay_employee",
          barangayId: sanRoqueBarangayOne,
        },
      ],
    });

    const response = await get();
    const context = reached[0]!;

    expect(response.status).toBe(200);
    expect(context.scope).toEqual({ kind: "BARANGAY", barangayId: sanRoqueBarangayOne });
    expect(scopeAllowsBarangay(context.scope, sanRoqueBarangayOne)).toBe(true);
    expect(scopeAllowsBarangay(context.scope, sanRoqueBarangayTwo)).toBe(false);
    // The mirror named the actor as well as the barangay, so an audit row has
    // a `users` row to point at (§16.2, §46).
    expect(context.actorId).not.toBeNull();
    expect(context.actorRole).toBe("org:barangay_employee");
  });

  it("takes the barangay from the mirror and the role from Clerk (§16.1, §22.1)", async () => {
    // The mirror lags a role change until its webhook lands; the claim is what
    // authorizes. So a claim that says municipality-wide is served
    // municipality-wide even though the row still carries a barangay, and the
    // row is still what `actor_role` records (§46).
    beginRequest(SAN_ROQUE_HOST);
    await signIn({
      userId: "user_2promoted",
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:municipal_employee",
      orgPermissions: ["org:resident:read"],
      mirrored: [
        {
          clerkOrgId: SAN_ROQUE_ORG,
          role: "org:barangay_employee",
          barangayId: sanRoqueBarangayOne,
        },
      ],
    });

    await get();

    expect(reached[0]).toMatchObject({
      scope: { kind: "MUNICIPALITY" },
      actorRole: "org:barangay_employee",
    });
  });
});

describe("the platform's own hostname (§20.2)", () => {
  it("serves a signed-in user with no active organization, with no tenant and no scope", async () => {
    beginRequest("localhost:3000");
    await signIn({ userId: "user_2super" });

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
