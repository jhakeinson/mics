import { NextRequest } from "next/server";
import { eq, sql } from "drizzle-orm";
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
 * Ticket #57 end to end (PRD §55, §60, §47, §21.3): a municipal administrator
 * gives their municipality an interior, and the name they choose is theirs
 * alone inside it and nobody else's business beyond it.
 *
 * It runs against the local Postgres through the real route handlers, so §62's
 * pipeline, the permission and scope pairing (CODING_STANDARDS 1.3), the
 * transaction the audit row shares with its mutation (§84) and the error
 * contract (§85) are the production ones. Clerk is the one thing faked, at the
 * SDK boundary (§16.1), in the shape
 * `tests/integration/delegated-feature-flag-administration.test.ts` uses.
 *
 * The audit module is faked too, and only in the two cases that need it: an
 * audit row that fails to write has to take the change down with it, and there
 * is no input to a healthy database that produces that.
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
  memberships: [] as {
    organization: { id: string };
    role: string;
    permissions: string[];
  }[],
}));

/** Set for the cases about §84's other direction: the audit row failing. */
const audit = vi.hoisted(() => ({ failWith: null as Error | null }));

vi.mock("next/headers", () => ({
  headers: async () => request.headers,
}));

vi.mock("next/cache", () => ({
  // The route revalidates ADR-0004's tags after each write. Outside a Next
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

vi.mock("@clerk/nextjs/server", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();

  return {
    ...actual,
    auth: async () => clerk.session,
    clerkClient: async () => ({
      users: {
        getUser: async (userId: string) => ({
          id: userId,
          publicMetadata: clerk.publicMetadata,
        }),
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
const {
  BARANGAY_CREATED,
  BARANGAY_DEACTIVATED,
  BARANGAY_ENTITY_TYPE,
  BARANGAY_REACTIVATED,
  BARANGAY_UPDATED,
} = await import("@/modules/barangays");
const { GET: LIST, POST: CREATE } = await import("@/app/api/barangays/route");
const { PATCH: EDIT } = await import("@/app/api/barangays/[id]/route");
const { PUT: SET_STATUS } =
  await import("@/app/api/barangays/[id]/status/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "1c9d2f45-2b7e-4f0a-9c31-4f7a2d5b8e10";

const PLATFORM_HOST = "localhost:3000";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";

const MUNICIPAL_ADMIN = "org:municipal_admin";
const BARANGAY_ADMIN = "org:barangay_admin";

const READ = "org:barangay:read";
const CREATE_PERMISSION = "org:barangay:create";
const UPDATE = "org:barangay:update";
const ALL_GRANTS = [READ, CREATE_PERMISSION, UPDATE];

/** The name §60 is about: one almost every municipality in the country uses. */
const SHARED_NAME = "Barangay 1";

let sanRoqueId = "";
let exampleCityId = "";

type ErrorBody = {
  error: {
    code: string;
    message: string;
    correlationId: string;
    fieldErrors?: Record<string, string>;
  };
};

type BarangayBody = {
  data?: {
    id: string;
    name: string;
    psgcCode: string | null;
    status: string;
    address: string | null;
    contactInformation: string | null;
  };
};

type ListBody = { data?: { barangays: NonNullable<BarangayBody["data"]>[] } };

function beginRequest(
  host: string,
  path: string,
  inbound: Record<string, string> = {},
): void {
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
 * A signed-in member of one municipality, on that municipality's own hostname
 * — which is the only way a request to this surface exists (§14,
 * CODING_STANDARDS 1.1).
 */
async function signIn(options: {
  host: string;
  organizationId: string;
  path?: string;
  role?: string;
  permissions?: string[];
  inbound?: Record<string, string>;
  barangayId?: string | null;
}): Promise<void> {
  beginRequest(options.host, options.path ?? "/api/barangays", options.inbound);
  clerk.session = {
    userId: "user_2admin",
    orgId: options.organizationId,
    orgRole: options.role ?? MUNICIPAL_ADMIN,
    orgPermissions: options.permissions ?? ALL_GRANTS,
  };
  clerk.publicMetadata = {};

  // The mirror row behind the membership Clerk is asserting: since #59 session
  // resolution names its actor from `users`, and a tenant request with no row
  // is refused before this surface is reached (§16.2).
  await mirrorMembership(db, {
    municipalityId: options.organizationId === SAN_ROQUE_ORG ? sanRoqueId : exampleCityId,
    clerkOrgId: options.organizationId,
    clerkUserId: "user_2admin",
    role: options.role ?? MUNICIPAL_ADMIN,
    barangayId: options.barangayId ?? null,
  });
}

/** San Roque's own administrator, holding all three of §21.3's barangay grants. */
async function asSanRoqueAdmin(permissions: string[] = ALL_GRANTS): Promise<void> {
  await signIn({ host: SAN_ROQUE_HOST, organizationId: SAN_ROQUE_ORG, permissions });
}

async function asExampleCityAdmin(permissions: string[] = ALL_GRANTS): Promise<void> {
  await signIn({
    host: EXAMPLE_CITY_HOST,
    organizationId: EXAMPLE_CITY_ORG,
    permissions,
  });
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

const list = async () => LIST(new Request(await readUrl("/api/barangays")));

const listed = async (): Promise<NonNullable<BarangayBody["data"]>[]> => {
  const { data } = (await (await list()).json()) as ListBody;

  return data?.barangays ?? [];
};

const create = (body: unknown, host = SAN_ROQUE_HOST) =>
  CREATE(
    new Request(`http://${host}/api/barangays`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

const edit = (id: string, body: unknown, host = SAN_ROQUE_HOST) =>
  EDIT(
    new Request(`http://${host}/api/barangays/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) } as RouteContext<"/api/barangays/[id]">,
  );

const setStatus = (id: string, status: string, host = SAN_ROQUE_HOST) =>
  SET_STATUS(
    new Request(`http://${host}/api/barangays/${id}/status`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status }),
    }),
    {
      params: Promise.resolve({ id }),
    } as RouteContext<"/api/barangays/[id]/status">,
  );

/** A minimal valid create body, with a PSGC code unique per call. */
let psgcSequence = 0;
const barangayInput = (overrides: Record<string, unknown> = {}) => ({
  name: SHARED_NAME,
  psgcCode: `04848229${String(++psgcSequence).padStart(2, "0")}`,
  ...overrides,
});

const rowsOf = (municipalityId: string) =>
  db
    .select()
    .from(barangays)
    .where(eq(barangays.municipalityId, municipalityId))
    .orderBy(barangays.name, barangays.id);

const barangayAudit = () =>
  db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.entityType, BARANGAY_ENTITY_TYPE))
    .orderBy(auditLogs.createdAt, auditLogs.id);

/** Creates one barangay as San Roque's administrator and returns its row. */
async function createdBarangay(
  overrides: Record<string, unknown> = {},
): Promise<NonNullable<BarangayBody["data"]>> {
  await asSanRoqueAdmin();

  const response = await create(barangayInput(overrides));
  const { data } = (await response.json()) as BarangayBody;

  expect(response.status).toBe(201);

  return data!;
}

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
  clerk.session = {
    userId: null,
    orgId: undefined,
    orgRole: undefined,
    orgPermissions: undefined,
  };
  clerk.publicMetadata = {};
  clerk.memberships = [];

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
      db
        .update(municipalities)
        .set({ clerkOrgId })
        .where(eq(municipalities.id, id!)),
    ),
  );

  await db.delete(users);

  // The seed's own barangays would make every assertion below about a roster
  // rather than about the write under test; the fixture each case needs is the
  // one it creates. `tests/integration/seed.test.ts` covers the demo rows.
  await db.delete(barangays);
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

describe("a name unique only within a municipality (§60)", () => {
  it("accepts the same name in two municipalities", async () => {
    await createdBarangay();

    // The same name, a different tenant, and nothing else different: the
    // second municipality's setup must not be impossible because the first got
    // there first.
    await asExampleCityAdmin();

    const response = await create(barangayInput(), EXAMPLE_CITY_HOST);

    expect(response.status).toBe(201);
    expect((await rowsOf(sanRoqueId)).map((row) => row.name)).toEqual([
      SHARED_NAME,
    ]);
    expect((await rowsOf(exampleCityId)).map((row) => row.name)).toEqual([
      SHARED_NAME,
    ]);
  });

  it("refuses a duplicate inside one municipality as a field-level answer, not a 500", async () => {
    await createdBarangay();

    const response = await create(barangayInput());
    const body = (await response.json()) as ErrorBody;

    // 422 and `VALIDATION_FAILED`, because the administrator has to change
    // what they typed — not a 500, and not a `CONFLICT` whose own message
    // would tell them to reload (§85).
    expect(response.status).toBe(422);
    expect(body.error.code).toBe("VALIDATION_FAILED");
    // Against the field a form can show it on, saying which municipality the
    // clash is in.
    expect(body.error.fieldErrors).toEqual({
      name: "This municipality already has a barangay with this name.",
    });
    expect(body.error.correlationId).toBe(CORRELATION_ID);

    // Nothing was written, and nothing claims it was.
    expect(await rowsOf(sanRoqueId)).toHaveLength(1);
    expect((await barangayAudit()).map((entry) => entry.action)).toEqual([
      BARANGAY_CREATED,
    ]);
  });

  it("refuses a rename onto a name the municipality already uses", async () => {
    await createdBarangay();
    const second = await createdBarangay({ name: "Poblacion" });

    const response = await edit(second.id, { name: SHARED_NAME });
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expect(body.error.fieldErrors).toEqual({
      name: "This municipality already has a barangay with this name.",
    });
    // The edit rolled back whole: the row keeps its name and no
    // `barangay.updated` entry claims otherwise (§84).
    expect((await rowsOf(sanRoqueId)).map((row) => row.name).sort()).toEqual(
      [SHARED_NAME, "Poblacion"].sort(),
    );
    expect((await barangayAudit()).map((entry) => entry.action)).toEqual([
      BARANGAY_CREATED,
      BARANGAY_CREATED,
    ]);
  });

  it("refuses a PSGC code this municipality already uses, naming that field", async () => {
    const first = await createdBarangay();

    const response = await create({ name: "Poblacion", psgcCode: first.psgcCode });
    const body = (await response.json()) as ErrorBody;

    // A different constraint from the name's, so a different correction — and
    // the answer names the field it is about rather than saying only that
    // something conflicted.
    expect(response.status).toBe(422);
    expect(body.error.fieldErrors).toEqual({
      psgcCode: "This municipality already has a barangay with this PSGC code.",
    });
    expect(await rowsOf(sanRoqueId)).toHaveLength(1);
    expect((await barangayAudit()).map((entry) => entry.action)).toEqual([BARANGAY_CREATED]);
  });

  it("accepts the same PSGC code in another municipality, saying nothing about the first", async () => {
    // The code is scoped to the municipality deliberately: a refusal that said
    // "another barangay already uses this" would confirm a row exists in
    // another tenant, which §15 forbids as plainly as it forbids reading one
    // (CODING_STANDARDS 7.2, ADR-0015).
    const first = await createdBarangay();

    await asExampleCityAdmin();

    const response = await create(
      { name: "Poblacion", psgcCode: first.psgcCode },
      EXAMPLE_CITY_HOST,
    );

    expect(response.status).toBe(201);
    expect((await rowsOf(exampleCityId)).map((row) => row.psgcCode)).toEqual([
      first.psgcCode,
    ]);
  });
});

describe("managing the municipality's barangays (§55)", () => {
  it("creates one, and audits it in the same transaction (§46, §84)", async () => {
    const created = await createdBarangay({
      address: "Barangay Hall, Rizal Street",
      contactInformation: "barangay1@example.gov.ph",
    });

    expect(created).toMatchObject({
      name: SHARED_NAME,
      status: "ACTIVE",
      address: "Barangay Hall, Rizal Street",
      contactInformation: "barangay1@example.gov.ph",
    });

    const [row] = await rowsOf(sanRoqueId);

    // The municipality is the hostname's, written by the repository and not by
    // anything the caller sent (§14, CODING_STANDARDS 1.1).
    expect(row).toMatchObject({
      municipalityId: sanRoqueId,
      name: SHARED_NAME,
    });

    const [entry, ...rest] = await barangayAudit();

    expect(rest).toEqual([]);
    expect(entry).toMatchObject({
      municipalityId: sanRoqueId,
      // The event happened to a barangay, so §46's barangay scope is the row's
      // own id.
      barangayId: created.id,
      actorRole: MUNICIPAL_ADMIN,
      entityType: BARANGAY_ENTITY_TYPE,
      entityId: created.id,
      action: BARANGAY_CREATED,
      correlationId: CORRELATION_ID,
    });
    expect(entry!.changedFields).toEqual(
      expect.arrayContaining(["name", "psgcCode", "status"]),
    );
  });

  it("lists the municipality's own roster, by name", async () => {
    await createdBarangay({ name: "San Isidro" });
    await createdBarangay({ name: "Barangay 1" });
    await createdBarangay({ name: "Poblacion" });

    expect((await listed()).map((row) => row.name)).toEqual([
      "Barangay 1",
      "Poblacion",
      "San Isidro",
    ]);
  });

  it("corrects the details, and audits only what moved (§46)", async () => {
    const created = await createdBarangay({
      contactInformation: "old@example.gov.ph",
    });

    const response = await edit(created.id, {
      contactInformation: "new@example.gov.ph",
      // Sent unchanged: `buildAuditDiff` drops a key that was already equal,
      // so re-submitting a form records no field change for it.
      name: SHARED_NAME,
    });

    expect(response.status).toBe(200);

    const [row] = await rowsOf(sanRoqueId);

    expect(row).toMatchObject({
      contactInformation: "new@example.gov.ph",
      name: SHARED_NAME,
    });

    const [, entry] = await barangayAudit();

    expect(entry).toMatchObject({
      action: BARANGAY_UPDATED,
      barangayId: created.id,
      changedFields: ["contactInformation"],
      previousValues: { contactInformation: "old@example.gov.ph" },
      newValues: { contactInformation: "new@example.gov.ph" },
    });
  });

  it("clears a detail when the caller says null, and leaves an unsent one alone", async () => {
    const created = await createdBarangay({
      address: "Barangay Hall, Rizal Street",
      contactInformation: "barangay1@example.gov.ph",
    });

    await edit(created.id, { address: null });

    expect((await rowsOf(sanRoqueId))[0]).toMatchObject({
      address: null,
      // Not sent, so not cleared: §46's patch reading, shared by Drizzle and
      // the diff.
      contactInformation: "barangay1@example.gov.ph",
    });
  });

  it("refuses a patch that changes nothing", async () => {
    const created = await createdBarangay();

    // `VALIDATION_FAILED`: an empty patch would write an audit row naming no
    // field, which is a mutation that did not happen (§46).
    expect((await edit(created.id, {})).status).toBe(422);
    expect((await barangayAudit()).map((entry) => entry.action)).toEqual([
      BARANGAY_CREATED,
    ]);
  });

  it("refuses a body with no name and no code at all", async () => {
    await asSanRoqueAdmin();

    expect((await create({})).status).toBe(422);
    expect((await create({ name: "  " })).status).toBe(422);
    // §55's PSGC code is nine or ten digits, validated at the boundary
    // (CODING_STANDARDS 2.4).
    expect(
      (await create({ name: "Poblacion", psgcCode: "12345" })).status,
    ).toBe(422);
    expect(await rowsOf(sanRoqueId)).toEqual([]);
  });
});

describe("deactivation is a status change, never a delete (§47)", () => {
  it("keeps the row and its history, and is reversible", async () => {
    const created = await createdBarangay();

    const deactivated = await setStatus(created.id, "INACTIVE");

    expect(deactivated.status).toBe(200);
    expect(((await deactivated.json()) as BarangayBody).data).toMatchObject({
      status: "INACTIVE",
    });

    // The row is still there, still carrying every detail it had, and still
    // listed — a merged unit an administrator cannot see is one they cannot
    // reinstate.
    const [row] = await rowsOf(sanRoqueId);

    expect(row).toMatchObject({
      id: created.id,
      name: SHARED_NAME,
      psgcCode: created.psgcCode,
      status: "INACTIVE",
      createdAt: expect.any(Date),
    });
    expect((await listed()).map((entry) => entry.id)).toEqual([created.id]);

    // And its history stays put: the creation entry is untouched
    // (CODING_STANDARDS 4.6).
    const afterDeactivation = await barangayAudit();

    expect(afterDeactivation.map((entry) => entry.action)).toEqual([
      BARANGAY_CREATED,
      BARANGAY_DEACTIVATED,
    ]);
    expect(afterDeactivation[1]).toMatchObject({
      barangayId: created.id,
      previousValues: { status: "ACTIVE" },
      newValues: { status: "INACTIVE" },
      changedFields: ["status"],
    });

    const reactivated = await setStatus(created.id, "ACTIVE");

    expect(reactivated.status).toBe(200);
    expect((await rowsOf(sanRoqueId))[0]).toMatchObject({
      id: created.id,
      status: "ACTIVE",
    });
    expect((await barangayAudit()).map((entry) => entry.action)).toEqual([
      BARANGAY_CREATED,
      BARANGAY_DEACTIVATED,
      BARANGAY_REACTIVATED,
    ]);
  });

  it("still lets the details be corrected afterwards", async () => {
    const created = await createdBarangay();

    await setStatus(created.id, "INACTIVE");

    // Correcting the spelling of a unit that was merged away is exactly the
    // tidying an administrator does next; the deactivation is about new
    // records, not about the row being frozen.
    const response = await edit(created.id, { name: "Barangay 1 (merged)" });

    expect(response.status).toBe(200);
    expect((await rowsOf(sanRoqueId))[0]).toMatchObject({
      name: "Barangay 1 (merged)",
      status: "INACTIVE",
    });
  });

  it("refuses a move to the state the row is already in", async () => {
    const created = await createdBarangay();

    // Appending an audit row for a change that did not happen is what §46's
    // diff rules out.
    expect((await setStatus(created.id, "ACTIVE")).status).toBe(409);
    expect((await barangayAudit()).map((entry) => entry.action)).toEqual([
      BARANGAY_CREATED,
    ]);
  });

  it("refuses a status outside the column's set", async () => {
    const created = await createdBarangay();

    expect((await setStatus(created.id, "ARCHIVED")).status).toBe(422);
  });

  it("cascades to nothing: the other municipality's roster is untouched", async () => {
    const sanRoque = await createdBarangay();

    await asExampleCityAdmin();
    await create(barangayInput(), EXAMPLE_CITY_HOST);

    await asSanRoqueAdmin();
    await setStatus(sanRoque.id, "INACTIVE");

    expect((await rowsOf(exampleCityId)).map((row) => row.status)).toEqual([
      "ACTIVE",
    ]);
  });
});

describe("the write and its audit row commit together (§84, CODING_STANDARDS 5.3)", () => {
  it("leaves no barangay behind when the audit row fails", async () => {
    await asSanRoqueAdmin();
    audit.failWith = new Error("audit unavailable");

    await expect(create(barangayInput())).resolves.toMatchObject({
      status: 500,
    });

    expect(await rowsOf(sanRoqueId)).toEqual([]);
    expect(await barangayAudit()).toEqual([]);
  });

  it("rolls an edit back when the audit row fails", async () => {
    const created = await createdBarangay({
      contactInformation: "old@example.gov.ph",
    });

    audit.failWith = new Error("audit unavailable");

    await expect(
      edit(created.id, { contactInformation: "new@example.gov.ph" }),
    ).resolves.toMatchObject({ status: 500 });

    expect((await rowsOf(sanRoqueId))[0]).toMatchObject({
      contactInformation: "old@example.gov.ph",
    });
    expect((await barangayAudit()).map((entry) => entry.action)).toEqual([
      BARANGAY_CREATED,
    ]);
  });

  it("rolls a deactivation back when the audit row fails", async () => {
    const created = await createdBarangay();

    audit.failWith = new Error("audit unavailable");

    await expect(setStatus(created.id, "INACTIVE")).resolves.toMatchObject({
      status: 500,
    });

    expect((await rowsOf(sanRoqueId))[0]).toMatchObject({ status: "ACTIVE" });
    expect((await barangayAudit()).map((entry) => entry.action)).toEqual([
      BARANGAY_CREATED,
    ]);
  });

  it("writes no audit row for a refused write (§46)", async () => {
    // The other direction of the same guarantee: a mutation that never
    // happened leaves nothing in the trail claiming it did.
    await createdBarangay();

    await create(barangayInput());

    expect((await barangayAudit()).map((entry) => entry.action)).toEqual([
      BARANGAY_CREATED,
    ]);
  });
});

describe("what a caller may not do (CODING_STANDARDS 8.2)", () => {
  it("refuses a caller without org:barangay:read", async () => {
    await asSanRoqueAdmin([CREATE_PERMISSION, UPDATE]);

    expect((await list()).status).toBe(403);
  });

  it("refuses a caller without org:barangay:create", async () => {
    // The read and the update grants on their own reach no create: §21.3
    // separates all three.
    await asSanRoqueAdmin([READ, UPDATE]);

    const response = await create(barangayInput());

    expect(response.status).toBe(403);
    expect(await rowsOf(sanRoqueId)).toEqual([]);
    expect(await barangayAudit()).toEqual([]);
  });

  it("refuses a caller without org:barangay:update", async () => {
    const created = await createdBarangay();

    await asSanRoqueAdmin([READ, CREATE_PERMISSION]);

    expect((await edit(created.id, { name: "Poblacion" })).status).toBe(403);
    expect((await setStatus(created.id, "INACTIVE")).status).toBe(403);
    expect((await rowsOf(sanRoqueId))[0]).toMatchObject({
      name: SHARED_NAME,
      status: "ACTIVE",
    });
    expect((await barangayAudit()).map((entry) => entry.action)).toEqual([
      BARANGAY_CREATED,
    ]);
  });

  it("refuses a caller holding no barangay grant at all", async () => {
    const created = await createdBarangay();

    await asSanRoqueAdmin([]);

    // Authorization comes before any id or body is looked at, so the refusal
    // cannot be used to probe which barangays exist (CODING_STANDARDS 7.2).
    expect((await list()).status).toBe(403);
    expect((await create(barangayInput())).status).toBe(403);
    expect((await edit(created.id, { name: "Poblacion" })).status).toBe(403);
    expect((await setStatus(created.id, "INACTIVE")).status).toBe(403);
  });

  it("refuses a barangay-scoped actor on every handler (CODING_STANDARDS 1.3, 1.4)", async () => {
    const created = await createdBarangay();

    // A barangay is the *municipality's* record and carries no `barangay_id`,
    // so a barangay-scoped actor reaches none of them — and until a barangay is
    // assigned the scope is absent, which denies rather than widens. Holding
    // every grant changes nothing: the permission is only half of
    // authorization.
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      role: BARANGAY_ADMIN,
      permissions: ALL_GRANTS,
    });

    expect((await list()).status).toBe(403);
    expect((await create(barangayInput())).status).toBe(403);
    expect((await edit(created.id, { name: "Poblacion" })).status).toBe(403);
    expect((await setStatus(created.id, "INACTIVE")).status).toBe(403);
    expect(await rowsOf(sanRoqueId)).toHaveLength(1);
    expect((await barangayAudit()).map((entry) => entry.action)).toEqual([
      BARANGAY_CREATED,
    ]);
  });

  it("refuses another municipality's barangay id as a missing one (§15)", async () => {
    const sanRoque = await createdBarangay();

    await asExampleCityAdmin();

    // The predicate is the tenant's own, so the id matches no row — and the
    // refusal is the one an id naming nothing gets, because it must not confirm
    // that the record exists in another tenant (CODING_STANDARDS 7.2).
    const edited = await edit(
      sanRoque.id,
      { name: "Poblacion" },
      EXAMPLE_CITY_HOST,
    );
    const deactivated = await setStatus(
      sanRoque.id,
      "INACTIVE",
      EXAMPLE_CITY_HOST,
    );

    expect(edited.status).toBe(404);
    expect(deactivated.status).toBe(404);

    // Untouched, and Example City's roster still lists nothing of San Roque's.
    expect((await rowsOf(sanRoqueId))[0]).toMatchObject({
      name: SHARED_NAME,
      status: "ACTIVE",
    });
    expect(await listed()).toEqual([]);
  });

  it("writes its own municipality when the request names another", async () => {
    await asSanRoqueAdmin();

    // A `municipalityId` in the body is untrusted input and not a tenant
    // (CODING_STANDARDS 1.1). Nothing reads it, so the caller is not refused by
    // name: their own municipality gets the barangay, and Example City's roster
    // stays empty.
    const response = await create(
      barangayInput({ municipalityId: exampleCityId }),
    );

    expect(response.status).toBe(201);
    expect(await rowsOf(sanRoqueId)).toHaveLength(1);
    expect(await rowsOf(exampleCityId)).toEqual([]);

    const [entry] = await barangayAudit();

    expect(entry).toMatchObject({ municipalityId: sanRoqueId });
  });

  it("ignores a tenant header and a query parameter naming another municipality", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      // The header the proxy sets for itself, arriving from outside: deleted
      // before it is read, so it never becomes a tenant (§14, §80,
      // CODING_STANDARDS 2.2).
      inbound: { "x-mics-municipality-id": exampleCityId },
    });

    const response = await CREATE(
      new Request(
        `http://${SAN_ROQUE_HOST}/api/barangays?municipalityId=${exampleCityId}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(barangayInput()),
        },
      ),
    );

    expect(response.status).toBe(201);
    expect(await rowsOf(sanRoqueId)).toHaveLength(1);
    expect(await rowsOf(exampleCityId)).toEqual([]);
  });

  it("refuses a member of one municipality on another's hostname", async () => {
    // The nearest thing to "managing another municipality's barangays" that a
    // request can express: the actor's Clerk membership is San Roque's, the
    // hostname is Example City's, and §20's reconciliation resolves against the
    // hostname rather than the token (CODING_STANDARDS 1.7). They hold no
    // membership there, so they are refused.
    await signIn({ host: EXAMPLE_CITY_HOST, organizationId: SAN_ROQUE_ORG });
    clerk.memberships = [];

    expect((await list()).status).toBeGreaterThanOrEqual(400);
    expect(
      (await create(barangayInput(), EXAMPLE_CITY_HOST)).status,
    ).toBeGreaterThanOrEqual(400);
    expect(await rowsOf(exampleCityId)).toEqual([]);
    expect(await rowsOf(sanRoqueId)).toEqual([]);
    expect(await barangayAudit()).toEqual([]);
  });

  it("refuses the platform's own hostname, which has no municipality to manage", async () => {
    await signIn({ host: PLATFORM_HOST, organizationId: SAN_ROQUE_ORG });

    // A hostname with no tenant is refused as a missing record would be (§15,
    // CODING_STANDARDS 7.2).
    expect((await list()).status).toBe(404);
    expect((await create(barangayInput(), PLATFORM_HOST)).status).toBe(404);
  });

  it("refuses an id that is not a UUID before it reaches a query", async () => {
    await asSanRoqueAdmin();

    // A path segment is untrusted input: an unparseable id reaching Postgres
    // would be a driver error and a 500 rather than the contract's answer
    // (CODING_STANDARDS 2.1, 2.4).
    const response = await EDIT(
      new Request(`http://${SAN_ROQUE_HOST}/api/barangays/not-a-uuid`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Poblacion" }),
      }),
      {
        params: Promise.resolve({ id: "not-a-uuid" }),
      } as RouteContext<"/api/barangays/[id]">,
    );

    expect(response.status).toBe(422);
  });
});
