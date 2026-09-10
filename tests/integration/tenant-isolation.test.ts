import { NextRequest } from "next/server";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { SchemaDatabase } from "@/db/client";
import {
  auditLogs,
  barangays,
  featureFlags,
  municipalities,
  systemSettings,
  users,
} from "@/db/schema";
import type { ScopedRequestContext } from "@/lib/auth/tenant-request-context";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";
import { TENANT_HEADERS } from "@/lib/tenant/headers";
import { uuidV7 } from "@/lib/utils/uuid";

/**
 * The isolation denial matrix (ticket #28, PRD §78, §79, §80).
 *
 * Every case is a denial except the controls, because an approval-only test
 * proves nothing about isolation (CODING_STANDARDS 8.2). It runs against the
 * local Postgres with the two seeded municipalities and real audit rows in
 * each, so "another municipality's record" is a row that genuinely exists and
 * genuinely belongs to somebody else — the only version of §79 worth running.
 *
 * Clerk is the one thing faked, as in `session-resolution.test.ts`: there is no
 * Clerk instance in the test environment. The proxy, the hostname lookup, the
 * session reconciliation, the permission and scope checks, the repository, the
 * route handlers and the error contract are all the code that runs in
 * production.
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
  // `next/server`'s NextRequest is unaffected; only the SDK's session readers
  // are replaced, and `clerkMiddleware` is left alone because `src/proxy.ts`
  // exports the header builder this suite drives directly.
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

const { db: appDb, closeClient } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { writeAuditLog, findAuditLog, listAuditLogs } = await import("@/modules/audit");
const { AUDIT_HISTORY_FLAG } = await import("@/modules/reports");
const { trustedRequestHeaders } = await import("@/proxy");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM, computeScopeKey } = await import("@/lib/api/scope-key");
const { GET: listRoute } = await import("@/app/api/audit-logs/route");
const { GET: readRoute } = await import("@/app/api/audit-logs/[id]/route");
const { mirrorMembership } = await import("../helpers/mirror");

const db: SchemaDatabase = appDb;

const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";

const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
const PLATFORM_HOST = "localhost:3000";

/**
 * Two of San Roque's seeded barangays (§55), read in `beforeAll`.
 *
 * Real rows rather than the invented ids this file used before #59:
 * `users.barangay_id` is a foreign key, so a mirrored assignment has to name a
 * barangay that exists — and an assignment is now the only way an actor holds a
 * `BARANGAY` scope at all.
 */
let barangayOne = "";
let barangayTwo = "";

/** A well-formed id that names no row in any municipality. */
const NOWHERE_ID = uuidV7();

const AUDIT_READER = ["org:audit:read"];

let sanRoqueId = "";
let exampleCityId = "";

/** The seeded audit rows, by the municipality and barangay they belong to. */
const rows = {
  sanRoqueMunicipality: "",
  sanRoqueBarangayOne: "",
  sanRoqueBarangayTwo: "",
  exampleCity: "",
};

type ApiBody = {
  data?: { entries?: { id: string; entityType: string }[]; id?: string };
  error?: { code: string; message: string; correlationId: string };
};

/**
 * Starts a fresh request, built the way a real one arrives: the raw inbound
 * headers go through `src/proxy.ts`, so anything a client sent under a name we
 * set for ourselves is already gone before a handler sees it (§80,
 * CODING_STANDARDS 2.2).
 *
 * The correlation id is pinned back afterwards. The proxy mints a fresh one per
 * request, as it must (§86), and it is the one field two otherwise identical
 * responses legitimately differ in — pinning it is what makes "byte-identical"
 * a question about tenancy rather than about the clock.
 */
function beginRequest(host: string, inbound: Record<string, string> = {}): Headers {
  const raw = new Headers({
    host,
    "user-agent": "vitest",
    "x-forwarded-for": "203.0.113.7",
    ...inbound,
  });
  const headers = trustedRequestHeaders(
    new NextRequest(`http://${host}/api/audit-logs`, { headers: raw }),
  );

  headers.set(CORRELATION_HEADER, CORRELATION_ID);

  request.scope = {};
  request.headers = headers;

  return headers;
}

/**
 * The Clerk session, and the mirror rows behind it (§16.2).
 *
 * Both together: since #59 a tenant request needs the `users` row that names
 * its actor and carries its barangay, and one signed in without the other is
 * refused as `NOT_MIRRORED`. By default the mirror agrees with the claim.
 */
async function signIn(session: {
  userId: string;
  orgId?: string;
  orgRole?: string;
  orgPermissions?: string[];
  mirrored?: {
    clerkOrgId: string;
    role?: string;
    barangayId?: string | null;
    status?: "ACTIVE" | "INACTIVE";
  }[];
}): Promise<void> {
  clerk.session = {
    userId: session.userId,
    orgId: session.orgId,
    orgRole: session.orgRole,
    orgPermissions: session.orgPermissions,
  };

  const mirrored =
    session.mirrored ??
    (session.orgId ? [{ clerkOrgId: session.orgId, role: session.orgRole }] : []);

  for (const row of mirrored) {
    await mirrorMembership(db, {
      municipalityId: row.clerkOrgId === SAN_ROQUE_ORG ? sanRoqueId : exampleCityId,
      clerkOrgId: row.clerkOrgId,
      clerkUserId: session.userId,
      role: row.role ?? "org:municipal_employee",
      barangayId: row.barangayId ?? null,
      status: row.status ?? "ACTIVE",
    });
  }
}

/** A San Roque municipal employee who may read the audit trail. */
async function signInAsSanRoqueReader(): Promise<void> {
  await signIn({
    userId: "user_2local",
    orgId: SAN_ROQUE_ORG,
    orgRole: "org:municipal_employee",
    orgPermissions: AUDIT_READER,
  });
}

/**
 * The URL a read arrives at, carrying ADR-0004's scope key — the one
 * `serverApiFetch` would have appended, computed the same way from the same
 * resolved context. A request whose resolution refuses has no key to carry, and
 * needs none: the refusal comes first.
 *
 * The key is part of a well-formed read, not part of what this file is about.
 * What happens to a read that carries the wrong one, or none, is its own case
 * in the matrix below.
 */
async function readUrl(path: string, query = ""): Promise<URL> {
  const url = new URL(`http://${request.headers.get("host")}${path}${query}`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return url;
}

const listAt = async (query = "", init?: RequestInit) =>
  listRoute(new Request(await readUrl("/api/audit-logs", query), init));

const readAt = async (id: string, query = "") =>
  readRoute(new Request(await readUrl(`/api/audit-logs/${id}`, query)), {
    params: Promise.resolve({ id }),
  });

/** Everything observable about a response, which is what §79 compares. */
async function answer(response: Response) {
  return {
    status: response.status,
    body: await response.text(),
    headers: [...response.headers].sort(),
  };
}

const bodyOf = async (response: Response) => (await response.json()) as ApiBody;

/** A context of the kind the routes build, for driving the repository directly. */
function contextFor(
  municipalityId: string,
  scope: ScopedRequestContext["scope"],
): ScopedRequestContext {
  return {
    municipalityId,
    clerkUserId: "user_2local",
    organizationId: SAN_ROQUE_ORG,
    actorId: null,
    actorRole: "org:municipal_employee",
    permissions: AUDIT_READER,
    scope,
    correlationId: CORRELATION_ID,
    ipAddress: null,
    userAgent: null,
  };
}

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings} cascade`,
  );
  await seed(db);

  // The audit trail is gated on a capability from #54, and the seed leaves
  // every flag off (CODING_STANDARDS 5.2). This suite is about *tenancy* — who
  // reaches whose rows — so the capability is switched on platform-wide for
  // both municipalities and every refusal below is one the flag did not lift.
  // That the gate itself refuses is
  // `tests/integration/feature-flag-gating.test.ts`.
  await db
    .update(featureFlags)
    .set({ enabled: true })
    .where(eq(featureFlags.key, AUDIT_HISTORY_FLAG));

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

  [barangayOne, barangayTwo] = seededBarangays.map((row) => row.id) as [string, string];

  // Written through the real writer, so the rows the denials are run against
  // are the rows the application produces (§46).
  const write = (municipalityId: string, action: string, barangayId: string | null) =>
    writeAuditLog(
      {
        municipalityId,
        actorId: null,
        actorRole: "org:municipal_admin",
        correlationId: CORRELATION_ID,
      },
      db,
      { entityType: "municipality", entityId: municipalityId, action, barangayId },
    );

  rows.sanRoqueMunicipality = (await write(sanRoqueId, "municipality.updated", null)).id;
  rows.sanRoqueBarangayOne = (await write(sanRoqueId, "barangay.updated", barangayOne)).id;
  rows.sanRoqueBarangayTwo = (await write(sanRoqueId, "barangay.updated", barangayTwo)).id;
  rows.exampleCity = (await write(exampleCityId, "municipality.updated", null)).id;
});

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});

  clerk.session = { userId: null, orgId: undefined, orgRole: undefined, orgPermissions: undefined };
  clerk.publicMetadata = {};
  clerk.memberships = [];

  // The mirror is per-case: `signIn` writes the rows a case needs.
  await db.delete(users);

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
  await closeClient(appDb);
});

describe("a member reading their own municipality's audit trail", () => {
  it("is served it, and only it", async () => {
    beginRequest(SAN_ROQUE_HOST);
    await signInAsSanRoqueReader();

    const response = await listAt();
    const body = await bodyOf(response);

    expect(response.status).toBe(200);
    expect(body.data?.entries?.map((entry) => entry.id).sort()).toEqual(
      [rows.sanRoqueMunicipality, rows.sanRoqueBarangayOne, rows.sanRoqueBarangayTwo].sort(),
    );
  });

  it("reads one of its own records by id", async () => {
    beginRequest(SAN_ROQUE_HOST);
    await signInAsSanRoqueReader();

    const response = await readAt(rows.sanRoqueMunicipality);

    expect(response.status).toBe(200);
    expect((await bodyOf(response)).data?.id).toBe(rows.sanRoqueMunicipality);
  });
});

describe("the same user on the other municipality's hostname (§78, §79)", () => {
  it("is refused the list, everything else identical", async () => {
    beginRequest(EXAMPLE_CITY_HOST);
    await signInAsSanRoqueReader();
    clerk.memberships = [
      { organization: { id: SAN_ROQUE_ORG }, role: "org:municipal_employee", permissions: AUDIT_READER },
    ];

    const response = await listAt();

    expect(response.status).toBe(404);
    // Not one row of either municipality's, and no hint of which exist.
    const body = await response.text();
    expect(body).not.toContain(exampleCityId);
    expect(body).not.toContain(sanRoqueId);
  });

  it("is refused a record of their own municipality, requested on the other's hostname", async () => {
    beginRequest(EXAMPLE_CITY_HOST);
    await signInAsSanRoqueReader();
    clerk.memberships = [
      { organization: { id: SAN_ROQUE_ORG }, role: "org:municipal_employee", permissions: AUDIT_READER },
    ];

    expect((await readAt(rows.sanRoqueMunicipality)).status).toBe(404);
  });
});

describe("an id belonging to the other municipality (§79)", () => {
  /** The same request twice, differing only in which id it asks for. */
  async function answerFor(id: string) {
    beginRequest(SAN_ROQUE_HOST);
    await signInAsSanRoqueReader();

    return answer(await readAt(id));
  }

  it("answers byte-identically to an id that exists nowhere", async () => {
    const otherTenant = await answerFor(rows.exampleCity);
    const nowhere = await answerFor(NOWHERE_ID);

    // Status, body and headers: nothing on the wire distinguishes "somebody
    // else's record" from "no such record" (§15, CODING_STANDARDS 7.2).
    expect(otherTenant).toEqual(nowhere);
    expect(otherTenant.status).toBe(404);
  });

  it("discloses nothing about the record it did not return", async () => {
    const { body } = await answerFor(rows.exampleCity);

    expect(body).not.toContain(rows.exampleCity);
    expect(body).not.toContain(exampleCityId);
    expect(body).not.toMatch(/san\s*roque|example\s*city/i);
  });

  it("is the same answer the repository gave, not a check that ran afterwards", async () => {
    const context = contextFor(sanRoqueId, { kind: "MUNICIPALITY" });

    // The predicate is part of the lookup: there is no row to refuse, which is
    // why the two responses above could not have differed.
    expect(await findAuditLog(context, db, rows.exampleCity)).toBeNull();
    expect(await findAuditLog(context, db, NOWHERE_ID)).toBeNull();
  });
});

describe("a municipality id the client supplies (§14, §80, CODING_STANDARDS 1.1)", () => {
  async function cleanAnswer() {
    beginRequest(SAN_ROQUE_HOST);
    await signInAsSanRoqueReader();

    return answer(await listAt());
  }

  it("changes nothing as a query parameter", async () => {
    const clean = await cleanAnswer();

    beginRequest(SAN_ROQUE_HOST);
    await signInAsSanRoqueReader();

    expect(await answer(await listAt(`?municipalityId=${exampleCityId}`))).toEqual(clean);
  });

  it("changes nothing as a body field", async () => {
    const clean = await cleanAnswer();

    beginRequest(SAN_ROQUE_HOST);
    await signInAsSanRoqueReader();

    // The method is POST only because a GET may carry no body — Next would
    // refuse this request before the handler in production, since the route
    // exports no POST. Driving the handler directly is the only way to put a
    // body in front of it at all, and that is the point: the tenant comes from
    // the resolved context, so there is no code path that could read one from
    // a payload. `tests/unit/tenant-repository-contract.test.ts` holds the
    // other half — no handler builds a predicate of its own to read it with.
    const withBody = await listAt("", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ municipalityId: exampleCityId }),
    });

    expect(await answer(withBody)).toEqual(clean);
    // The body really did name the other municipality.
    expect(exampleCityId).not.toBe(sanRoqueId);
  });

  it("changes nothing as an x-mics-* header, which the proxy deleted anyway", async () => {
    const clean = await cleanAnswer();
    const cleanHeaders = [...request.headers].sort();

    const headers = beginRequest(SAN_ROQUE_HOST, {
      [TENANT_HEADERS.hostname]: "examplecity.localhost",
      [TENANT_HEADERS.slug]: "examplecity",
      [TENANT_HEADERS.domainKind]: "CUSTOM_DOMAIN",
    });
    await signInAsSanRoqueReader();

    // Not merely "not the spoofed value": the headers the handler sees are the
    // ones the same request without the injection produced, header for header.
    // An inbound copy that partly survived would show up here
    // (CODING_STANDARDS 2.2, §80).
    expect([...headers].sort()).toEqual(cleanHeaders);

    expect(await answer(await listAt())).toEqual(clean);
  });

  it("does not fetch the other municipality's record even when both are supplied", async () => {
    beginRequest(SAN_ROQUE_HOST, { [TENANT_HEADERS.slug]: "examplecity" });
    await signInAsSanRoqueReader();

    const response = await readAt(rows.exampleCity, `?municipalityId=${exampleCityId}`);

    expect(response.status).toBe(404);
  });
});

describe("the tenant predicate, applied inside the repository (§61, CODING_STANDARDS 1.2)", () => {
  it("returns only the context's own municipality, with no predicate from the caller", async () => {
    const entries = await listAuditLogs(contextFor(sanRoqueId, { kind: "MUNICIPALITY" }), db, {
      limit: 50,
      offset: 0,
    });

    expect(entries.map((entry) => entry.id).sort()).toEqual(
      [rows.sanRoqueMunicipality, rows.sanRoqueBarangayOne, rows.sanRoqueBarangayTwo].sort(),
    );
  });

  /**
   * §78's "Barangay 1 user → Barangay 1 resident ✓ / Barangay 2 ✗", against the
   * repository directly. The same rule at the route seam, with the scope coming
   * from a real mirror assignment rather than from a hand-built context, is in
   * the matrix below (§22.1, §56.1).
   */
  it("narrows further by barangay when the actor's scope names one (§22, §61)", async () => {
    const inBarangayOne = await listAuditLogs(
      contextFor(sanRoqueId, { kind: "BARANGAY", barangayId: barangayOne }),
      db,
      { limit: 50, offset: 0 },
    );

    // Its own barangay's row, and not the municipality-level row: a null
    // `barangay_id` is not everybody's row (CODING_STANDARDS 1.4).
    expect(inBarangayOne.map((entry) => entry.id)).toEqual([rows.sanRoqueBarangayOne]);

    const inBarangayTwo = await listAuditLogs(
      contextFor(sanRoqueId, { kind: "BARANGAY", barangayId: barangayTwo }),
      db,
      { limit: 50, offset: 0 },
    );

    expect(inBarangayTwo.map((entry) => entry.id)).toEqual([rows.sanRoqueBarangayTwo]);
  });

  it("does not reach another municipality's row through a barangay scope either", async () => {
    const context = contextFor(exampleCityId, { kind: "MUNICIPALITY" });

    expect(await findAuditLog(context, db, rows.sanRoqueBarangayOne)).toBeNull();
    expect((await findAuditLog(context, db, rows.exampleCity))?.id).toBe(rows.exampleCity);
  });

  it("paginates in the database rather than in memory (CODING_STANDARDS 4.7)", async () => {
    const context = contextFor(sanRoqueId, { kind: "MUNICIPALITY" });
    const [first] = await listAuditLogs(context, db, { limit: 1, offset: 0 });
    const [second] = await listAuditLogs(context, db, { limit: 1, offset: 1 });

    expect(first?.id).not.toBe(second?.id);
    expect(second).toBeDefined();
  });
});

describe("§78's authorization matrix, at the route seam", () => {
  it("refuses a member of the municipality who does not hold org:audit:read", async () => {
    beginRequest(SAN_ROQUE_HOST);
    await signIn({
      userId: "user_2local",
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:municipal_employee",
      orgPermissions: ["org:resident:read"],
    });

    const response = await listAt();

    expect(response.status).toBe(403);
    expect((await response.text())).not.toContain(rows.sanRoqueMunicipality);
  });

  it("gives a barangay role with no barangay assigned no access, not all access (§56.1)", async () => {
    beginRequest(SAN_ROQUE_HOST);
    await signIn({
      userId: "user_2barangay",
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:barangay_employee",
      orgPermissions: AUDIT_READER,
    });

    const list = await listAt();

    // The permission is held; the scope is absent, and absent denies rather
    // than widens (CODING_STANDARDS 1.3, 1.4).
    expect(list.status).toBe(403);
    expect(await list.text()).not.toContain(rows.sanRoqueBarangayOne);
    expect((await readAt(rows.sanRoqueBarangayOne)).status).toBe(403);
  });

  it("re-scopes a multi-organization user to the hostname, not to their active organization", async () => {
    beginRequest(SAN_ROQUE_HOST);
    await signIn({
      userId: "user_2consultant",
      orgId: EXAMPLE_CITY_ORG,
      orgRole: "org:municipal_admin",
      orgPermissions: AUDIT_READER,
      mirrored: [
        { clerkOrgId: EXAMPLE_CITY_ORG, role: "org:municipal_admin" },
        { clerkOrgId: SAN_ROQUE_ORG, role: "org:municipal_employee" },
      ],
    });
    clerk.memberships = [
      { organization: { id: EXAMPLE_CITY_ORG }, role: "org:municipal_admin", permissions: AUDIT_READER },
      { organization: { id: SAN_ROQUE_ORG }, role: "org:municipal_employee", permissions: AUDIT_READER },
    ];

    const response = await listAt();
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain(rows.sanRoqueMunicipality);
    expect(body).not.toContain(rows.exampleCity);
  });

  it("refuses a forged or stale organization claim", async () => {
    beginRequest(SAN_ROQUE_HOST);
    // A claim naming an organization Clerk lists no membership of — a token
    // minted before the membership was revoked, or one simply asserting an
    // organization the actor never belonged to. The claim is not the
    // authority: the hostname's municipality is, and membership of it is
    // re-read (§20.1, CODING_STANDARDS 1.7).
    await signIn({
      userId: "user_2local",
      orgId: "org_2forged",
      orgRole: "org:municipal_admin",
      orgPermissions: AUDIT_READER,
    });
    clerk.memberships = [];

    const response = await listAt();

    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain(rows.sanRoqueMunicipality);
  });

  it("refuses a session with no active organization on a tenant hostname (§20)", async () => {
    beginRequest(SAN_ROQUE_HOST);
    await signIn({ userId: "user_2local" });

    expect((await listAt()).status).toBe(404);
  });

  it("refuses an account deactivated in MICS, token still valid (§16.5)", async () => {
    beginRequest(SAN_ROQUE_HOST);
    await signInAsSanRoqueReader();

    // Nothing about the session changes: the column does, and `users.status` is
    // the immediate authority (§56.2, CODING_STANDARDS 1.8).
    await db
      .update(users)
      .set({ status: "INACTIVE" })
      .where(eq(users.clerkUserId, "user_2local"));

    expect((await listAt()).status).toBe(403);
  });

  it("refuses a member Clerk asserts and the mirror has never heard of (§16.3)", async () => {
    beginRequest(SAN_ROQUE_HOST);
    await signIn({
      userId: "user_2newhire",
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:municipal_employee",
      orgPermissions: AUDIT_READER,
      mirrored: [],
    });

    // The same `NOT_FOUND` a non-member gets: the webhook not having landed is
    // no more disclosable than the municipality not existing (§15).
    const response = await listAt();

    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain(rows.sanRoqueMunicipality);
  });

  it("narrows a barangay-assigned actor to their own barangay's rows (§22.1, §61)", async () => {
    beginRequest(SAN_ROQUE_HOST);
    await signIn({
      userId: "user_2barangay",
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:barangay_employee",
      orgPermissions: AUDIT_READER,
      mirrored: [
        {
          clerkOrgId: SAN_ROQUE_ORG,
          role: "org:barangay_employee",
          barangayId: barangayOne,
        },
      ],
    });

    const response = await listAt();
    const text = await response.text();
    const body = JSON.parse(text) as ApiBody;

    // Through `actorScoped` and nothing else: the route asks the repository for
    // the tenant's audit trail, and the barangay predicate is the scope the
    // mirror gave the context — there is no second filter at the call site
    // (CODING_STANDARDS 1.2, 1.3).
    expect(response.status).toBe(200);
    expect(body.data?.entries?.map((entry) => entry.id)).toEqual([rows.sanRoqueBarangayOne]);

    // The other barangay's row is not in the page, and not readable by id
    // either — the predicate is part of the lookup, not a check after it (§79).
    expect(text).not.toContain(rows.sanRoqueBarangayTwo);
    expect((await readAt(rows.sanRoqueBarangayTwo)).status).toBe(404);
    // Nor is the municipality-level row: a null `barangay_id` is not
    // everybody's row (CODING_STANDARDS 1.4).
    expect((await readAt(rows.sanRoqueMunicipality)).status).toBe(404);
  });

  it("refuses an unauthenticated caller on every hostname alike", async () => {
    for (const host of [SAN_ROQUE_HOST, EXAMPLE_CITY_HOST]) {
      beginRequest(host);

      expect((await listAt()).status).toBe(401);
    }
  });

  it("refuses a tenant-owned route on the platform's own hostname (§20.2)", async () => {
    beginRequest(PLATFORM_HOST);
    await signIn({ userId: "user_2super" });

    // A resolved context with no tenant reaches no tenant's rows: the platform
    // hostname is not a municipality, and a tenant-owned read has nothing to
    // filter by there (CODING_STANDARDS 1.4).
    const response = await listAt();

    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain(rows.sanRoqueMunicipality);
  });
});

describe("ADR-0004's scope key, at the route seam", () => {
  /** Everything observable, so the two refusals can be compared as wholes. */
  async function answerOf(response: Response) {
    return {
      status: response.status,
      body: await response.text(),
      headers: [...response.headers].sort(),
    };
  }

  function listWith(scopeKey: string | null): Promise<Response> {
    const url = new URL(`http://${request.headers.get("host")}/api/audit-logs`);

    if (scopeKey !== null) {
      url.searchParams.set(SCOPE_KEY_PARAM, scopeKey);
    }

    return listRoute(new Request(url));
  }

  it("refuses a read that carries none, so no scope-blind entry can be cached", async () => {
    beginRequest(SAN_ROQUE_HOST);
    await signInAsSanRoqueReader();

    const response = await listWith(null);

    expect(response.status).toBe(422);
    expect(await response.text()).not.toContain(rows.sanRoqueMunicipality);
  });

  it("refuses a key belonging to another municipality's actor", async () => {
    beginRequest(SAN_ROQUE_HOST);
    await signInAsSanRoqueReader();

    // A key the same role would hold in Example City — the borrowed key the
    // ADR exists to make worthless.
    const borrowed = computeScopeKey({
      municipalityId: exampleCityId,
      actorRole: "org:municipal_employee",
      permissions: AUDIT_READER,
      scope: { kind: "MUNICIPALITY" },
    });

    expect((await listWith(borrowed)).status).toBe(422);
  });

  it("answers a borrowed key exactly as it answers an absent one", async () => {
    beginRequest(SAN_ROQUE_HOST);
    await signInAsSanRoqueReader();
    const absent = await answerOf(await listWith(null));

    beginRequest(SAN_ROQUE_HOST);
    await signInAsSanRoqueReader();
    const borrowed = await answerOf(
      await listWith(
        computeScopeKey({
          municipalityId: exampleCityId,
          actorRole: "org:municipal_employee",
          permissions: AUDIT_READER,
          scope: { kind: "MUNICIPALITY" },
        }),
      ),
    );

    // Nothing on the wire tells a forgery from a bug, so the refusal is no
    // oracle for which municipality this hostname resolved to
    // (CODING_STANDARDS 7.2).
    expect(borrowed).toEqual(absent);
  });

  it("is checked after the session, so a refusal is still the refusal it was", async () => {
    beginRequest(SAN_ROQUE_HOST);

    // Unauthenticated and with no key: the answer is 401, not the malformed
    // read, because the key says nothing about a caller who has no session.
    expect((await listWith(null)).status).toBe(401);
  });

  it("differs between two scopes of the same municipality", async () => {
    // A barangay role with no barangay assigned (§56.1) is a different scope
    // from the municipal reader's and therefore a different key — the two
    // cannot land on one cache entry.
    const municipal = computeScopeKey({
      municipalityId: sanRoqueId,
      actorRole: "org:municipal_employee",
      permissions: AUDIT_READER,
      scope: { kind: "MUNICIPALITY" },
    });
    const barangay = computeScopeKey({
      municipalityId: sanRoqueId,
      actorRole: "org:barangay_employee",
      permissions: AUDIT_READER,
      scope: null,
    });

    expect(municipal).not.toBe(barangay);
  });
});
