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
 * Ticket #74 end to end (PRD §39, §46, §79, §84, §33, §85): a barangay
 * employee corrects a resident's record, an auditor can afterwards say who
 * changed what from what to what, and the resident code does not move.
 *
 * It runs against the local Postgres through the real route handlers, so the
 * permission and scope pairing (CODING_STANDARDS 1.3), the §33 gate, the
 * transaction the audit row shares with its mutation (§84) and the error
 * contract (§85) are the production ones. Clerk is faked at the SDK boundary
 * (§16.1) in the shape `tests/integration/resident-registration.test.ts` uses,
 * and the fixtures are that suite's, because #74's subject is the *same*
 * records #73 filed.
 *
 * The audit module is faked in the one case that needs it: an audit row that
 * fails to write has to take the update down with it, and there is no input to
 * a healthy database that produces that.
 *
 * The two cases about concurrency are asserted against real Postgres rather
 * than reasoned about. `normalized_name` is derived from four columns, so an
 * edit is a read-merge-write, and the `FOR UPDATE` in `lockResident` is the
 * whole of what makes two simultaneous corrections compose. Nothing else would
 * notice it disappearing.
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
  RESIDENT_ENTITY_TYPE,
  RESIDENT_REGISTERED,
  RESIDENT_REGISTRY_FLAG,
  RESIDENT_UPDATED,
} = await import("@/modules/residents");
const { POST: REGISTER } = await import("@/app/api/residents/route");
const { GET: READ_RESIDENT, PATCH: EDIT_RESIDENT } = await import(
  "@/app/api/residents/[id]/route"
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

const READ = "org:resident:read";
const CREATE = "org:resident:create";
const UPDATE = "org:resident:update";

/** What §21.3 gives a barangay employee, of the three this surface reads. */
const BARANGAY_GRANTS = [READ, CREATE, UPDATE];
/** §78's "reads every barangay, mutates none". */
const MUNICIPAL_EMPLOYEE_GRANTS = [READ];

/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT = "test";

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
    permissions: BARANGAY_GRANTS,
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

/**
 * The record an edit answered with, out of #94's union.
 *
 * Since #94 a `PATCH` answers `{ outcome, resident }` rather than the record
 * itself, because a correction has the registration's second ending: with
 * `duplicate_detection` on it can come back with §42's candidates and no
 * record. The flag is off for every municipality in this suite — the seed
 * writes every §88 default off — so every edit here ends in a record, and this
 * asserts that rather than assuming it.
 */
async function editedResident(
  response: Response,
): Promise<NonNullable<ResidentBody["data"]>> {
  const body = (await response.json()) as ErrorBody & {
    data?: { outcome: string; resident: NonNullable<ResidentBody["data"]> };
  };

  expect(body.data?.outcome).toBe("UPDATED");

  return body.data!.resident;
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

const rowsOf = (municipalityId: string) =>
  db
    .select()
    .from(residents)
    .where(eq(residents.municipalityId, municipalityId))
    .orderBy(asc(residents.residentCode));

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

/** Registers one resident as Barangay 1's employee and returns the payload. */
async function registeredResident(
  overrides: Record<string, unknown> = {},
): Promise<NonNullable<ResidentBody["data"]>> {
  await asBarangayOneEmployee();

  const response = await register(residentInput(overrides));
  // Since #92 the registration answers with a discriminated union: a record,
  // or §42's possible duplicates and no record. `duplicate_detection` is off
  // for every municipality here — the seed writes every §88 default off — so a
  // registration in this suite always ends in a record.
  const { data } = (await response.json()) as {
    data?: { outcome: string; resident: NonNullable<ResidentBody["data"]> };
  };

  expect(response.status).toBe(201);
  expect(data?.outcome).toBe("REGISTERED");

  return data!.resident;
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

describe("an edit is a patch (§39)", () => {
  it("changes what was sent and leaves everything else exactly as it was", async () => {
    const created = await registeredResident({
      suffix: "Jr.",
      street: "Rizal Street",
      email: "juan@example.com",
    });
    const before = await rowById(created.id);

    const response = await edit(created.id, { street: "Mabini Street" });

    expect(response.status).toBe(200);
    expect(await editedResident(response)).toMatchObject({
      street: "Mabini Street",
    });

    const after = await rowById(created.id);

    // Every §39 column the patch did not name, unchanged — including the
    // optional ones, which a `PUT` shaped like this form would have cleared.
    expect(after).toMatchObject({
      firstName: before.firstName,
      middleName: before.middleName,
      lastName: before.lastName,
      suffix: "Jr.",
      dateOfBirth: before.dateOfBirth,
      sex: before.sex,
      civilStatus: before.civilStatus,
      citizenship: before.citizenship,
      email: "juan@example.com",
      status: before.status,
    });
  });

  it("clears an optional detail the caller sent as null, and only that one", async () => {
    const created = await registeredResident({
      suffix: "Jr.",
      email: "juan@example.com",
    });

    expect((await edit(created.id, { suffix: null })).status).toBe(200);

    const after = await rowById(created.id);

    // A cleared field is `null` and not `""`, so the column keeps one
    // spelling of "there is none" (§39).
    expect(after.suffix).toBeNull();
    expect(after.email).toBe("juan@example.com");
    expect(after.middleName).toBe("Santos");
  });

  it("reads an emptied input as the same clear the registration form's is", async () => {
    const created = await registeredResident({ suffix: "Jr." });

    expect((await edit(created.id, { suffix: "" })).status).toBe(200);
    expect((await rowById(created.id)).suffix).toBeNull();
  });

  it("puts citizenship back to the column's default when it is cleared", async () => {
    const created = await registeredResident({ citizenship: "American" });

    expect((await edit(created.id, { citizenship: "" })).status).toBe(200);
    // The column is `notNull`, and the form says a blank one is recorded as
    // Filipino — so clearing it is the registration's own reading and not a
    // constraint violation (§39).
    expect((await rowById(created.id)).citizenship).toBe("Filipino");
  });

  it("refuses an empty patch rather than answering with an unchanged row", async () => {
    const created = await registeredResident();
    const before = await rowById(created.id);

    // The registration's own flush, discounted: what this case is about is
    // whether the *edit* caused one.
    revalidated.length = 0;

    const response = await edit(created.id, {});
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expect(body.error?.code).toBe("VALIDATION_FAILED");
    // Nothing written: not the row, not `updated_at`, not an audit entry, and
    // not the cache flush a save would have caused.
    expect(await rowById(created.id)).toEqual(before);
    expect(await editAudit()).toEqual([]);
    expect(revalidated).toEqual([]);
  });

  it("refuses a body whose only keys are ones the contract has no field for", async () => {
    const created = await registeredResident();
    const before = await rowById(created.id);

    // Stripped by zod, so what is left is the empty patch — which is the
    // same refusal, and the reason nothing downstream needs a rule about
    // these three (ADR-0003, §14, §22.1).
    const response = await edit(created.id, {
      residentCode: "RES-000999",
      municipalityId: exampleCityId,
      barangayId: poblacion,
    });

    expect(response.status).toBe(422);
    expect(await rowById(created.id)).toEqual(before);
  });

  it("stamps the actor and the moment on the row (§39's system data)", async () => {
    const created = await registeredResident();
    const before = await rowById(created.id);

    await asPoblacionEmployee();
    await asBarangayOneEmployee();

    expect((await edit(created.id, { street: "Mabini Street" })).status).toBe(200);

    const [actor] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.clerkUserId, "user_2barangay_one"));
    const after = await rowById(created.id);

    expect(after.updatedBy).toBe(actor!.id);
    // The column's `$onUpdate` stamps `updated_at`, and this is what checks
    // that it actually fires on this statement: without it the record would
    // claim it was last touched when it was filed, which is the column §52's
    // "updated between" filter reads.
    expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
    expect(after.createdAt).toEqual(before.createdAt);
    expect(after.createdBy).toBe(before.createdBy);
  });

  it("answers with §40's reading of the record as it now is (#75)", async () => {
    const created = await registeredResident({ dateOfBirth: "1990-01-15" });

    const response = await edit(created.id, { dateOfBirth: "2015-01-15" });

    // Derived after the write, so a corrected date of birth and the age
    // beside it are not two halves of the payload disagreeing.
    expect(response.status).toBe(200);

    const edited = await editedResident(response);

    expect(edited.dateOfBirth).toBe("2015-01-15");
    expect(edited.classification?.ageGroup).toBe("MINOR");
  });
});

describe("what an edit cannot reach (ADR-0003, §14, §22.1)", () => {
  it("leaves the resident code alone however the body spells it", async () => {
    const created = await registeredResident();

    const response = await edit(created.id, {
      street: "Mabini Street",
      residentCode: "RES-000999",
      resident_code: "RES-000998",
    });

    expect(response.status).toBe(200);
    expect((await editedResident(response)).residentCode).toBe("RES-000001");
    expect((await rowById(created.id)).residentCode).toBe("RES-000001");
  });

  it("cannot move a record to another municipality or another barangay", async () => {
    const created = await registeredResident();

    const response = await edit(created.id, {
      street: "Mabini Street",
      municipalityId: exampleCityId,
      municipality_id: exampleCityId,
      barangayId: poblacion,
      barangay_id: exampleCityBarangay,
    });

    expect(response.status).toBe(200);
    expect(await rowById(created.id)).toMatchObject({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
    });
    expect(await rowsOf(exampleCityId)).toEqual([]);
  });

  it("ignores a tenant header a caller injects (§80, CODING_STANDARDS 2.2)", async () => {
    const created = await registeredResident();

    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      clerkUserId: "user_2barangay_one",
      barangayId: barangayOne,
      inbound: { "x-mics-municipality-id": exampleCityId },
    });

    expect((await edit(created.id, { street: "Mabini Street" })).status).toBe(200);
    expect(await rowById(created.id)).toMatchObject({ municipalityId: sanRoqueId });
  });

  it("does not archive a resident: §47's status is Phase 7's, not an edit's", async () => {
    const created = await registeredResident();

    const response = await edit(created.id, {
      street: "Mabini Street",
      status: "ARCHIVED",
      deletedAt: new Date().toISOString(),
    });

    expect(response.status).toBe(200);
    expect(await rowById(created.id)).toMatchObject({
      status: "ACTIVE",
      deletedAt: null,
    });
  });
});

describe("who may edit, and whose records (§21.3, §22.1, §79)", () => {
  it("refuses a barangay employee who does not hold org:resident:update", async () => {
    const created = await registeredResident();

    // The denial test CODING_STANDARDS 8.2 asks for beside the approval one.
    await asBarangayOneEmployee([READ, CREATE]);

    const response = await edit(created.id, { street: "Mabini Street" });

    expect(response.status).toBe(403);
    expect(((await response.json()) as ErrorBody).error?.code).toBe("FORBIDDEN");
    expect((await rowById(created.id)).street).toBeNull();
  });

  it("refuses a municipal employee entirely: they hold no resident write (§78)", async () => {
    const created = await registeredResident();

    await asMunicipalEmployee();

    expect((await edit(created.id, { street: "Mabini Street" })).status).toBe(403);
    expect((await rowById(created.id)).street).toBeNull();
    expect(await editAudit()).toEqual([]);
  });

  it("refuses a barangay role with no barangay assigned yet (§56.1, CODING_STANDARDS 1.4)", async () => {
    const created = await registeredResident();

    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      clerkUserId: "user_2unassigned",
      barangayId: null,
    });

    // An absent scope denies rather than widens: it must not reach every
    // resident of the municipality.
    expect((await edit(created.id, { street: "Mabini Street" })).status).toBe(403);
    expect((await rowById(created.id)).street).toBeNull();
  });

  it("lets a barangay employee edit their own barangay's record", async () => {
    const created = await registeredResident();

    await asBarangayOneEmployee();

    expect((await edit(created.id, { street: "Mabini Street" })).status).toBe(200);
    expect((await rowById(created.id)).street).toBe("Mabini Street");
  });

  it("answers another barangay's resident as an id that names nothing", async () => {
    const created = await registeredResident();

    await asPoblacionEmployee();

    const outOfScope = await edit(created.id, { street: "Mabini Street" });
    const nowhere = await edit(UNKNOWN_ID, { street: "Mabini Street" });

    // Not merely both 404: the same status, code and message, because the two
    // are not separate cases in the code that produced them.
    expect(outOfScope.status).toBe(404);
    expect(nowhere.status).toBe(404);
    expect((await outOfScope.json()) as ErrorBody).toEqual(
      (await nowhere.json()) as ErrorBody,
    );
    expect((await rowById(created.id)).street).toBeNull();
  });

  it("answers another municipality's id exactly the same way (§79)", async () => {
    const created = await registeredResident();

    await capability(exampleCityId, true);
    await asExampleCityEmployee();

    const crossTenant = await edit(created.id, { street: "Mabini Street" });
    const nowhere = await edit(UNKNOWN_ID, { street: "Mabini Street" });

    expect(crossTenant.status).toBe(404);
    expect(crossTenant.status).toBe(nowhere.status);
    expect((await crossTenant.json()) as ErrorBody).toEqual(
      (await nowhere.json()) as ErrorBody,
    );
    expect((await rowById(created.id)).street).toBeNull();
    expect(await editAudit()).toEqual([]);
  });

  it("refuses a cross-tenant edit identically to a cross-tenant read", async () => {
    const created = await registeredResident();

    await capability(exampleCityId, true);
    await asExampleCityEmployee();

    const refusedRead = await readResident(created.id);
    const refusedEdit = await edit(created.id, { street: "Mabini Street" });

    // "Not readable" and "not updatable" must not tell a caller different
    // things about the same id (§15, CODING_STANDARDS 7.2).
    expect(refusedEdit.status).toBe(refusedRead.status);
    expect((await refusedEdit.json()) as ErrorBody).toEqual(
      (await refusedRead.json()) as ErrorBody,
    );
  });

  it("lets a municipal administrator correct any barangay's record (§78)", async () => {
    const created = await registeredResident();

    // Unlike a registration, an edit has no barangay to *choose*: the record
    // names one already, so a municipality-wide scope is a predicate rather
    // than a missing value, and the administrator is not refused for it.
    await asMunicipalAdmin();

    expect((await edit(created.id, { street: "Mabini Street" })).status).toBe(200);
    expect((await rowById(created.id)).street).toBe("Mabini Street");

    const [entry] = await editAudit();

    // §46's barangay is the record's own and not the actor's, which is what
    // this case makes visible for the first time.
    expect(entry).toMatchObject({
      barangayId: barangayOne,
      actorRole: MUNICIPAL_ADMIN,
    });
  });

  it("refuses before the id is looked at, so a refusal cannot probe for rows", async () => {
    await registeredResident();
    await asMunicipalEmployee();

    // An actor who may not edit at all is refused with 403 whether the id
    // names one of their municipality's residents or nothing anywhere
    // (CODING_STANDARDS 7.2).
    expect((await edit(UNKNOWN_ID, { street: "Mabini Street" })).status).toBe(403);
  });
});

describe("the capability gate, and what it does not grant (§33, ADR-0013)", () => {
  it("has no edit endpoint for a municipality without the registry", async () => {
    const created = await registeredResident();

    await capability(sanRoqueId, false);
    await asBarangayOneEmployee();

    const response = await edit(created.id, { street: "Mabini Street" });
    const body = (await response.json()) as ErrorBody;

    // A 404 whose message is word for word what a record that does not exist
    // is answered with (CODING_STANDARDS 7.2).
    expect(response.status).toBe(404);
    expect(body.error?.code).toBe("FEATURE_DISABLED");
    expect((await rowById(created.id)).street).toBeNull();
  });

  it("grants nothing by being on: the permission refusal is unchanged", async () => {
    const created = await registeredResident();

    await asBarangayOneEmployee([READ]);

    // 403 and not the gate's 404, with the capability on throughout — which
    // is what proves the flag is not standing in for the permission
    // (CODING_STANDARDS 1.5).
    expect((await edit(created.id, { street: "Mabini Street" })).status).toBe(403);
  });
});

describe("field-level validation answers as registration does (§85)", () => {
  it("refuses a blanked required field, and writes nothing", async () => {
    const created = await registeredResident();

    const response = await edit(created.id, { lastName: "   " });
    const body = (await response.json()) as ErrorBody;

    // 422, the same code and the same correlation id a refused registration
    // carries — the browser parsed this schema first, so the message is
    // already on the offending input with the rest of the form still typed.
    expect(response.status).toBe(422);
    expect(body.error?.code).toBe("VALIDATION_FAILED");
    expect(body.error?.correlationId).toBe(CORRELATION_ID);
    expect((await rowById(created.id)).lastName).toBe("Dela Cruz");
  });

  it("refuses a corrected date of birth that is not a calendar day", async () => {
    const created = await registeredResident();

    expect((await edit(created.id, { dateOfBirth: "2025-02-30" })).status).toBe(422);
    expect((await edit(created.id, { dateOfBirth: "3000-01-01" })).status).toBe(422);
    expect((await rowById(created.id)).dateOfBirth).toBe("1990-01-15");
  });

  it("refuses a body that is not JSON the same way", async () => {
    const created = await registeredResident();
    const host = request.headers.get("host");

    const response = await EDIT_RESIDENT(
      new Request(`http://${host}/api/residents/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: "not json",
      }),
      { params: Promise.resolve({ id: created.id }) } as RouteContext<
        "/api/residents/[id]"
      >,
    );

    expect(response.status).toBe(422);
  });

  it("refuses an id that is not a UUID with the contract's answer, not a 500", async () => {
    await asBarangayOneEmployee();

    expect((await edit("not-a-uuid", { street: "Mabini Street" })).status).toBe(422);
  });
});

describe("ADR-0007's columns follow the correction (§51)", () => {
  it("rewrites the normalized name from the whole record, not from the patch", async () => {
    const created = await registeredResident({ suffix: "Jr." });

    expect((await rowById(created.id)).normalizedName).toBe(
      "cruz dela jr juan santos",
    );

    // One field of four corrected. Recomputing from the patch alone would
    // drop the other three, leaving a resident correct on their own page and
    // unfindable by §51's search.
    expect((await edit(created.id, { lastName: "Peña" })).status).toBe(200);
    expect((await rowById(created.id)).normalizedName).toBe("jr juan pena santos");
  });

  it("rewrites it when a name part is cleared, too", async () => {
    const created = await registeredResident({ suffix: "Jr." });

    expect((await edit(created.id, { suffix: null })).status).toBe(200);
    expect((await rowById(created.id)).normalizedName).toBe("cruz dela juan santos");
  });

  it("rewrites the normalized phone when the number changes or is cleared", async () => {
    const created = await registeredResident({ mobileNumber: "+63 917 123 4567" });

    expect((await rowById(created.id)).normalizedPhone).toBe("09171234567");

    expect((await edit(created.id, { mobileNumber: "0918-765-4321" })).status).toBe(200);
    expect((await rowById(created.id)).normalizedPhone).toBe("09187654321");

    expect((await edit(created.id, { mobileNumber: "" })).status).toBe(200);
    expect((await rowById(created.id)).normalizedPhone).toBeNull();
  });

  it("leaves both columns alone when the patch touched neither", async () => {
    const created = await registeredResident({ mobileNumber: "0917 123 4567" });
    const before = await rowById(created.id);

    expect((await edit(created.id, { street: "Mabini Street" })).status).toBe(200);

    const after = await rowById(created.id);

    expect(after.normalizedName).toBe(before.normalizedName);
    expect(after.normalizedPhone).toBe(before.normalizedPhone);
  });

  it("composes two simultaneous corrections to different name parts", async () => {
    const created = await registeredResident();

    await asBarangayOneEmployee();

    // Both in flight at once against real Postgres. Without the `FOR UPDATE`
    // in `lockResident` both would read the pre-edit row and the second
    // would write a normalization that never saw the first.
    const [first, second] = await Promise.all([
      edit(created.id, { firstName: "Juana" }),
      edit(created.id, { lastName: "Reyes" }),
    ]);

    expect([first.status, second.status]).toEqual([200, 200]);

    const after = await rowById(created.id);

    expect(after).toMatchObject({ firstName: "Juana", lastName: "Reyes" });
    expect(after.normalizedName).toBe("juana reyes santos");
  });
});

describe("the update and its audit row share one transaction (§46, §84)", () => {
  it("names the actor, the changed fields, and the before and after values", async () => {
    const created = await registeredResident({ street: "Rizal Street" });

    expect(
      (await edit(created.id, { street: "Mabini Street", suffix: "Jr." })).status,
    ).toBe(200);

    const [entry, ...rest] = await editAudit();

    expect(rest).toEqual([]);
    expect(entry).toMatchObject({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
      actorRole: BARANGAY_EMPLOYEE,
      entityType: RESIDENT_ENTITY_TYPE,
      entityId: created.id,
      action: RESIDENT_UPDATED,
      correlationId: CORRELATION_ID,
      ipAddress: "203.0.113.9",
      userAgent: "vitest",
    });

    const [actor] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.clerkUserId, "user_2barangay_one"));

    expect(entry!.actorId).toBe(actor!.id);

    // Exactly what moved, and both sides of each move.
    expect([...entry!.changedFields!].sort()).toEqual(["street", "suffix"]);
    expect(entry!.previousValues).toEqual({ street: "Rizal Street", suffix: null });
    expect(entry!.newValues).toEqual({ street: "Mabini Street", suffix: "Jr." });
  });

  it("names nothing a patch resent unchanged", async () => {
    const created = await registeredResident({ street: "Rizal Street" });

    // A patch is a diff of the record, not a copy of the form: resending a
    // field's current value is not a change, and the trail says so.
    expect(
      (await edit(created.id, { street: "Rizal Street", lastName: "Reyes" })).status,
    ).toBe(200);

    const [entry] = await editAudit();

    expect(entry!.changedFields).toEqual(["lastName"]);
  });

  it("leaves the creation row untouched: the trail is append-only (4.6)", async () => {
    const created = await registeredResident();

    const [creation] = await residentAudit();

    expect((await edit(created.id, { street: "Mabini Street" })).status).toBe(200);

    const entries = await residentAudit();

    // A correction is a further event, never an edit to the row that
    // recorded what it corrects.
    expect(entries.map((entry) => entry.action)).toEqual([
      RESIDENT_REGISTERED,
      RESIDENT_UPDATED,
    ]);
    expect(entries[0]).toEqual(creation);
  });

  it("keeps the mobile number out of the trail, which a different grant reads", async () => {
    const created = await registeredResident();

    expect((await edit(created.id, { mobileNumber: "0917 123 4567" })).status).toBe(200);

    const [entry] = await editAudit();

    // §73's data minimization: `org:audit:read` is held by a municipal
    // employee, who is explicitly not entitled to the number.
    expect(JSON.stringify(entry!.newValues)).not.toContain("0917");
    expect(JSON.stringify(entry!.newValues)).not.toContain("09171234567");
    // The *fact* still travels, so the change is attributable without the
    // value: somebody recorded a contact number, and the row says who.
    expect(entry!.changedFields).toContain("mobileNumberRecorded");
    expect(entry!.previousValues).toMatchObject({ mobileNumberRecorded: false });
    expect(entry!.newValues).toMatchObject({ mobileNumberRecorded: true });
    // And the field itself is named, with a marker rather than a value —
    // "which fields moved" is answerable even where "to what" is not.
    expect(entry!.changedFields).toContain("mobileNumber");
    expect(entry!.previousValues).toMatchObject({ mobileNumber: null });
    expect(entry!.newValues).toMatchObject({ mobileNumber: "[withheld]" });
  });

  it("names a number replaced by another number, without carrying either", async () => {
    const created = await registeredResident({ mobileNumber: "0917 123 4567" });

    // The presence flag cannot see this change — it is `true` on both sides
    // — so a trail built from the projection alone would report an edit with
    // no changed field at all. #74 asks the row to name what moved.
    expect((await edit(created.id, { mobileNumber: "0918 765 4321" })).status).toBe(200);

    const [entry] = await editAudit();

    expect(entry).toMatchObject({ action: RESIDENT_UPDATED, entityId: created.id });
    expect(entry!.changedFields).toEqual(["mobileNumber"]);
    // A marker on both sides, and neither number anywhere in the row (§73).
    expect(entry!.previousValues).toEqual({ mobileNumber: "[withheld]" });
    expect(entry!.newValues).toEqual({ mobileNumber: "[withheld]" });
    // Each number in both the spellings it exists in — as the clerk typed it,
    // and as ADR-0007 stored it — rather than the four-digit prefix this
    // asserted until #97. A UUID v7 begins with the millisecond timestamp
    // (ADR-0003), so every id minted in certain minutes spells `0917` in its
    // own prefix and failed a row that disclosed nothing.
    for (const spelling of ["0917 123 4567", "09171234567", "0918 765 4321", "09187654321"]) {
      expect(JSON.stringify(entry)).not.toContain(spelling);
    }
  });

  it("names a cleared number as cleared, which is not a disclosure", async () => {
    const created = await registeredResident({ mobileNumber: "0917 123 4567" });

    expect((await edit(created.id, { mobileNumber: "" })).status).toBe(200);

    const [entry] = await editAudit();

    // `null` on the after side rather than the marker: "there is none now" is
    // a fact the trail may state, and the presence flag states it too.
    expect(entry!.previousValues).toMatchObject({ mobileNumber: "[withheld]" });
    expect(entry!.newValues).toMatchObject({ mobileNumber: null });
    expect(entry!.newValues).toMatchObject({ mobileNumberRecorded: false });
  });

  it("says nothing about the number when the edit did not touch it", async () => {
    const created = await registeredResident({ mobileNumber: "0917 123 4567" });

    expect((await edit(created.id, { street: "Mabini Street" })).status).toBe(200);

    const [entry] = await editAudit();

    expect(entry!.changedFields).toEqual(["street"]);
    expect(entry!.newValues).not.toHaveProperty("mobileNumber");
  });

  it("rolls the update back when the audit row cannot be written", async () => {
    const created = await registeredResident({ street: "Rizal Street" });
    const before = await rowById(created.id);

    audit.failWith = new Error("audit unavailable");

    expect((await edit(created.id, { street: "Mabini Street" })).status).toBe(500);

    // §84's whole requirement: a resident whose record moved with nobody
    // attributable is a data-integrity failure, so neither happens.
    expect(await rowById(created.id)).toEqual(before);
    expect(await editAudit()).toEqual([]);
  });
});

describe("saving revalidates the tenant's cached resident reads (ADR-0004)", () => {
  it("flushes the residents and dashboard sections and the tenant tag, and only this tenant's", async () => {
    const created = await registeredResident();

    revalidated.length = 0;

    expect((await edit(created.id, { street: "Mabini Street" })).status).toBe(200);

    // `dashboard` since #113: an edit can move a figure without changing the
    // count, because a corrected date of birth or barangay re-derives the
    // breakdown the record falls in.
    expect(revalidated).toEqual([
      `t:${sanRoqueId}`,
      `t:${sanRoqueId}:residents`,
      `t:${sanRoqueId}:dashboard`,
    ]);
    expect(revalidated.every((tag) => !tag.includes(exampleCityId))).toBe(true);
  });

  it("revalidates nothing when the write rolled back", async () => {
    const created = await registeredResident();

    revalidated.length = 0;
    audit.failWith = new Error("audit unavailable");

    expect((await edit(created.id, { street: "Mabini Street" })).status).toBe(500);
    // After the transaction, not before: a rollback must leave the cached
    // reads describing the rows that are actually there.
    expect(revalidated).toEqual([]);
  });

  it("revalidates nothing when the edit was refused", async () => {
    const created = await registeredResident();

    revalidated.length = 0;
    await asPoblacionEmployee();

    expect((await edit(created.id, { street: "Mabini Street" })).status).toBe(404);
    expect(revalidated).toEqual([]);
  });
});
