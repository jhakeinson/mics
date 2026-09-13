import { NextRequest } from "next/server";
import { and, asc, eq, sql } from "drizzle-orm";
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
  residentCodeCounters,
  residents,
  systemSettings,
  users,
} from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

/**
 * Ticket #97 end to end (PRD §47, §46, §79, §84, §33, §85, §21.3): a barangay
 * administrator archives a record with a reason, the registry stops counting
 * it, its own page still explains it, and a restore puts it back.
 *
 * It runs against the local Postgres through the real route handlers, so the
 * permission and scope pairing (CODING_STANDARDS 1.3), the §33 gate, the
 * transaction the audit row shares with its mutation (§84) and the error
 * contract (§85) are the production ones. Clerk is faked at the SDK boundary
 * (§16.1) in the shape `tests/integration/resident-edit.test.ts` uses, and the
 * fixtures are that suite's, because #97's subject is the *same* records #73
 * filed and #74 corrected.
 *
 * The audit module is faked in the one case that needs it: an audit row that
 * fails to write has to take §47's four columns down with it, and there is no
 * input to a healthy database that produces that.
 *
 * The four things this suite is for, none of which a unit test can reach:
 *
 * - **What §47's columns hold after each write.** Four together on the way in,
 *   three cleared on the way out, and a status that agrees with `deleted_at`
 *   at every point — the pairing CODING_STANDARDS 4.5 asks for is a property
 *   of rows, and is asserted against them.
 * - **That an archived resident leaves the register.** The list, its total and
 *   §51's search are asked through the same route the screen reads, so
 *   "disappears from default lists, counts and search" is demonstrated rather
 *   than argued from the predicate.
 * - **§78's matrix on two new permissions.** A barangay employee holds neither
 *   `org:resident:archive` nor `org:resident:restore`, and the denial is what
 *   CODING_STANDARDS 8.2 asks for rather than the approval alone.
 * - **§79 on two new routes**, which is what keeps an archive from being a way
 *   to find out that a resident exists in another barangay.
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

/** Set for §84's other direction: the audit row failing. */
const audit = vi.hoisted(() => ({ failWith: null as Error | null }));

vi.mock("next/headers", () => ({
  headers: async () => request.headers,
}));

/**
 * ADR-0004's invalidation, captured rather than discarded: "saving revalidates
 * the tenant's cached resident reads" is one of #74's acceptance criteria, and
 * a no-op mock would leave it the one nothing asserts.
 */
const revalidated = vi.hoisted(() => [] as string[]);

vi.mock("next/cache", () => ({
  revalidateTag: (tag: string) => {
    revalidated.push(tag);
  },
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
const { featureFlagRowCache } = await import("@/modules/feature-flags/source");
const {
  RESIDENT_ARCHIVED,
  RESIDENT_ENTITY_TYPE,
  RESIDENT_REGISTRY_FLAG,
  RESIDENT_RESTORED,
  RESIDENT_UPDATED,
} = await import("@/modules/residents");
const { POST: REGISTER, GET: LIST_RESIDENTS } = await import(
  "@/app/api/residents/route"
);
const { GET: READ_RESIDENT, PATCH: EDIT_RESIDENT } = await import(
  "@/app/api/residents/[id]/route"
);
const { POST: ARCHIVE_RESIDENT } = await import(
  "@/app/api/residents/[id]/archive/route"
);
const { POST: RESTORE_RESIDENT } = await import(
  "@/app/api/residents/[id]/restore/route"
);
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "6d1f0f3c-2a44-4a6e-9b2f-7c8d1e4a5b60";

const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";

const BARANGAY_EMPLOYEE = "org:barangay_employee";
const MUNICIPAL_EMPLOYEE = "org:municipal_employee";
const MUNICIPAL_ADMIN = "org:municipal_admin";
const BARANGAY_ADMIN = "org:barangay_admin";

const READ = "org:resident:read";
const CREATE = "org:resident:create";
const UPDATE = "org:resident:update";
const ARCHIVE = "org:resident:archive";
const RESTORE = "org:resident:restore";

/**
 * §21.3's grant for a barangay **employee**, and the denial half of this
 * suite: the two lifecycle keys are deliberately absent, because §47's soft
 * delete is the administrator's (`src/lib/authorization/role-matrix.ts`).
 */
const BARANGAY_GRANTS = [READ, CREATE, UPDATE];
/** Their administrator: the same three, plus the two §47 needs. */
const BARANGAY_ADMIN_GRANTS = [READ, CREATE, UPDATE, ARCHIVE, RESTORE];
/** §78's "reads every barangay, mutates none". */
const MUNICIPAL_EMPLOYEE_GRANTS = [READ];

/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT = "test";

/** The sentence every archive in this suite gives, so an assertion on the
 * column, the payload and the audit row is an assertion on one value. */
const ARCHIVE_REASON = "Moved to Cebu City in March.";

/** A UUID v7 that names nothing, for the half of §79 that is not a real row. */
const UNKNOWN_ID = "0192f0e1-4c2a-7f3b-8a11-0000000000ff";

let sanRoqueId = "";
let exampleCityId = "";
let barangayOne = "";
let poblacion = "";
let exampleCityBarangay = "";

type ErrorBody = {
  error?: {
    code: string;
    message: string;
    correlationId: string;
    fieldErrors?: Record<string, string>;
  };
};

type ListBody = ErrorBody & {
  data?: {
    residents: { id: string; status: string }[];
    total: number;
  };
};

type ResidentBody = ErrorBody & {
  data?: {
    id: string;
    residentCode: string;
    barangayId: string;
    barangayName: string;
    firstName: string;
    middleName: string | null;
    lastName: string;
    suffix: string | null;
    dateOfBirth: string;
    citizenship: string;
    street: string | null;
    email: string | null;
    status: string;
    updatedAt: string;
    mobileNumber?: string | null;
    classification?: { age: number; ageGroup: string };
    archived?: { at: string; by: string | null; reason: string | null } | null;
  };
};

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
        ...inbound,
      }),
    }),
  );

  headers.set(CORRELATION_HEADER, CORRELATION_ID);

  request.scope = {};
  request.headers = headers;
}

async function signIn(options: {
  host: string;
  organizationId: string;
  clerkUserId?: string;
  path?: string;
  role?: string;
  permissions?: string[];
  barangayId?: string | null;
  inbound?: Record<string, string>;
}): Promise<void> {
  const clerkUserId = options.clerkUserId ?? "user_2clerk";

  beginRequest(options.host, options.path ?? "/api/residents", options.inbound);
  clerk.session = {
    userId: clerkUserId,
    orgId: options.organizationId,
    orgRole: options.role ?? BARANGAY_EMPLOYEE,
    orgPermissions: options.permissions ?? BARANGAY_GRANTS,
  };
  clerk.publicMetadata = {};

  await mirrorMembership(db, {
    clerkOrgId: options.organizationId,
    clerkUserId,
    role: options.role ?? BARANGAY_EMPLOYEE,
    barangayId: options.barangayId ?? null,
  });
}

/** San Roque's Barangay 1 employee: the actor #74 is written about. */
const asBarangayOneEmployee = (permissions: string[] = BARANGAY_GRANTS) =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2barangay_one",
    barangayId: barangayOne,
    permissions,
  });

/** A colleague one barangay over, in the same municipality. */
const asPoblacionEmployee = () =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2poblacion",
    barangayId: poblacion,
  });

/** §78's municipal employee: municipality-wide scope, no resident write. */
const asMunicipalEmployee = () =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2municipal",
    role: MUNICIPAL_EMPLOYEE,
    permissions: MUNICIPAL_EMPLOYEE_GRANTS,
  });

/** The tenant's administrator: every §21.3 grant, and a municipality-wide scope. */
const asMunicipalAdmin = () =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2admin",
    role: MUNICIPAL_ADMIN,
    permissions: BARANGAY_ADMIN_GRANTS,
  });

/**
 * Barangay 1's administrator: §47's actor, scoped to the one barangay the
 * records under test are filed in.
 */
const asBarangayOneAdmin = (permissions: string[] = BARANGAY_ADMIN_GRANTS) =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2barangay_one_admin",
    role: BARANGAY_ADMIN,
    barangayId: barangayOne,
    permissions,
  });

/**
 * Poblacion's administrator: every grant §47 needs, and none of Barangay 1's
 * rows in scope (§61).
 */
const asPoblacionAdmin = () =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2poblacion_admin",
    role: BARANGAY_ADMIN,
    barangayId: poblacion,
    permissions: BARANGAY_ADMIN_GRANTS,
  });

const asExampleCityEmployee = () =>
  signIn({
    host: EXAMPLE_CITY_HOST,
    organizationId: EXAMPLE_CITY_ORG,
    clerkUserId: "user_2examplecity",
    barangayId: exampleCityBarangay,
  });

function capability(municipalityId: string, enabled: boolean) {
  featureFlagRowCache.clear();

  return db
    .insert(featureFlags)
    .values({
      key: RESIDENT_REGISTRY_FLAG,
      municipalityId,
      environment: ENVIRONMENT,
      enabled,
    })
    .onConflictDoUpdate({
      target: [featureFlags.key, featureFlags.municipalityId, featureFlags.environment],
      set: { enabled },
    });
}

/** The five §39 requires, plus whatever the case is about. */
const residentInput = (overrides: Record<string, unknown> = {}) => ({
  firstName: "Juan",
  middleName: "Santos",
  lastName: "Dela Cruz",
  dateOfBirth: "1990-01-15",
  sex: "MALE",
  civilStatus: "SINGLE",
  ...overrides,
});

const register = (body: unknown, host = SAN_ROQUE_HOST) =>
  REGISTER(
    new Request(`http://${host}/api/residents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

/**
 * An archive as one arrives: `POST` to the named sub-resource, a JSON body
 * carrying the reason, and **no scope key** — the key discriminates cached
 * reads, and a mutation is not one (ADR-0004).
 *
 * `body` is `unknown` rather than the contract's type, because half of what
 * this suite asserts is what the route does with a body the contract refuses.
 */
function archive(
  id: string,
  body: unknown = { reason: ARCHIVE_REASON },
): Promise<Response> {
  const host = request.headers.get("host");

  return ARCHIVE_RESIDENT(
    new Request(`http://${host}/api/residents/${id}/archive`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) } as RouteContext<"/api/residents/[id]/archive">,
  );
}

/** A restore as one arrives: `POST`, and nothing to say. */
function restore(id: string): Promise<Response> {
  const host = request.headers.get("host");

  return RESTORE_RESIDENT(
    new Request(`http://${host}/api/residents/${id}/restore`, { method: "POST" }),
    { params: Promise.resolve({ id }) } as RouteContext<"/api/residents/[id]/restore">,
  );
}

/**
 * §50's list as the screen reads it, with ADR-0004's scope key.
 *
 * The route rather than the repository, because "an archived resident
 * disappears from default lists, counts and search" is a claim about what a
 * person is served — and the total beside the rows is the half a query over
 * the rows alone would not catch.
 */
async function listResidents(params: Record<string, string> = {}): Promise<ListBody> {
  const url = new URL(`http://${request.headers.get("host")}/api/residents`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  for (const [name, value] of Object.entries(params)) {
    url.searchParams.set(name, value);
  }

  return (await (await LIST_RESIDENTS(new Request(url))).json()) as ListBody;
}

/**
 * An edit as one arrives: `PATCH`, a JSON body, and **no scope key** — the key
 * discriminates cached reads, and a mutation is not one (ADR-0004).
 */
function edit(id: string, body: unknown): Promise<Response> {
  const host = request.headers.get("host");

  return EDIT_RESIDENT(
    new Request(`http://${host}/api/residents/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) } as RouteContext<"/api/residents/[id]">,
  );
}

/** A read as one arrives: with ADR-0004's scope key. */
async function readResident(id: string): Promise<Response> {
  const url = new URL(`http://${request.headers.get("host")}/api/residents/${id}`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return READ_RESIDENT(new Request(url), {
    params: Promise.resolve({ id }),
  } as RouteContext<"/api/residents/[id]">);
}

const rowById = async (id: string) => {
  const [row] = await db.select().from(residents).where(eq(residents.id, id));

  return row!;
};

const residentAudit = () =>
  db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.entityType, RESIDENT_ENTITY_TYPE))
    .orderBy(asc(auditLogs.createdAt), asc(auditLogs.id));

/** The trail of edits only — the creation row is #73's and is always first. */
const editAudit = async () =>
  (await residentAudit()).filter((entry) => entry.action === RESIDENT_UPDATED);

/** §47's own two events, in the order they were written. */
const lifecycleAudit = async () =>
  (await residentAudit()).filter(
    (entry) => entry.action === RESIDENT_ARCHIVED || entry.action === RESIDENT_RESTORED,
  );

/** Registers one resident as Barangay 1's employee and returns the payload. */
async function registeredResident(
  overrides: Record<string, unknown> = {},
): Promise<NonNullable<ResidentBody["data"]>> {
  await asBarangayOneEmployee();

  const response = await register(residentInput(overrides));
  // #92 made `POST /api/residents` answer a discriminated union: §45 has two
  // endings and only one of them is a record. Asserting the arm rather than
  // reaching past it means a fixture that silently started coming back
  // `DUPLICATES_FOUND` fails here, where it is legible, instead of further
  // down as an archive of `undefined`.
  const { data } = (await response.json()) as ErrorBody & {
    data?:
      | { outcome: "REGISTERED"; resident: NonNullable<ResidentBody["data"]> }
      | { outcome: "DUPLICATES_FOUND" };
  };

  expect(response.status).toBe(201);
  expect(data?.outcome).toBe("REGISTERED");

  return (data as { outcome: "REGISTERED"; resident: NonNullable<ResidentBody["data"]> })
    .resident;
}

async function barangayIdNamed(
  municipalityId: string,
  name: string,
): Promise<string> {
  const [row] = await db
    .select({ id: barangays.id })
    .from(barangays)
    .where(and(eq(barangays.municipalityId, municipalityId), eq(barangays.name, name)));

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
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings}, ${featureFlags}, ${barangays}, ${residents}, ${residentCodeCounters} cascade`,
  );
  await seed(db);
  featureFlagRowCache.clear();

  audit.failWith = null;
  revalidated.length = 0;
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

  [barangayOne, poblacion, exampleCityBarangay] = await Promise.all([
    barangayIdNamed(sanRoqueId, "Barangay 1"),
    barangayIdNamed(sanRoqueId, "Poblacion"),
    barangayIdNamed(exampleCityId, "Barangay 1"),
  ]);

  await capability(sanRoqueId, true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});


/**
 * Registers a resident and archives it as Barangay 1's administrator, leaving
 * the session signed in as that administrator.
 *
 * Both halves are asserted, so a case about what happens *after* an archive
 * cannot quietly be running against a record that was never archived.
 */
async function archivedResident(
  overrides: Record<string, unknown> = {},
): Promise<NonNullable<ResidentBody["data"]>> {
  const created = await registeredResident(overrides);

  await asBarangayOneAdmin();

  const response = await archive(created.id);
  const { data } = (await response.json()) as ResidentBody;

  expect(response.status).toBe(200);

  return data!;
}

describe("archiving requires a permission and a reason (§47, §21.3, §85)", () => {
  it("writes §47's four columns together and answers with the archived record", async () => {
    const created = await registeredResident();

    await asBarangayOneAdmin();

    const response = await archive(created.id);
    const body = (await response.json()) as ResidentBody;

    expect(response.status).toBe(200);
    expect(body.data?.status).toBe("ARCHIVED");
    expect(body.data?.archived?.reason).toBe(ARCHIVE_REASON);
    // The archiver as a person can be looked up by: the Clerk id §56's roster
    // prints, because §16.2's mirror carries no name.
    expect(body.data?.archived?.by).toBe("user_2barangay_one_admin");

    const row = await rowById(created.id);

    // Together or not at all (CODING_STANDARDS 4.5): there is no reading in
    // which the status moved and the three columns did not.
    expect(row.status).toBe("ARCHIVED");
    expect(row.deletedAt).toBeInstanceOf(Date);
    expect(row.deletionReason).toBe(ARCHIVE_REASON);
    expect(row.deletedBy).not.toBeNull();
  });

  it("refuses a blank reason as a validation failure, and writes nothing", async () => {
    const created = await registeredResident();
    const before = await rowById(created.id);

    await asBarangayOneAdmin();
    revalidated.length = 0;

    // Whitespace, not an empty string: the contract trims before it counts, so
    // "   " is not a reason and reaches the same refusal a missing key does.
    const response = await archive(created.id, { reason: "   " });
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expect(body.error?.code).toBe("VALIDATION_FAILED");
    // Not a generic 400 and not a `CONFLICT`: the caller has an input to
    // correct, which is what §85's `VALIDATION_FAILED` means (ADR-0015).
    expect(await rowById(created.id)).toEqual(before);
    expect(await lifecycleAudit()).toEqual([]);
    expect(revalidated).toEqual([]);
  });

  it("refuses a body with no reason at all, on the same code", async () => {
    const created = await registeredResident();

    await asBarangayOneAdmin();

    expect((await archive(created.id, {})).status).toBe(422);
    expect((await rowById(created.id)).deletedAt).toBeNull();
  });

  it("refuses a barangay employee, who holds neither lifecycle permission (§21.3)", async () => {
    const created = await registeredResident();

    // The employee's own three grants, which is what §21.3 gives them: §47's
    // soft delete is their administrator's.
    await asBarangayOneEmployee();

    const response = await archive(created.id);
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(403);
    expect(body.error?.code).toBe("FORBIDDEN");
    expect((await rowById(created.id)).deletedAt).toBeNull();
  });

  it("refuses §78's municipal employee, who mutates nothing", async () => {
    const created = await registeredResident();

    await asMunicipalEmployee();

    expect((await archive(created.id)).status).toBe(403);
    expect((await rowById(created.id)).deletedAt).toBeNull();
  });

  it("lets a municipal administrator archive across barangays", async () => {
    const created = await registeredResident();

    // Municipality-wide scope: the record is Barangay 1's and the actor is
    // nobody's barangay, which `actorScoped` reads as the whole tenant (§61).
    await asMunicipalAdmin();

    expect((await archive(created.id)).status).toBe(200);
    expect((await rowById(created.id)).status).toBe("ARCHIVED");
  });

  it("is refused for another barangay's record exactly as an unknown id is (§79)", async () => {
    const created = await registeredResident();

    // Poblacion's administrator holds both lifecycle permissions and reaches
    // none of Barangay 1's rows: the permission is *may they do this at all*
    // and the scope is *to which rows* (§22.1, CODING_STANDARDS 1.3).
    await asPoblacionAdmin();

    const known = await archive(created.id);
    const unknown = await archive(UNKNOWN_ID);

    expect(known.status).toBe(404);
    expect(unknown.status).toBe(404);
    // Identical, so an archive cannot be used to find out that a resident
    // exists in a barangay this actor cannot read (§15, CODING_STANDARDS 7.2).
    expect(await known.clone().json()).toEqual(await unknown.clone().json());
    expect((await rowById(created.id)).deletedAt).toBeNull();
  });

  it("refuses archiving a record that is already archived, rather than overwriting the reason", async () => {
    const created = await archivedResident();
    const before = await rowById(created.id);

    const response = await archive(created.id, { reason: "A second opinion" });
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(409);
    expect(body.error?.code).toBe("CONFLICT");
    // The first archiver and the first reason survive, which is the whole
    // point of refusing: a soft delete nobody can explain is what §47 avoids.
    expect(await rowById(created.id)).toEqual(before);
    expect(await lifecycleAudit()).toHaveLength(1);
  });
});

describe("an archived resident leaves the register (§47, §50, §51, §52)", () => {
  it("is gone from the default list and from its total", async () => {
    const created = await archivedResident();

    const list = await listResidents();

    expect(list.data?.residents.map((row) => row.id)).not.toContain(created.id);
    // The count is its own query over the same predicate, so a resident
    // dropped from the rows and left in the total would be a screen reporting
    // "showing 0 of 1" — which is why both are asserted.
    expect(list.data?.total).toBe(0);
  });

  it("is gone from §51's search, whatever the term matched before", async () => {
    const created = await archivedResident();

    expect((await listResidents({ q: "Dela Cruz" })).data?.total).toBe(0);
    // The resident code is the exact reading, and it finds nothing either: the
    // lifecycle predicate is applied to every reading of a term, not to the
    // name path alone (§51).
    expect((await listResidents({ q: created.residentCode })).data?.total).toBe(0);
  });

  it("is still listed by §52's deliberate archived filter", async () => {
    const created = await archivedResident();

    const list = await listResidents({ status: "ARCHIVED" });

    expect(list.data?.residents.map((row) => row.id)).toEqual([created.id]);
    expect(list.data?.total).toBe(1);
  });

  it("is not in §52's ACTIVE filter either", async () => {
    const created = await archivedResident();

    expect((await listResidents({ status: "ACTIVE" })).data?.residents ?? []).toEqual([]);
    expect(created.status).toBe("ARCHIVED");
  });
});

describe("an archived record's own page (§39, §47, §79; closing #79's asymmetry)", () => {
  it("is readable by the reader who could list it, and says who, when and why", async () => {
    const created = await archivedResident();

    // The barangay's *employee*, who may not archive and may still read: the
    // page opens to exactly the readers who could already list the record.
    await asBarangayOneEmployee();

    const response = await readResident(created.id);
    const body = (await response.json()) as ResidentBody;

    expect(response.status).toBe(200);
    expect(body.data?.status).toBe("ARCHIVED");
    expect(body.data?.archived?.reason).toBe(ARCHIVE_REASON);
    expect(body.data?.archived?.by).toBe("user_2barangay_one_admin");
    expect(Date.parse(body.data!.archived!.at)).not.toBeNaN();
  });

  it("carries no archival for a record in circulation", async () => {
    const created = await registeredResident();

    const body = (await (await readResident(created.id)).json()) as ResidentBody;

    // `null` and not an object of nulls: one question, one answer (§47).
    expect(body.data?.archived).toBeNull();
  });

  it("is refused to a colleague in another barangay, exactly as an unknown id is (§79)", async () => {
    const created = await archivedResident();

    await asPoblacionEmployee();

    const known = await readResident(created.id);
    const unknown = await readResident(UNKNOWN_ID);

    expect(known.status).toBe(404);
    expect(unknown.status).toBe(404);
    // Identical, so nothing about the archived record's existence is
    // recoverable from the refusal (§15, CODING_STANDARDS 7.2).
    expect(await known.clone().json()).toEqual(await unknown.clone().json());
  });

  it("offers no edit: the patch is refused on the record's state", async () => {
    const created = await archivedResident();
    const before = await rowById(created.id);

    await asBarangayOneEmployee();

    const response = await edit(created.id, { street: "Mabini Street" });
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(409);
    expect(body.error?.code).toBe("CONFLICT");
    expect(await rowById(created.id)).toEqual(before);
    expect(await editAudit()).toEqual([]);
  });
});

describe("restoring is its own action on its own permission (§47, §21.3)", () => {
  it("clears §47's three columns and returns the record to ACTIVE", async () => {
    const created = await archivedResident();

    const response = await restore(created.id);
    const body = (await response.json()) as ResidentBody;

    expect(response.status).toBe(200);
    expect(body.data?.status).toBe("ACTIVE");
    expect(body.data?.archived).toBeNull();

    const row = await rowById(created.id);

    expect(row.status).toBe("ACTIVE");
    expect(row.deletedAt).toBeNull();
    expect(row.deletedBy).toBeNull();
    expect(row.deletionReason).toBeNull();
  });

  it("puts the resident back into the default list and its total", async () => {
    const created = await archivedResident();

    expect((await restore(created.id)).status).toBe(200);

    const list = await listResidents();

    expect(list.data?.residents.map((row) => row.id)).toEqual([created.id]);
    expect(list.data?.total).toBe(1);
  });

  it("refuses a barangay employee (§21.3's org:resident:restore)", async () => {
    const created = await archivedResident();

    await asBarangayOneEmployee();

    const response = await restore(created.id);

    expect(response.status).toBe(403);
    expect(((await response.json()) as ErrorBody).error?.code).toBe("FORBIDDEN");
    expect((await rowById(created.id)).deletedAt).not.toBeNull();
  });

  it("refuses an actor holding only org:resident:update, so it is not an edit", async () => {
    const created = await archivedResident();

    // The archive's holder without the restore's, which the matrix does not
    // produce today — asked anyway, because §21.3 declares two keys and this
    // is what having two means (ADR-0014).
    await asBarangayOneAdmin([READ, CREATE, UPDATE, ARCHIVE]);

    expect((await restore(created.id)).status).toBe(403);
    expect((await rowById(created.id)).deletedAt).not.toBeNull();
  });

  it("refuses restoring a record that is not archived, rather than doing nothing", async () => {
    const created = await registeredResident();
    const before = await rowById(created.id);

    await asBarangayOneAdmin();
    revalidated.length = 0;

    const response = await restore(created.id);
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(409);
    expect(body.error?.code).toBe("CONFLICT");
    // A 200 here would report a restoration that did not happen, and would
    // append an audit row saying a record came back from a state it was never
    // in (§46).
    expect(await rowById(created.id)).toEqual(before);
    expect(await lifecycleAudit()).toEqual([]);
    expect(revalidated).toEqual([]);
  });

  it("is refused for another barangay's record exactly as an unknown id is (§79)", async () => {
    const created = await archivedResident();

    await asPoblacionAdmin();

    const known = await restore(created.id);
    const unknown = await restore(UNKNOWN_ID);

    expect(known.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await known.clone().json()).toEqual(await unknown.clone().json());
    expect((await rowById(created.id)).deletedAt).not.toBeNull();
  });

  it("is refused for another municipality's record, on the tenant predicate", async () => {
    const created = await archivedResident();

    await asExampleCityEmployee();
    // Example City's administrator, who holds every grant in their own tenant.
    await signIn({
      host: EXAMPLE_CITY_HOST,
      organizationId: EXAMPLE_CITY_ORG,
      clerkUserId: "user_2examplecity_admin",
      role: MUNICIPAL_ADMIN,
      permissions: BARANGAY_ADMIN_GRANTS,
    });

    expect((await restore(created.id)).status).toBe(404);
    expect((await archive(created.id)).status).toBe(404);
    expect((await rowById(created.id)).deletionReason).toBe(ARCHIVE_REASON);
  });
});

describe("§46's trail, and §84's transaction around it", () => {
  it("records the archive with its reason, and the restore with the reason it undid", async () => {
    const created = await archivedResident();

    expect((await restore(created.id)).status).toBe(200);

    const [archived, restored] = await lifecycleAudit();

    expect(archived).toMatchObject({
      action: RESIDENT_ARCHIVED,
      entityType: RESIDENT_ENTITY_TYPE,
      entityId: created.id,
      // The record's own barangay and not the actor's, which for a
      // municipality-wide administrator would be neither (§46).
      barangayId: barangayOne,
      actorRole: BARANGAY_ADMIN,
      newValues: { status: "ARCHIVED", deletionReason: ARCHIVE_REASON },
    });
    expect(archived!.changedFields).toContain("deletionReason");

    expect(restored).toMatchObject({
      action: RESIDENT_RESTORED,
      entityId: created.id,
      // The reason that no longer applies, as the previous value: the two rows
      // read as a pair without an auditor having to join them on anything.
      previousValues: { status: "ARCHIVED", deletionReason: ARCHIVE_REASON },
      newValues: { status: "ACTIVE", deletionReason: null },
    });
  });

  it("rolls the archive back when its audit row cannot be written (§84)", async () => {
    const created = await registeredResident();
    const before = await rowById(created.id);

    await asBarangayOneAdmin();
    audit.failWith = new Error("audit unavailable");

    // The wrapper maps it: nothing thrown leaves the process as a stack
    // trace, so the failure reaches the caller as §85's `INTERNAL_ERROR`.
    expect((await archive(created.id)).status).toBe(500);

    audit.failWith = null;

    // Neither half: a resident out of circulation with nobody accountable for
    // it is exactly the row §47 exists to make impossible
    // (CODING_STANDARDS 4.2).
    expect(await rowById(created.id)).toEqual(before);
    expect(await lifecycleAudit()).toEqual([]);
  });

  it("rolls the restore back the same way", async () => {
    const created = await archivedResident();
    const before = await rowById(created.id);

    audit.failWith = new Error("audit unavailable");

    expect((await restore(created.id)).status).toBe(500);

    audit.failWith = null;

    expect(await rowById(created.id)).toEqual(before);
    expect(await lifecycleAudit()).toHaveLength(1);
  });

  // One assertion per mutation, and each pinned to the exact list rather than
  // a `some(...)` over it: `revalidateTenantCache` flushes the tenant-wide tag
  // on every call, so a loose assertion passes whatever sections the handler
  // named and a dropped one would go unnoticed (#113, CODING_STANDARDS 8.5).
  it("flushes ADR-0004's cached reads when a record is archived", async () => {
    const created = await registeredResident();

    await asBarangayOneAdmin();
    revalidated.length = 0;

    expect((await archive(created.id)).status).toBe(200);

    // The `residents` and `dashboard` sections plus the tenant-wide tag, so the
    // registry's list and the record's own page come back with the archive
    // rather than the rows it removed — and so does every figure counted over
    // the records in circulation.
    expect(revalidated).toEqual([
      `t:${sanRoqueId}`,
      `t:${sanRoqueId}:residents`,
      `t:${sanRoqueId}:dashboard`,
    ]);
    expect(revalidated.every((tag) => !tag.includes(exampleCityId))).toBe(true);
  });

  it("flushes ADR-0004's cached reads when a record is restored", async () => {
    const created = await registeredResident();

    await asBarangayOneAdmin();
    expect((await archive(created.id)).status).toBe(200);

    revalidated.length = 0;

    expect((await restore(created.id)).status).toBe(200);

    // The same two sections: a restore returns the record to circulation, so
    // it re-enters the lists and the figures counted over them alike.
    expect(revalidated).toEqual([
      `t:${sanRoqueId}`,
      `t:${sanRoqueId}:residents`,
      `t:${sanRoqueId}:dashboard`,
    ]);
    expect(revalidated.every((tag) => !tag.includes(exampleCityId))).toBe(true);
  });
});

describe("§33's gate, asked after the permission (ADR-0013)", () => {
  it("answers a municipality without the registry as if the routes did not exist", async () => {
    const created = await registeredResident();

    await capability(sanRoqueId, false);
    await asBarangayOneAdmin();

    const archiveResponse = await archive(created.id);
    const restoreResponse = await restore(created.id);

    expect(archiveResponse.status).toBe(404);
    expect(((await archiveResponse.json()) as ErrorBody).error?.code).toBe(
      "FEATURE_DISABLED",
    );
    expect(restoreResponse.status).toBe(404);
    expect((await rowById(created.id)).deletedAt).toBeNull();
  });

  it("refuses an unpermitted actor whether the capability is on or off (CODING_STANDARDS 1.5)", async () => {
    const created = await registeredResident();

    await capability(sanRoqueId, false);
    await asBarangayOneEmployee();

    // 403 and not 404: the permission is checked first, so turning the flag on
    // would leave this refusal exactly as it is — which is what proves the
    // flag granted nothing.
    expect((await archive(created.id)).status).toBe(403);
    expect((await restore(created.id)).status).toBe(403);
  });
});
