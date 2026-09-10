import { NextRequest } from "next/server";
import { and, eq, sql } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  auditLogs,
  barangays,
  featureFlags,
  municipalities,
  systemSettings,
  users,
} from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

/**
 * Ticket #61 end to end (PRD §56, §56.1, §56.2, §16.5, §21.3, §46, §61): the
 * screen a municipal administrator runs their staff from, and the two systems
 * behind it.
 *
 * It runs against the local Postgres through the real route handlers, so §62's
 * pipeline, the permission and scope pairing (CODING_STANDARDS 1.3), the
 * transaction the audit row shares with its mutation (§84), the mirror's
 * ordering guard and the error contract (§85) are the production ones. Clerk is
 * faked at the SDK boundary (§16.1) — there is no Clerk instance in the test
 * environment — and its membership *writes* are recorded, because §56.1's whole
 * difficulty is that one of the two systems cannot be rolled back and the tests
 * have to see whether it was written.
 *
 * The audit module is faked too, and only in the cases that need it: an audit
 * row that fails to write has to take the change down with it, and there is no
 * input to a healthy database that produces that.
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
  memberships: [] as { organization: { id: string }; role: string; permissions: string[] }[],
  /** Every membership write the run made, in order — §56.1's other half. */
  writes: [] as { kind: string; organizationId: string; userId: string; role?: string }[],
  /** Set to make the next membership write fail, as an unreachable Clerk would. */
  failWith: null as (Error & { status?: number }) | null,
  /** Set to make one kind of write fail — Clerk's "already a member", say. */
  failKindWith: null as { kind: string; error: Error & { status?: number } } | null,
}));

const audit = vi.hoisted(() => ({ failWith: null as Error | null }));

vi.mock("next/headers", () => ({
  headers: async () => request.headers,
}));

vi.mock("next/cache", () => ({
  // The routes revalidate ADR-0004's tags after each write. Outside a Next
  // request there is no cache to invalidate, and the real function throws.
  revalidateTag: () => {},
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

/**
 * Clerk's organization membership API, recorded rather than stubbed away.
 *
 * The role write and the revoke are the half of §56.1 and §56.2 that MICS
 * cannot take back, so what the tests need to know is *whether they happened* —
 * a rolled-back assignment that had already changed the role in Clerk is a
 * different outcome from one that never reached it.
 */
vi.mock("@clerk/nextjs/server", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();

  const record = (
    kind: string,
    params: { organizationId: string; userId: string; role?: string },
  ) => {
    if (clerk.failWith !== null) {
      throw clerk.failWith;
    }

    if (clerk.failKindWith?.kind === kind) {
      throw clerk.failKindWith.error;
    }

    clerk.writes.push({ kind, ...params });

    return { id: `orgmem_${params.userId}` };
  };

  return {
    ...actual,
    auth: async () => clerk.session,
    clerkClient: async () => ({
      users: {
        getOrganizationMembershipList: async () => ({
          data: clerk.memberships,
          totalCount: clerk.memberships.length,
        }),
      },
      organizations: {
        updateOrganizationMembership: async (params: {
          organizationId: string;
          userId: string;
          role: string;
        }) => record("update", params),
        deleteOrganizationMembership: async (params: {
          organizationId: string;
          userId: string;
        }) => record("delete", params),
        createOrganizationMembership: async (params: {
          organizationId: string;
          userId: string;
          role: string;
        }) => record("create", params),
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
const { apiRoute } = await import("@/lib/api/route");
const { apiSuccess } = await import("@/lib/api/response");
const { USER_ASSIGNED, USER_DEACTIVATED, USER_ENTITY_TYPE, USER_REACTIVATED } =
  await import("@/modules/users");
const { GET: LIST } = await import("@/app/api/users/route");
const { PATCH: ASSIGN } = await import("@/app/api/users/[id]/route");
const { PUT: SET_STATUS } = await import("@/app/api/users/[id]/status/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "6b1a2f45-2b7e-4f0a-9c31-4f7a2d5b8e21";

const PLATFORM_HOST = "localhost:3000";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";

const MUNICIPAL_ADMIN = "org:municipal_admin";
const MUNICIPAL_EMPLOYEE = "org:municipal_employee";
const BARANGAY_ADMIN = "org:barangay_admin";
const BARANGAY_EMPLOYEE = "org:barangay_employee";

const READ = "org:user:read";
const UPDATE = "org:user:update";
const DEACTIVATE = "org:user:deactivate";
const ALL_GRANTS = [READ, UPDATE, DEACTIVATE];

const ACTOR = "user_2admin";

let sanRoqueId = "";
let exampleCityId = "";
let sanRoqueBarangayOne = "";
let sanRoqueBarangayTwo = "";
let exampleCityBarangay = "";

type ErrorBody = {
  error: {
    code: string;
    message: string;
    correlationId: string;
    fieldErrors?: Record<string, string>;
  };
};

type UserRow = {
  id: string;
  clerkUserId: string;
  role: string;
  barangayId: string | null;
  barangayName: string | null;
  status: string;
};

type UserBody = { data?: UserRow };
type ActivationBody = { data?: { user: UserRow; membershipApplied: boolean } };
type ListBody = { data?: { users: UserRow[]; total: number; limit: number; offset: number } };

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
 * A signed-in member of one municipality, on that municipality's own hostname —
 * which is the only way a request to this surface exists (§14,
 * CODING_STANDARDS 1.1).
 */
async function signIn(options: {
  host: string;
  organizationId: string;
  path?: string;
  userId?: string;
  role?: string;
  permissions?: string[];
  inbound?: Record<string, string>;
  barangayId?: string | null;
}): Promise<void> {
  const userId = options.userId ?? ACTOR;

  beginRequest(options.host, options.path ?? "/api/users", options.inbound);
  clerk.session = {
    userId,
    orgId: options.organizationId,
    orgRole: options.role ?? MUNICIPAL_ADMIN,
    orgPermissions: options.permissions ?? ALL_GRANTS,
  };

  await mirrorMembership(db, {
    municipalityId: options.organizationId === SAN_ROQUE_ORG ? sanRoqueId : exampleCityId,
    clerkOrgId: options.organizationId,
    clerkUserId: userId,
    role: options.role ?? MUNICIPAL_ADMIN,
    barangayId: options.barangayId ?? null,
  });
}

/** San Roque's own administrator, holding all three of §21.3's user grants. */
async function asSanRoqueAdmin(permissions: string[] = ALL_GRANTS): Promise<void> {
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

/** The list, with the filter, sort and window a case is about. */
const list = async (search = "") =>
  LIST(new Request(await readUrl(`/api/users${search === "" ? "" : `?${search}`}`)));

const listed = async (search = ""): Promise<UserRow[]> => {
  const { data } = (await (await list(search)).json()) as ListBody;

  return data?.users ?? [];
};

const assign = (id: string, body: unknown, host = SAN_ROQUE_HOST) =>
  ASSIGN(
    new Request(`http://${host}/api/users/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) } as RouteContext<"/api/users/[id]">,
  );

const setStatus = (id: string, status: string, host = SAN_ROQUE_HOST) =>
  SET_STATUS(
    new Request(`http://${host}/api/users/${id}/status`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status }),
    }),
    { params: Promise.resolve({ id }) } as RouteContext<"/api/users/[id]/status">,
  );

/** A mirrored member of San Roque, of whatever role, and its `users.id`. */
const member = (
  clerkUserId: string,
  overrides: {
    role?: string;
    barangayId?: string | null;
    status?: "ACTIVE" | "INACTIVE";
    municipalityId?: string;
    clerkOrgId?: string;
  } = {},
) =>
  mirrorMembership(db, {
    municipalityId: overrides.municipalityId ?? sanRoqueId,
    clerkOrgId: overrides.clerkOrgId ?? SAN_ROQUE_ORG,
    clerkUserId,
    role: overrides.role ?? BARANGAY_EMPLOYEE,
    barangayId: overrides.barangayId ?? null,
    status: overrides.status ?? "ACTIVE",
  });

const rowOf = async (id: string) => {
  const [row] = await db.select().from(users).where(eq(users.id, id));

  return row!;
};

const userAudit = () =>
  db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.entityType, USER_ENTITY_TYPE))
    .orderBy(auditLogs.createdAt, auditLogs.id);

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
});

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings}, ${featureFlags}, ${barangays} cascade`,
  );
  await seed(db);

  audit.failWith = null;
  clerk.failWith = null;
  clerk.failKindWith = null;
  clerk.writes = [];
  clerk.memberships = [];
  clerk.session = {
    userId: null,
    orgId: undefined,
    orgRole: undefined,
    orgPermissions: undefined,
  };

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

  // The seed's own barangays are the fixture here rather than something to
  // clear: an assignment needs a real barangay of the right municipality, and
  // the point of several cases is that another municipality's is not assignable.
  // Active ones: the seed deactivates one of the demo barangays (§55), and an
  // assignment to a deactivated barangay is refused — which is its own case
  // below rather than a trap for every other one.
  const [one, two] = await db
    .select({ id: barangays.id })
    .from(barangays)
    .where(and(eq(barangays.municipalityId, sanRoqueId), eq(barangays.status, "ACTIVE")))
    .orderBy(barangays.name)
    .limit(2);

  sanRoqueBarangayOne = one!.id;
  sanRoqueBarangayTwo = two!.id;

  const [other] = await db
    .select({ id: barangays.id })
    .from(barangays)
    .where(and(eq(barangays.municipalityId, exampleCityId), eq(barangays.status, "ACTIVE")))
    .orderBy(barangays.name)
    .limit(1);

  exampleCityBarangay = other!.id;

  await db.delete(users);
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

describe("the staff list (§56)", () => {
  it("lists every member with role, barangay name and status", async () => {
    await member("user_2juan", { role: MUNICIPAL_ADMIN });
    await member("user_2pedro", {
      role: BARANGAY_ADMIN,
      barangayId: sanRoqueBarangayOne,
    });
    await asSanRoqueAdmin();

    const rows = await listed();

    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.clerkUserId).sort()).toEqual(
      ["user_2admin", "user_2juan", "user_2pedro"].sort(),
    );

    const pedro = rows.find((row) => row.clerkUserId === "user_2pedro")!;

    expect(pedro.role).toBe(BARANGAY_ADMIN);
    expect(pedro.barangayId).toBe(sanRoqueBarangayOne);
    // The name and not only the id: §56's table shows a name, and resolving
    // twenty ids one at a time would be twenty round trips for one page.
    expect(pedro.barangayName).toBeTruthy();
    expect(pedro.status).toBe("ACTIVE");
  });

  it("says nothing about another municipality's users, however the request is shaped", async () => {
    await member("user_2elsewhere", {
      municipalityId: exampleCityId,
      clerkOrgId: EXAMPLE_CITY_ORG,
    });
    await asSanRoqueAdmin();

    const rows = await listed();

    expect(rows.map((row) => row.clerkUserId)).not.toContain("user_2elsewhere");
  });

  it("ignores a municipality a caller names in the query string (§14, §80)", async () => {
    await member("user_2elsewhere", {
      municipalityId: exampleCityId,
      clerkOrgId: EXAMPLE_CITY_ORG,
    });
    await asSanRoqueAdmin();

    const rows = await listed(`municipalityId=${exampleCityId}`);

    expect(rows.map((row) => row.clerkUserId)).not.toContain("user_2elsewhere");
    expect(rows).toHaveLength(1);
  });

  it("filters by role, barangay and status in the query", async () => {
    await member("user_2one", { role: BARANGAY_ADMIN, barangayId: sanRoqueBarangayOne });
    await member("user_2two", { role: BARANGAY_ADMIN, barangayId: sanRoqueBarangayTwo });
    await member("user_2three", {
      role: BARANGAY_EMPLOYEE,
      barangayId: sanRoqueBarangayOne,
      status: "INACTIVE",
    });
    await asSanRoqueAdmin();

    expect((await listed("role=org:barangay_admin")).map((row) => row.clerkUserId).sort()).toEqual(
      ["user_2one", "user_2two"],
    );
    expect(
      (await listed(`barangayId=${sanRoqueBarangayOne}`)).map((row) => row.clerkUserId).sort(),
    ).toEqual(["user_2one", "user_2three"]);
    expect((await listed("status=INACTIVE")).map((row) => row.clerkUserId)).toEqual([
      "user_2three",
    ]);
  });

  it("answers the question §56.1 exists for: who has a role and no barangay", async () => {
    await member("user_2waiting", { role: BARANGAY_EMPLOYEE, barangayId: null });
    await member("user_2working", {
      role: BARANGAY_EMPLOYEE,
      barangayId: sanRoqueBarangayOne,
    });
    await asSanRoqueAdmin();

    const rows = await listed("barangayId=none");

    // The actor's own municipality-wide row has no barangay either, and that is
    // correct: the filter is "no barangay assigned", which is what the screen
    // shows, and the role is what tells the two facts apart.
    expect(rows.map((row) => row.clerkUserId).sort()).toEqual(["user_2admin", "user_2waiting"]);
  });

  it("sorts in the query, in both directions", async () => {
    await member("user_2a", { role: BARANGAY_ADMIN });
    await member("user_2b", { role: MUNICIPAL_EMPLOYEE });
    await asSanRoqueAdmin();

    const ascending = (await listed("sort=role&direction=asc")).map((row) => row.role);
    const descending = (await listed("sort=role&direction=desc")).map((row) => row.role);

    expect(ascending).toEqual([...ascending].sort());
    expect(descending).toEqual([...ascending].reverse());
  });

  it("pages in the query and says how many rows matched (§82)", async () => {
    for (const index of [1, 2, 3, 4, 5]) {
      await member(`user_2m${index}`);
    }
    await asSanRoqueAdmin();

    const first = (await (await list("sort=joined&limit=2")).json()) as ListBody;

    expect(first.data?.users).toHaveLength(2);
    // Six: the five members plus the signed-in administrator.
    expect(first.data?.total).toBe(6);

    const second = (await (await list("sort=joined&limit=2&offset=2")).json()) as ListBody;

    expect(second.data?.users).toHaveLength(2);
    expect(second.data?.total).toBe(6);
    // A page boundary that repeated or dropped a row would show up here: every
    // sort key has ties, and the id is the tiebreak (ADR-0003).
    expect(second.data?.users.map((row) => row.id)).not.toEqual(
      first.data?.users.map((row) => row.id),
    );
  });

  it("keeps a page inside §82's ceiling rather than answering with everything", async () => {
    await asSanRoqueAdmin();

    const response = await list("limit=5000");

    expect(response.status).toBe(422);
    expect(((await response.json()) as ErrorBody).error.code).toBe("VALIDATION_FAILED");
  });
});

describe("a barangay administrator reading the list (§21.3, §61)", () => {
  it("sees their own barangay's staff and not the municipality's", async () => {
    await member("user_2mine", {
      role: BARANGAY_EMPLOYEE,
      barangayId: sanRoqueBarangayOne,
    });
    await member("user_2theirs", {
      role: BARANGAY_EMPLOYEE,
      barangayId: sanRoqueBarangayTwo,
    });
    await member("user_2municipal", { role: MUNICIPAL_ADMIN });

    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      role: BARANGAY_ADMIN,
      permissions: [READ],
      barangayId: sanRoqueBarangayOne,
    });

    const rows = await listed();

    expect(rows.map((row) => row.clerkUserId).sort()).toEqual(["user_2admin", "user_2mine"]);
    // A row with no barangay belongs to the municipality and not to any
    // barangay, so it is not theirs to see (CODING_STANDARDS 1.4).
    expect(rows.map((row) => row.clerkUserId)).not.toContain("user_2municipal");
  });

  it("is refused every write (CODING_STANDARDS 1.3, 8.2)", async () => {
    const target = await member("user_2target", {
      role: BARANGAY_EMPLOYEE,
      barangayId: sanRoqueBarangayOne,
    });

    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      role: BARANGAY_ADMIN,
      permissions: [READ],
      barangayId: sanRoqueBarangayOne,
    });

    const assigned = await assign(target, {
      role: BARANGAY_EMPLOYEE,
      barangayId: sanRoqueBarangayTwo,
    });
    const deactivated = await setStatus(target, "INACTIVE");

    expect(assigned.status).toBe(403);
    expect(deactivated.status).toBe(403);
    expect((await rowOf(target)).barangayId).toBe(sanRoqueBarangayOne);
    expect(clerk.writes).toEqual([]);
    expect(await userAudit()).toHaveLength(0);
  });

  it("is refused the municipality-wide surface by the scope check as well (1.3)", async () => {
    const target = await member("user_2target", { barangayId: sanRoqueBarangayOne });

    // Every grant, and still refused: the scope is one barangay, and the
    // authority to change a membership is the municipality's (§56).
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      role: BARANGAY_ADMIN,
      permissions: ALL_GRANTS,
      barangayId: sanRoqueBarangayOne,
    });

    expect((await assign(target, { role: BARANGAY_EMPLOYEE, barangayId: null })).status).toBe(
      403,
    );
    expect((await setStatus(target, "INACTIVE")).status).toBe(403);
  });
});

describe("a municipal employee (§21.3, CODING_STANDARDS 8.2)", () => {
  it("is refused all of it", async () => {
    const target = await member("user_2target");

    // §21.3 grants them no user permission at all.
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      role: MUNICIPAL_EMPLOYEE,
      permissions: ["org:resident:read", "org:audit:read"],
    });

    expect((await list()).status).toBe(403);
    expect((await assign(target, { role: BARANGAY_EMPLOYEE, barangayId: null })).status).toBe(
      403,
    );
    expect((await setStatus(target, "INACTIVE")).status).toBe(403);
  });
});

describe("role and barangay as one operation (§56.1)", () => {
  it("writes MICS and Clerk, and audits the pair in one transaction (§46, §84)", async () => {
    const target = await member("user_2target", { role: BARANGAY_EMPLOYEE });

    await asSanRoqueAdmin();

    const response = await assign(target, {
      role: BARANGAY_ADMIN,
      barangayId: sanRoqueBarangayOne,
    });
    const { data } = (await response.json()) as UserBody;

    expect(response.status).toBe(200);
    expect(data?.role).toBe(BARANGAY_ADMIN);
    expect(data?.barangayId).toBe(sanRoqueBarangayOne);
    expect(data?.barangayName).toBeTruthy();

    // The role went to Clerk, addressed to the organization off the mirror row
    // rather than to anything the request named.
    expect(clerk.writes).toEqual([
      {
        kind: "update",
        organizationId: SAN_ROQUE_ORG,
        userId: "user_2target",
        role: BARANGAY_ADMIN,
      },
    ]);

    const [entry, ...rest] = await userAudit();

    expect(rest).toEqual([]);
    expect(entry!.action).toBe(USER_ASSIGNED);
    expect(entry!.entityId).toBe(target);
    // The actor's role *at the time*, so a later change to it does not rewrite
    // history (§46).
    expect(entry!.actorRole).toBe(MUNICIPAL_ADMIN);
    expect(entry!.actorId).toBeTruthy();
    expect(entry!.changedFields?.sort()).toEqual(["barangayId", "role"]);
    expect(entry!.previousValues).toMatchObject({
      role: BARANGAY_EMPLOYEE,
      barangayId: null,
    });
    expect(entry!.newValues).toMatchObject({
      role: BARANGAY_ADMIN,
      barangayId: sanRoqueBarangayOne,
    });
    expect(entry!.correlationId).toBe(CORRELATION_ID);
    expect(entry!.barangayId).toBe(sanRoqueBarangayOne);
  });

  it("audits only the half that moved", async () => {
    const target = await member("user_2target", {
      role: BARANGAY_EMPLOYEE,
      barangayId: sanRoqueBarangayOne,
    });

    await asSanRoqueAdmin();
    await assign(target, { role: BARANGAY_EMPLOYEE, barangayId: sanRoqueBarangayTwo });

    const [entry] = await userAudit();

    expect(entry!.changedFields).toEqual(["barangayId"]);
    // The role did not change, so Clerk was not written at all: there is
    // nothing to tell it.
    expect(clerk.writes).toEqual([]);
  });

  it("refuses a change to the state the row already holds (§46)", async () => {
    const target = await member("user_2target", {
      role: BARANGAY_ADMIN,
      barangayId: sanRoqueBarangayOne,
    });

    await asSanRoqueAdmin();

    const response = await assign(target, {
      role: BARANGAY_ADMIN,
      barangayId: sanRoqueBarangayOne,
    });

    expect(response.status).toBe(409);
    // An audit row naming no field is a mutation that did not happen.
    expect(await userAudit()).toHaveLength(0);
    expect(clerk.writes).toEqual([]);
  });

  it("clears an assignment, and that returns the user to no access (1.4)", async () => {
    const target = await member("user_2target", {
      role: BARANGAY_EMPLOYEE,
      barangayId: sanRoqueBarangayOne,
    });

    await asSanRoqueAdmin();

    const response = await assign(target, { role: BARANGAY_EMPLOYEE, barangayId: null });

    expect(response.status).toBe(200);
    expect((await rowOf(target)).barangayId).toBeNull();

    const [entry] = await userAudit();

    expect(entry!.newValues).toMatchObject({ barangayId: null });
  });

  it("refuses a barangay on a municipality-wide role rather than storing one", async () => {
    const target = await member("user_2target", { role: BARANGAY_EMPLOYEE });

    await asSanRoqueAdmin();

    const response = await assign(target, {
      role: MUNICIPAL_EMPLOYEE,
      barangayId: sanRoqueBarangayOne,
    });
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expect(body.error.fieldErrors?.barangayId).toMatch(/already covers every barangay/i);
    expect((await rowOf(target)).role).toBe(BARANGAY_EMPLOYEE);
    expect(clerk.writes).toEqual([]);
  });

  it("refuses another municipality's barangay as one that is simply not there (§15)", async () => {
    const target = await member("user_2target", { role: BARANGAY_EMPLOYEE });

    await asSanRoqueAdmin();

    const response = await assign(target, {
      role: BARANGAY_EMPLOYEE,
      barangayId: exampleCityBarangay,
    });
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    // Says nothing that would confirm the barangay exists somewhere else
    // (CODING_STANDARDS 7.2).
    expect(body.error.fieldErrors?.barangayId).toBe(
      "Choose one of this municipality's barangays.",
    );
    expect((await rowOf(target)).barangayId).toBeNull();
  });

  it("refuses a deactivated barangay, which accepts no records (§47)", async () => {
    const target = await member("user_2target", { role: BARANGAY_EMPLOYEE });

    await db
      .update(barangays)
      .set({ status: "INACTIVE" })
      .where(eq(barangays.id, sanRoqueBarangayOne));
    await asSanRoqueAdmin();

    const response = await assign(target, {
      role: BARANGAY_EMPLOYEE,
      barangayId: sanRoqueBarangayOne,
    });

    expect(response.status).toBe(422);
    expect(((await response.json()) as ErrorBody).error.fieldErrors?.barangayId).toMatch(
      /deactivated/i,
    );
  });

  it("refuses another municipality's user id as a missing one (§15)", async () => {
    const target = await member("user_2elsewhere", {
      municipalityId: exampleCityId,
      clerkOrgId: EXAMPLE_CITY_ORG,
    });

    await asSanRoqueAdmin();

    const response = await assign(target, { role: BARANGAY_EMPLOYEE, barangayId: null });

    expect(response.status).toBe(404);
    expect((await rowOf(target)).role).toBe(BARANGAY_EMPLOYEE);
    expect(clerk.writes).toEqual([]);
  });

  it("refuses an id that is not a UUID before it reaches a query", async () => {
    await asSanRoqueAdmin();

    const response = await assign("not-a-uuid", {
      role: BARANGAY_EMPLOYEE,
      barangayId: null,
    });

    expect(response.status).toBe(422);
  });

  it("refuses a role §21.2 does not declare", async () => {
    const target = await member("user_2target");

    await asSanRoqueAdmin();

    expect((await assign(target, { role: "org:mayor", barangayId: null })).status).toBe(422);
    expect(clerk.writes).toEqual([]);
  });

  it("bumps the mirror's ordering guard, so a webhook already in flight cannot undo it", async () => {
    const target = await member("user_2target", { role: BARANGAY_EMPLOYEE });
    const before = (await rowOf(target)).lastEventAt;

    await asSanRoqueAdmin();
    await assign(target, { role: BARANGAY_ADMIN, barangayId: null });

    // The newest assertion about the role there is (ADR-0005): an
    // `organizationMembership.updated` carrying the *old* role and an older
    // stamp is now ignored rather than applied.
    expect((await rowOf(target)).lastEventAt.getTime()).toBeGreaterThan(before.getTime());
  });
});

describe("what a partial failure leaves behind (§56.1, §84)", () => {
  it("rolls the whole assignment back when Clerk refuses the role, and says so", async () => {
    const target = await member("user_2target", {
      role: BARANGAY_EMPLOYEE,
      barangayId: sanRoqueBarangayOne,
    });

    await asSanRoqueAdmin();
    clerk.failWith = Object.assign(new Error("clerk is unreachable"), { status: 503 });

    const response = await assign(target, {
      role: BARANGAY_ADMIN,
      barangayId: sanRoqueBarangayTwo,
    });
    const body = (await response.json()) as ErrorBody;
    const row = await rowOf(target);

    // Nothing half-applied: MICS is where it was, and Clerk never took the
    // role.
    expect(row.role).toBe(BARANGAY_EMPLOYEE);
    expect(row.barangayId).toBe(sanRoqueBarangayOne);
    expect(await userAudit()).toHaveLength(0);

    // And the response says which half held — neither.
    expect(response.status).toBe(409);
    expect(body.error.fieldErrors?.role).toMatch(/could not be changed/i);
    expect(body.error.fieldErrors?.barangayId).toMatch(/rolled back/i);
  });

  it("leaves no audit row and no change when the audit write fails (5.3)", async () => {
    const target = await member("user_2target", { role: BARANGAY_EMPLOYEE });

    await asSanRoqueAdmin();
    audit.failWith = new Error("the audit row could not be written");

    const response = await assign(target, {
      role: BARANGAY_ADMIN,
      barangayId: sanRoqueBarangayOne,
    });
    const row = await rowOf(target);

    expect(response.status).toBe(500);
    expect(row.role).toBe(BARANGAY_EMPLOYEE);
    expect(row.barangayId).toBeNull();
    expect(await userAudit()).toHaveLength(0);
    // The audit row is written before Clerk is told anything, so a failure
    // there cannot leave the role changed in the system that cannot roll back.
    expect(clerk.writes).toEqual([]);
  });

  it("writes no audit row for a refused write (§46)", async () => {
    const target = await member("user_2target");

    await asSanRoqueAdmin();
    await assign(target, { role: MUNICIPAL_EMPLOYEE, barangayId: sanRoqueBarangayOne });

    expect(await userAudit()).toHaveLength(0);
  });
});

describe("deactivation (§56.2, §16.5)", () => {
  it("sets users.status and revokes the Clerk membership", async () => {
    const target = await member("user_2target", {
      role: BARANGAY_EMPLOYEE,
      barangayId: sanRoqueBarangayOne,
    });

    await asSanRoqueAdmin();

    const response = await setStatus(target, "INACTIVE");
    const { data } = (await response.json()) as ActivationBody;

    expect(response.status).toBe(200);
    expect(data?.membershipApplied).toBe(true);
    expect((await rowOf(target)).status).toBe("INACTIVE");
    expect(clerk.writes).toEqual([
      { kind: "delete", organizationId: SAN_ROQUE_ORG, userId: "user_2target" },
    ]);

    const [entry] = await userAudit();

    expect(entry!.action).toBe(USER_DEACTIVATED);
    expect(entry!.actorRole).toBe(MUNICIPAL_ADMIN);
    expect(entry!.changedFields).toEqual(["status"]);
    expect(entry!.previousValues).toMatchObject({ status: "ACTIVE" });
    expect(entry!.newValues).toMatchObject({ status: "INACTIVE" });
  });

  it("keeps the row, its barangay and its history — nothing is deleted (4.5, 4.6)", async () => {
    const target = await member("user_2target", {
      role: BARANGAY_EMPLOYEE,
      barangayId: sanRoqueBarangayOne,
    });

    await asSanRoqueAdmin();
    await setStatus(target, "INACTIVE");

    const row = await rowOf(target);

    expect(row.barangayId).toBe(sanRoqueBarangayOne);
    expect(row.clerkUserId).toBe("user_2target");
    expect(await userAudit()).toHaveLength(1);
  });

  it("stays closed when Clerk will not revoke, and reports the half that did not hold", async () => {
    const target = await member("user_2target");

    await asSanRoqueAdmin();
    clerk.failWith = Object.assign(new Error("clerk is unreachable"), { status: 503 });

    const response = await setStatus(target, "INACTIVE");
    const { data } = (await response.json()) as ActivationBody;

    // The half that closes the account held, and it is not rolled back:
    // reverting it because Clerk had a bad minute would leave a compromised
    // account open, which is the one outcome §56.2 exists to prevent.
    expect(response.status).toBe(200);
    expect(data?.membershipApplied).toBe(false);
    expect((await rowOf(target)).status).toBe("INACTIVE");
    expect(await userAudit()).toHaveLength(1);
  });

  it("rolls back when the audit row fails, leaving the account open (§84)", async () => {
    const target = await member("user_2target");

    await asSanRoqueAdmin();
    audit.failWith = new Error("the audit row could not be written");

    const response = await setStatus(target, "INACTIVE");

    expect(response.status).toBe(500);
    expect((await rowOf(target)).status).toBe("ACTIVE");
    expect(await userAudit()).toHaveLength(0);
    expect(clerk.writes).toEqual([]);
  });

  it("refuses a move to the state the account is already in", async () => {
    const target = await member("user_2target", { status: "INACTIVE" });

    await asSanRoqueAdmin();

    expect((await setStatus(target, "INACTIVE")).status).toBe(409);
    expect(await userAudit()).toHaveLength(0);
  });

  it("refuses a status outside the column's set", async () => {
    const target = await member("user_2target");

    await asSanRoqueAdmin();

    expect((await setStatus(target, "ARCHIVED")).status).toBe(422);
  });

  it("is refused to a caller without org:user:deactivate", async () => {
    const target = await member("user_2target");

    await asSanRoqueAdmin([READ, UPDATE]);

    expect((await setStatus(target, "INACTIVE")).status).toBe(403);
    expect((await rowOf(target)).status).toBe("ACTIVE");
    expect(clerk.writes).toEqual([]);
  });
});

describe("reactivation (§56.2)", () => {
  it("restores access without a new invitation, and without touching the barangay", async () => {
    const target = await member("user_2target", {
      role: BARANGAY_ADMIN,
      barangayId: sanRoqueBarangayOne,
      status: "INACTIVE",
    });

    await asSanRoqueAdmin();

    const response = await setStatus(target, "ACTIVE");
    const { data } = (await response.json()) as ActivationBody;
    const row = await rowOf(target);

    expect(response.status).toBe(200);
    expect(data?.membershipApplied).toBe(true);
    expect(row.status).toBe("ACTIVE");
    // The scope they left, not none: somebody back from leave comes back to
    // their barangay (§22.1).
    expect(row.barangayId).toBe(sanRoqueBarangayOne);
    expect(row.role).toBe(BARANGAY_ADMIN);

    // A membership put back at the role the mirror still held — not an
    // invitation, which is for somebody who has never been a member (§56.1).
    expect(clerk.writes).toEqual([
      {
        kind: "create",
        organizationId: SAN_ROQUE_ORG,
        userId: "user_2target",
        role: BARANGAY_ADMIN,
      },
    ]);

    const [entry] = await userAudit();

    expect(entry!.action).toBe(USER_REACTIVATED);
    expect(entry!.changedFields).toEqual(["status"]);
  });

  it("succeeds when Clerk still holds the membership a failed revoke left behind", async () => {
    const target = await member("user_2target", {
      role: BARANGAY_ADMIN,
      barangayId: sanRoqueBarangayOne,
      status: "INACTIVE",
    });

    await asSanRoqueAdmin();
    // What Clerk answers a `createOrganizationMembership` for somebody who is
    // already in the organization — the state a deactivation whose revoke
    // failed leaves behind. The reactivation of that account has to succeed.
    clerk.failKindWith = {
      kind: "create",
      error: Object.assign(new Error("already a member"), { status: 422 }),
    };

    const response = await setStatus(target, "ACTIVE");
    const { data } = (await response.json()) as ActivationBody;

    expect(response.status).toBe(200);
    expect(data?.membershipApplied).toBe(true);
    expect((await rowOf(target)).status).toBe("ACTIVE");
    // It fell through to setting the role, which is the state the restore
    // promises either way.
    expect(clerk.writes).toEqual([
      {
        kind: "update",
        organizationId: SAN_ROQUE_ORG,
        userId: "user_2target",
        role: BARANGAY_ADMIN,
      },
    ]);
  });

  it("does not read an unreachable Clerk as an existing membership (2.1)", async () => {
    const target = await member("user_2target", { status: "INACTIVE" });

    await asSanRoqueAdmin();
    // A rate limit or an expired secret must not be mistaken for "already
    // there", or a reactivation would report success having done nothing.
    clerk.failKindWith = {
      kind: "create",
      error: Object.assign(new Error("too many requests"), { status: 429 }),
    };

    expect((await setStatus(target, "ACTIVE")).status).toBe(500);
    expect((await rowOf(target)).status).toBe("INACTIVE");
  });

  it("rolls back when Clerk will not restore the membership, so nothing half-opens", async () => {
    const target = await member("user_2target", { status: "INACTIVE" });

    await asSanRoqueAdmin();
    clerk.failWith = Object.assign(new Error("clerk is unreachable"), { status: 503 });

    const response = await setStatus(target, "ACTIVE");

    // An opening change fails closed: an account must not read as active in
    // MICS while Clerk holds no membership for it.
    expect(response.status).toBe(500);
    expect((await rowOf(target)).status).toBe("INACTIVE");
    expect(await userAudit()).toHaveLength(0);
  });
});

describe("the last municipal_admin seat (§21.3)", () => {
  it("refuses the deactivation that would empty it", async () => {
    // The signed-in administrator is the only one.
    await asSanRoqueAdmin();

    const [self] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.municipalityId, sanRoqueId), eq(users.clerkUserId, ACTOR)));

    const response = await setStatus(self!.id, "INACTIVE");
    const body = (await response.json()) as ErrorBody;

    // A municipality with no active administrator has nobody who can invite
    // one: `org:user:invite` is that role's alone, and the platform's super
    // administrator is not a member of any tenant.
    expect(response.status).toBe(409);
    expect(body.error.fieldErrors?.role).toMatch(/only active administrator/i);
    expect((await rowOf(self!.id)).status).toBe("ACTIVE");
    expect(clerk.writes).toEqual([]);
  });

  it("refuses demoting the last one, which empties the same seat", async () => {
    await asSanRoqueAdmin();

    const [self] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.municipalityId, sanRoqueId), eq(users.clerkUserId, ACTOR)));

    const response = await assign(self!.id, {
      role: MUNICIPAL_EMPLOYEE,
      barangayId: null,
    });

    expect(response.status).toBe(409);
    expect((await rowOf(self!.id)).role).toBe(MUNICIPAL_ADMIN);
  });

  it("allows it once there is a second administrator", async () => {
    await member("user_2second", { role: MUNICIPAL_ADMIN });
    await asSanRoqueAdmin();

    const [self] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.municipalityId, sanRoqueId), eq(users.clerkUserId, ACTOR)));

    expect((await setStatus(self!.id, "INACTIVE")).status).toBe(200);
  });

  it("counts only its own municipality's seats", async () => {
    // Another municipality's administrators are not a fallback for this one.
    await member("user_2elsewhere", {
      role: MUNICIPAL_ADMIN,
      municipalityId: exampleCityId,
      clerkOrgId: EXAMPLE_CITY_ORG,
    });
    await asSanRoqueAdmin();

    const [self] = await db
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.municipalityId, sanRoqueId), eq(users.clerkUserId, ACTOR)));

    expect((await setStatus(self!.id, "INACTIVE")).status).toBe(409);
  });

  it("does not stand in the way of deactivating anybody else", async () => {
    const target = await member("user_2target", { role: BARANGAY_EMPLOYEE });

    await asSanRoqueAdmin();

    expect((await setStatus(target, "INACTIVE")).status).toBe(200);
  });
});

describe("what the change does to the user's own next request", () => {
  /**
   * A route handler built the only way routes are built, so what is observed is
   * the seam a real endpoint sits on (§62). It reports the scope the resolution
   * gave it, which is what §22.1's assignment is *for*.
   */
  const PROBE = apiRoute(async (context) =>
    apiSuccess({
      scope: context.scope?.kind ?? null,
      barangayId: context.scope?.kind === "BARANGAY" ? context.scope.barangayId : null,
    }),
  );

  type ProbeBody = { data?: { scope: string | null; barangayId: string | null } };

  /**
   * The signed-in session of the *subject* — with the claims Clerk minted
   * before the change, which is the point of §16.5: the token is not re-read
   * and cannot be, so the column has to be what decides.
   */
  function asSubject(role: string): void {
    beginRequest(SAN_ROQUE_HOST, "/api/probe");
    clerk.session = {
      userId: "user_2target",
      orgId: SAN_ROQUE_ORG,
      orgRole: role,
      orgPermissions: ["org:resident:read"],
    };
  }

  const probe = async () => PROBE(new Request(await readUrl("/api/probe")));

  it("resolves a BARANGAY scope after the assignment, and none before it", async () => {
    const target = await member("user_2target", { role: BARANGAY_EMPLOYEE, barangayId: null });

    asSubject(BARANGAY_EMPLOYEE);

    const before = (await (await probe()).json()) as ProbeBody;

    // §56.1: a role with no barangay resolves to no access rather than to all
    // of it (CODING_STANDARDS 1.4).
    expect(before.data?.scope).toBeNull();

    await asSanRoqueAdmin();
    expect(
      (await assign(target, { role: BARANGAY_EMPLOYEE, barangayId: sanRoqueBarangayTwo }))
        .status,
    ).toBe(200);

    asSubject(BARANGAY_EMPLOYEE);

    const after = (await (await probe()).json()) as ProbeBody;

    // Proven at the route-handler seam and not asserted about the row: the
    // assignment is what turns an unscoped member into a working one.
    expect(after.data?.scope).toBe("BARANGAY");
    expect(after.data?.barangayId).toBe(sanRoqueBarangayTwo);
  });

  it("narrows their reads to that barangay and no other", async () => {
    const target = await member("user_2target", {
      role: BARANGAY_ADMIN,
      barangayId: sanRoqueBarangayTwo,
    });
    await member("user_2neighbour", {
      role: BARANGAY_EMPLOYEE,
      barangayId: sanRoqueBarangayOne,
    });
    await member("user_2colleague", {
      role: BARANGAY_EMPLOYEE,
      barangayId: sanRoqueBarangayTwo,
    });

    void target;
    beginRequest(SAN_ROQUE_HOST, "/api/users");
    clerk.session = {
      userId: "user_2target",
      orgId: SAN_ROQUE_ORG,
      orgRole: BARANGAY_ADMIN,
      orgPermissions: [READ],
    };

    const rows = await listed();

    expect(rows.map((row) => row.clerkUserId).sort()).toEqual([
      "user_2colleague",
      "user_2target",
    ]);
  });

  it("returns them to no access when the assignment is cleared", async () => {
    const target = await member("user_2target", {
      role: BARANGAY_EMPLOYEE,
      barangayId: sanRoqueBarangayOne,
    });

    await asSanRoqueAdmin();
    await assign(target, { role: BARANGAY_EMPLOYEE, barangayId: null });

    asSubject(BARANGAY_EMPLOYEE);

    expect(((await (await probe()).json()) as ProbeBody).data?.scope).toBeNull();
  });

  it("refuses a deactivated user carrying a token minted before the change (§16.5)", async () => {
    const target = await member("user_2target", {
      role: BARANGAY_EMPLOYEE,
      barangayId: sanRoqueBarangayOne,
    });

    // The session is established first, so the claims below are the ones Clerk
    // minted while the account was still active. Nothing refreshes them.
    asSubject(BARANGAY_EMPLOYEE);
    expect(((await (await probe()).json()) as ProbeBody).data?.scope).toBe("BARANGAY");

    await asSanRoqueAdmin();
    expect((await setStatus(target, "INACTIVE")).status).toBe(200);

    // The same claims as a moment ago, asserting the same role in the same
    // organization: the token cannot know. `users.status` is what decides, and
    // it decides now rather than at the next refresh
    // (CODING_STANDARDS 1.8).
    asSubject(BARANGAY_EMPLOYEE);

    const response = await probe();

    // `FORBIDDEN`, which is what `REFUSAL_CODES` reports for
    // `ACCOUNT_INACTIVE`: it is a statement about the caller's own session and
    // discloses nothing about which municipalities exist, so it does not have
    // to be the shared `NOT_FOUND` the tenant refusals are.
    expect(response.status).toBe(403);
    expect(((await response.json()) as ErrorBody).error.code).toBe("FORBIDDEN");
  });

  it("lets them back in after a reactivation, on the same claims", async () => {
    const target = await member("user_2target", {
      role: BARANGAY_EMPLOYEE,
      barangayId: sanRoqueBarangayOne,
      status: "INACTIVE",
    });

    asSubject(BARANGAY_EMPLOYEE);
    expect((await probe()).status).toBe(403);

    await asSanRoqueAdmin();
    expect((await setStatus(target, "ACTIVE")).status).toBe(200);

    asSubject(BARANGAY_EMPLOYEE);

    const response = await probe();

    expect(response.status).toBe(200);
    expect(((await response.json()) as ProbeBody).data?.barangayId).toBe(sanRoqueBarangayOne);
  });
});

describe("the tenant is the hostname's and nothing else (§14, §80)", () => {
  it("ignores a tenant header naming another municipality", async () => {
    const target = await member("user_2elsewhere", {
      municipalityId: exampleCityId,
      clerkOrgId: EXAMPLE_CITY_ORG,
    });

    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      inbound: { "x-mics-municipality-id": exampleCityId },
    });

    // The proxy deletes inbound copies of the headers it sets
    // (CODING_STANDARDS 2.2), so the spoof reaches nothing.
    expect((await assign(target, { role: BARANGAY_EMPLOYEE, barangayId: null })).status).toBe(
      404,
    );
    expect((await listed()).map((row) => row.clerkUserId)).not.toContain("user_2elsewhere");
  });

  it("refuses a member of one municipality on another's hostname", async () => {
    const target = await member("user_2target");

    await mirrorMembership(db, {
      municipalityId: exampleCityId,
      clerkOrgId: EXAMPLE_CITY_ORG,
      clerkUserId: ACTOR,
      role: MUNICIPAL_ADMIN,
    });

    beginRequest(EXAMPLE_CITY_HOST, "/api/users");
    clerk.session = {
      userId: ACTOR,
      orgId: SAN_ROQUE_ORG,
      orgRole: MUNICIPAL_ADMIN,
      orgPermissions: ALL_GRANTS,
    };
    clerk.memberships = [];

    // Not a member of the hostname's organization, and the hostname wins
    // (§20.1, CODING_STANDARDS 1.7).
    expect((await assign(target, { role: BARANGAY_EMPLOYEE, barangayId: null }, EXAMPLE_CITY_HOST)).status).toBe(
      404,
    );
  });

  it("refuses the platform's own hostname, which has no staff to manage", async () => {
    const target = await member("user_2target");

    beginRequest(PLATFORM_HOST, "/api/users");
    clerk.session = {
      userId: ACTOR,
      orgId: undefined,
      orgRole: undefined,
      orgPermissions: undefined,
    };

    expect((await list()).status).toBe(404);
    expect((await assign(target, { role: BARANGAY_EMPLOYEE, barangayId: null }, PLATFORM_HOST)).status).toBe(
      404,
    );
  });
});
