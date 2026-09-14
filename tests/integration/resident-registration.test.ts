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
 * Ticket #73 end to end (PRD §38, §39, §45, §59, §79, §84, §33): a barangay
 * employee registers a resident, the system allocates a code, and the record
 * is readable by id — by the people entitled to it, in the municipality and
 * the barangay it was filed in, and by nobody else.
 *
 * It runs against the local Postgres through the real route handlers, so §62's
 * pipeline, the permission and scope pairing (CODING_STANDARDS 1.3), the
 * §33 gate, the transaction the audit row shares with its mutation (§84) and
 * the error contract (§85) are the production ones. Clerk is the one thing
 * faked, at the SDK boundary (§16.1), in the shape
 * `tests/integration/barangay-administration.test.ts` uses.
 *
 * The audit module is faked too, and only in the case that needs it: an audit
 * row that fails to write has to take the registration *and the code it spent*
 * down with it, and there is no input to a healthy database that produces
 * that.
 *
 * Concurrency and rollback are asserted against real Postgres rather than
 * reasoned about, because the `FOR UPDATE` in `allocateResidentCode` is the
 * whole of the gaplessness guarantee and nothing else would notice it
 * disappearing.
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

/** Set for the case about §84's other direction: the audit row failing. */
const audit = vi.hoisted(() => ({ failWith: null as Error | null }));

vi.mock("next/headers", () => ({
  headers: async () => request.headers,
}));

/**
 * ADR-0004's invalidation, captured rather than discarded.
 *
 * The real `revalidateTag` throws outside a Next request, so it has to be
 * replaced — but replacing it with a no-op would make "registering revalidates
 * the tenant's cached resident reads" the one acceptance criterion the suite
 * asserts nothing about.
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
const { RESIDENT_ENTITY_TYPE, RESIDENT_REGISTERED, RESIDENT_REGISTRY_FLAG } =
  await import("@/modules/residents");
const { POST: REGISTER } = await import("@/app/api/residents/route");
const { GET: READ_RESIDENT } = await import("@/app/api/residents/[id]/route");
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
/** San Roque's first two barangays, by name, from the seed (§55). */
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

type ResidentRecordBody = {
  id: string;
  residentCode: string;
  barangayId: string;
  barangayName: string;
  firstName: string;
  lastName: string;
  status: string;
  mobileNumber?: string | null;
};

type ResidentBody = ErrorBody & { data?: ResidentRecordBody };

/**
 * What `POST /api/residents` answers with since #92: a record, or §42's
 * possible duplicates and no record at all. Both are `data` on a successful
 * response — see `ResidentRegistrationPayload` for why a warning is not a
 * failure.
 */
type RegistrationBody = ErrorBody & {
  data?:
    | { outcome: "REGISTERED"; resident: ResidentRecordBody }
    | {
        outcome: "DUPLICATES_FOUND";
        candidates: { resident: { id: string }; score: number }[];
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
        // Whatever a caller sent under the names the proxy sets for itself
        // (§80, CODING_STANDARDS 2.2). Empty for every request but the one
        // that spoofs a tenant.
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

/** San Roque's Barangay 1 employee: the actor #73 is written about. */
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

/**
 * §29's override row for one municipality, which is how the capability is
 * switched on for a tenant. §36's administration API is the surface an
 * administrator uses; here the row is the fixture.
 */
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

const residentAudit = () =>
  db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.entityType, RESIDENT_ENTITY_TYPE))
    .orderBy(asc(auditLogs.createdAt), asc(auditLogs.id));

const counterOf = (municipalityId: string) =>
  db
    .select()
    .from(residentCodeCounters)
    .where(eq(residentCodeCounters.municipalityId, municipalityId));

/** Registers one resident as Barangay 1's employee and returns the payload. */
async function registeredResident(
  overrides: Record<string, unknown> = {},
): Promise<ResidentRecordBody> {
  await asBarangayOneEmployee();

  const response = await register(residentInput(overrides));
  const { data } = (await response.json()) as RegistrationBody;

  expect(response.status).toBe(201);
  // `duplicate_detection` is off for every municipality in this suite — the
  // seed writes every §88 default off — so a registration here always ends in
  // a record. #92's own suite is where the other ending is exercised.
  expect(data?.outcome).toBe("REGISTERED");

  return (data as { outcome: "REGISTERED"; resident: ResidentRecordBody }).resident;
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
  // The seed writes §29's platform-wide default for every declared key, in
  // every environment, and every one of them is off (CODING_STANDARDS 5.2) —
  // including `resident_registry`, which is why every case below switches it
  // on deliberately.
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

describe("registering a resident (§39, §45)", () => {
  it("files the record, allocates §43's code, and audits it in one transaction (§84)", async () => {
    const created = await registeredResident({
      suffix: "Jr.",
      purokSitio: "Purok 3",
      houseNumber: "12-A",
      street: "Rizal Street",
      mobileNumber: "+63 917 123 4567",
      email: "juan@example.com",
    });

    // The first resident of a municipality is RES-000001 — per municipality,
    // which is what §60's scoped unique constraint is for.
    expect(created).toMatchObject({
      residentCode: "RES-000001",
      barangayId: barangayOne,
      barangayName: "Barangay 1",
      status: "ACTIVE",
    });

    const [row] = await rowsOf(sanRoqueId);

    // The municipality is the hostname's and the barangay is the actor's
    // scope, both written by the repository and not by anything the caller
    // sent (§14, §22.1, CODING_STANDARDS 1.1).
    expect(row).toMatchObject({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
      residentCode: "RES-000001",
      firstName: "Juan",
      lastName: "Dela Cruz",
      // Left to the column default rather than to the contract (§39).
      citizenship: "Filipino",
      status: "ACTIVE",
      dateOfBirth: "1990-01-15",
    });

    // ADR-0007's columns, written on insert: unaccented, punctuation
    // stripped, lowercased, tokens sorted — and the phone in its one
    // canonical national form.
    expect(row).toMatchObject({
      normalizedName: "cruz dela jr juan santos",
      normalizedPhone: "09171234567",
    });

    // §39's system data: the actor on the row as well as in the trail.
    const [actor] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.clerkUserId, "user_2barangay_one"));

    expect(row).toMatchObject({ createdBy: actor!.id, updatedBy: actor!.id });

    const [entry, ...rest] = await residentAudit();

    expect(rest).toEqual([]);
    expect(entry).toMatchObject({
      municipalityId: sanRoqueId,
      // §46's barangay scope is the record's own barangay.
      barangayId: barangayOne,
      actorRole: BARANGAY_EMPLOYEE,
      entityType: RESIDENT_ENTITY_TYPE,
      entityId: created.id,
      action: RESIDENT_REGISTERED,
      correlationId: CORRELATION_ID,
    });
    expect(entry!.changedFields).toEqual(
      expect.arrayContaining(["residentCode", "firstName", "lastName", "dateOfBirth"]),
    );
  });

  it("revalidates the tenant's cached resident reads, and only the tenant's (ADR-0004)", async () => {
    await registeredResident();

    // The `residents` and `dashboard` sections plus the tenant-wide tag
    // ADR-0004 always flushes, and every tag begins with this municipality's
    // id — so a write can only ever invalidate its own tenant's reads.
    //
    // `dashboard` since #113: a registration moves every figure derived from
    // the roster. Pinned as the exact list rather than a `toContain`, so a
    // section dropped from the call site fails here (CODING_STANDARDS 8.5).
    expect(revalidated).toEqual([
      `t:${sanRoqueId}`,
      `t:${sanRoqueId}:residents`,
      `t:${sanRoqueId}:dashboard`,
    ]);
    expect(revalidated.every((tag) => !tag.includes(exampleCityId))).toBe(true);
  });

  it("revalidates nothing when the write rolled back", async () => {
    await asBarangayOneEmployee();

    audit.failWith = new Error("audit unavailable");

    expect((await register(residentInput())).status).toBe(500);
    // After the transaction, not before: a rollback must leave the cached
    // reads describing the rows that are actually there.
    expect(revalidated).toEqual([]);
  });

  it("keeps the mobile number out of the trail, which a different grant reads", async () => {
    await registeredResident({ mobileNumber: "0917 123 4567" });

    const [entry] = await residentAudit();

    // §73's data minimization: `org:audit:read` is held by a municipal
    // employee, who is explicitly not entitled to the number, so copying it
    // into `new_values` would hand it to them through a side door.
    expect(entry!.changedFields).not.toContain("mobileNumber");
    expect(JSON.stringify(entry!.newValues)).not.toContain("0917");
    expect(JSON.stringify(entry!.newValues)).not.toContain("09171234567");

    // The *fact* still travels, so §46's attribution is not lost with the
    // value: somebody recorded a contact number for this resident, and the
    // row says who.
    expect(entry!.changedFields).toContain("mobileNumberRecorded");
    expect(entry!.newValues).toMatchObject({ mobileNumberRecorded: true });
  });

  it("says so when no contact number was recorded at all", async () => {
    await registeredResident();

    const [entry] = await residentAudit();

    // `false` and absent are different answers, and an edit that later adds a
    // number has a previous value to change from (§46).
    expect(entry!.newValues).toMatchObject({ mobileNumberRecorded: false });
  });

  it("ignores a municipality or a barangay the caller puts in the body (§14, §80)", async () => {
    await asBarangayOneEmployee();

    const response = await register(
      residentInput({
        // Every spelling a caller might try, including the other tenant's
        // real ids and a barangay of their own municipality they have no
        // scope for. None of them is a field the contract has.
        municipalityId: exampleCityId,
        barangayId: poblacion,
        municipality_id: exampleCityId,
        barangay_id: exampleCityBarangay,
      }),
    );

    expect(response.status).toBe(201);

    const [row] = await rowsOf(sanRoqueId);

    expect(row).toMatchObject({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
    });
    expect(await rowsOf(exampleCityId)).toEqual([]);
  });

  it("ignores a tenant header a caller injects (§80, CODING_STANDARDS 2.2)", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      clerkUserId: "user_2barangay_one",
      barangayId: barangayOne,
      inbound: { "x-mics-municipality-id": exampleCityId },
    });

    expect((await register(residentInput())).status).toBe(201);
    expect((await rowsOf(sanRoqueId))[0]).toMatchObject({ municipalityId: sanRoqueId });
    expect(await rowsOf(exampleCityId)).toEqual([]);
  });

  it("refuses a body that is missing what §39 requires, against the offending input", async () => {
    await asBarangayOneEmployee();

    const response = await register({ firstName: "Juan" });
    const body = (await response.json()) as ErrorBody;

    // 422: the clerk has to change what they typed (§85).
    expect(response.status).toBe(422);
    expect(body.error?.code).toBe("VALIDATION_FAILED");
    expect(body.error?.correlationId).toBe(CORRELATION_ID);

    // Nothing written, no code spent, and no counter row invented for a
    // registration that did not happen.
    expect(await rowsOf(sanRoqueId)).toEqual([]);
    expect(await counterOf(sanRoqueId)).toEqual([]);
  });

  it("refuses a date of birth that is not a calendar day", async () => {
    await asBarangayOneEmployee();

    expect((await register(residentInput({ dateOfBirth: "2025-02-30" }))).status).toBe(422);
    expect((await register(residentInput({ dateOfBirth: "3000-01-01" }))).status).toBe(422);
    expect(await rowsOf(sanRoqueId)).toEqual([]);
  });
});

describe("who may register, and where (§21.3, §22.1)", () => {
  it("refuses a barangay employee who does not hold org:resident:create", async () => {
    // The denial test CODING_STANDARDS 8.2 asks for beside the approval one.
    await asBarangayOneEmployee([READ]);

    const response = await register(residentInput());

    expect(response.status).toBe(403);
    expect(((await response.json()) as ErrorBody).error?.code).toBe("FORBIDDEN");
    expect(await rowsOf(sanRoqueId)).toEqual([]);
  });

  it("refuses a municipal employee entirely: they hold no resident write (§78)", async () => {
    await asMunicipalEmployee();

    expect((await register(residentInput())).status).toBe(403);
    expect(await rowsOf(sanRoqueId)).toEqual([]);
  });

  it("refuses a municipality-wide actor even holding the permission (§22.1)", async () => {
    // A municipal administrator holds every §21.3 grant, and still cannot
    // register: there is no field in the body for a barangay, so the only
    // honest source for one is the actor's scope — and theirs names none.
    // Registration is a barangay's own act.
    await asMunicipalAdmin();

    const response = await register(residentInput());

    expect(response.status).toBe(403);
    expect(await rowsOf(sanRoqueId)).toEqual([]);
  });

  it("refuses a barangay role with no barangay assigned yet (§56.1, CODING_STANDARDS 1.4)", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      clerkUserId: "user_2unassigned",
      barangayId: null,
    });

    // An absent scope denies rather than widens: it must not file the record
    // in some barangay, and it must not file it in none.
    expect((await register(residentInput())).status).toBe(403);
    expect(await rowsOf(sanRoqueId)).toEqual([]);
  });

  it("files each employee's registration in their own barangay", async () => {
    await registeredResident();

    await asPoblacionEmployee();
    const response = await register(residentInput({ firstName: "Maria" }));

    expect(response.status).toBe(201);
    expect((await rowsOf(sanRoqueId)).map((row) => row.barangayId)).toEqual([
      barangayOne,
      poblacion,
    ]);
  });
});

describe("the capability gate, and what it does not grant (§33, ADR-0013)", () => {
  it("has no endpoint at all for a municipality without the registry", async () => {
    // Left at the seeded platform-wide default — off — for Example City. The
    // same method, the same body, the same kind of actor: the only difference
    // is the hostname (§14).
    await asExampleCityEmployee();

    const response = await register(residentInput(), EXAMPLE_CITY_HOST);
    const body = (await response.json()) as ErrorBody;

    // A 404 whose message is word for word what a record that does not exist
    // is answered with (CODING_STANDARDS 7.2).
    expect(response.status).toBe(404);
    expect(body.error?.code).toBe("FEATURE_DISABLED");
    expect(await rowsOf(exampleCityId)).toEqual([]);
  });

  it("takes the read with it, not only the write", async () => {
    const created = await registeredResident();

    await capability(sanRoqueId, false);
    await asBarangayOneEmployee();

    const response = await readResident(created.id);

    expect(response.status).toBe(404);
    expect(((await response.json()) as ErrorBody).error?.code).toBe("FEATURE_DISABLED");
  });

  it("grants nothing by being on: the permission refusal is unchanged", async () => {
    // The capability is on for San Roque throughout this suite. An actor
    // without `org:resident:create` is still refused, and with a 403 rather
    // than the gate's 404 — which is what proves the flag is not standing in
    // for the permission (CODING_STANDARDS 1.5).
    await asBarangayOneEmployee([READ]);

    expect((await register(residentInput())).status).toBe(403);
  });

  it("refuses before the flag is consulted, so a rollout cannot be probed", async () => {
    // Example City has the capability off. An actor there holding no resident
    // permission at all meets the permission's 403 first, exactly as they
    // would if it were on — so the status does not report the flag's state to
    // somebody who could not use it either way (§33's order).
    await signIn({
      host: EXAMPLE_CITY_HOST,
      organizationId: EXAMPLE_CITY_ORG,
      clerkUserId: "user_2examplecity",
      barangayId: exampleCityBarangay,
      permissions: [],
    });

    expect((await register(residentInput(), EXAMPLE_CITY_HOST)).status).toBe(403);
  });
});

describe("reading a resident by id (§79)", () => {
  it("answers the record to somebody entitled to it", async () => {
    const created = await registeredResident({ mobileNumber: "0917 123 4567" });

    const response = await readResident(created.id);
    const body = (await response.json()) as ResidentBody;

    expect(response.status).toBe(200);
    expect(body.data).toMatchObject({
      id: created.id,
      residentCode: "RES-000001",
      barangayName: "Barangay 1",
      firstName: "Juan",
    });
  });

  it("answers another municipality's id exactly as an id that names nothing", async () => {
    const created = await registeredResident();

    await capability(exampleCityId, true);
    await asExampleCityEmployee();

    const crossTenant = await readResident(created.id);
    const nowhere = await readResident(UNKNOWN_ID);

    // Not merely both 404: the same status, the same code and the same
    // message, because the two are not separate cases in the code that
    // produced them (§15, CODING_STANDARDS 7.2).
    expect(crossTenant.status).toBe(nowhere.status);
    expect(crossTenant.status).toBe(404);
    expect((await crossTenant.json()) as ErrorBody).toEqual(
      (await nowhere.json()) as ErrorBody,
    );
  });

  it("answers another barangay's resident the same way, to a barangay actor", async () => {
    const created = await registeredResident();

    await asPoblacionEmployee();

    const outOfScope = await readResident(created.id);
    const nowhere = await readResident(UNKNOWN_ID);

    expect(outOfScope.status).toBe(404);
    expect((await outOfScope.json()) as ErrorBody).toEqual(
      (await nowhere.json()) as ErrorBody,
    );
  });

  it("lets a municipal employee read across the barangays they consolidate (§78)", async () => {
    const created = await registeredResident();

    await asMunicipalEmployee();

    expect((await readResident(created.id)).status).toBe(200);
  });

  it("refuses an id that is not a UUID with the contract's answer, not a 500", async () => {
    await asBarangayOneEmployee();

    expect((await readResident("not-a-uuid")).status).toBe(422);
  });
});

describe("the mobile number is on the wire only where permitted (§51, §73)", () => {
  it("travels to a caller holding org:resident:update", async () => {
    const created = await registeredResident({ mobileNumber: "+63 917 123 4567" });

    const body = (await (await readResident(created.id)).json()) as ResidentBody;

    // As it was entered, not as it was normalized: the normalization is
    // matching machinery and the clerk typed what the resident said.
    expect(body.data?.mobileNumber).toBe("+63 917 123 4567");
  });

  it("is absent from a municipal employee's payload — absent, not blanked", async () => {
    const created = await registeredResident({ mobileNumber: "+63 917 123 4567" });

    await asMunicipalEmployee();

    const response = await readResident(created.id);
    const raw = await response.text();

    expect(response.status).toBe(200);
    // No key at all. `null` would be the system asserting this resident has no
    // number, which is a different and false statement (#73).
    expect(JSON.parse(raw).data).not.toHaveProperty("mobileNumber");
    // The number in both the spellings it exists in — as the clerk typed it,
    // and as ADR-0007 stored it — rather than a fragment of it. `"917"` was
    // the fragment this asserted until #97, and it is a false positive
    // waiting for a clock: a UUID v7 begins with the millisecond timestamp,
    // so every id minted in certain minutes spells `917` in its own prefix
    // and failed a payload that disclosed nothing (ADR-0003).
    for (const spelling of ["+63 917 123 4567", "+639171234567", "917 123 4567", "09171234567"]) {
      expect(raw).not.toContain(spelling);
    }
  });
});

describe("the code counter is gapless (ADR-0003, §84)", () => {
  it("gives two concurrent registrations two consecutive codes, and fails neither", async () => {
    await asBarangayOneEmployee();

    // Both requests are in flight at once against real Postgres. Without the
    // `FOR UPDATE` in `allocateResidentCode` they would read the same
    // `next_value` and the second would die on
    // `UNIQUE(municipality_id, resident_code)`.
    const [first, second] = await Promise.all([
      register(residentInput({ firstName: "Juan" })),
      register(residentInput({ firstName: "Maria" })),
    ]);

    expect([first.status, second.status]).toEqual([201, 201]);
    expect((await rowsOf(sanRoqueId)).map((row) => row.residentCode)).toEqual([
      "RES-000001",
      "RES-000002",
    ]);
    expect((await counterOf(sanRoqueId))[0]).toMatchObject({ nextValue: 3 });
  });

  it("returns the number a rolled-back registration spent", async () => {
    await asBarangayOneEmployee();

    // §84's other direction: the audit row fails, so the resident row and the
    // counter advance must both go with it (CODING_STANDARDS 4.2).
    audit.failWith = new Error("audit unavailable");

    expect((await register(residentInput())).status).toBe(500);
    expect(await rowsOf(sanRoqueId)).toEqual([]);
    // The counter row is gone with the rest of the transaction, so nothing
    // holds RES-000001.
    expect(await counterOf(sanRoqueId)).toEqual([]);

    audit.failWith = null;

    // The next registration takes the number the failed one had — no gap.
    const created = await registeredResident();

    expect(created.residentCode).toBe("RES-000001");
    expect((await residentAudit()).map((entry) => entry.action)).toEqual([
      RESIDENT_REGISTERED,
    ]);
  });

  it("counts per municipality, so the second tenant's first resident is RES-000001 too", async () => {
    await registeredResident();

    await capability(exampleCityId, true);
    await asExampleCityEmployee();

    const response = await register(residentInput(), EXAMPLE_CITY_HOST);
    const { data } = (await response.json()) as RegistrationBody;

    // §60's scoped unique constraint, and the reason for it: a table-wide
    // unique would make the second municipality's first registration fail.
    expect(response.status).toBe(201);
    expect(data).toMatchObject({
      outcome: "REGISTERED",
      resident: { residentCode: "RES-000001" },
    });
    expect((await rowsOf(sanRoqueId)).map((row) => row.residentCode)).toEqual([
      "RES-000001",
    ]);
  });

  it("leaves `municipalities` untouched by a registration", async () => {
    const [before] = await db
      .select()
      .from(municipalities)
      .where(eq(municipalities.id, sanRoqueId));

    await registeredResident();

    const [after] = await db
      .select()
      .from(municipalities)
      .where(eq(municipalities.id, sanRoqueId));

    expect(after).toEqual(before);
  });
});

describe("§83's indexes are on the table, not only in the schema file", () => {
  it("declares each one the registry's reads depend on", async () => {
    const { rows } = await db.execute<{ indexname: string; indexdef: string }>(
      sql`select indexname, indexdef from pg_indexes
          where schemaname = 'public' and tablename = 'residents'
          order by indexname`,
    );
    const byName = new Map(rows.map((row) => [row.indexname, row.indexdef]));

    // Asserted against the database rather than against the Drizzle schema,
    // because what §82's page latency depends on is the index Postgres has —
    // and a migration that was generated but never applied would satisfy the
    // schema file alone.
    expect([...byName.keys()]).toEqual(
      expect.arrayContaining([
        "residents_municipality_id_barangay_id_idx",
        "residents_municipality_id_date_of_birth_idx",
        "residents_municipality_id_status_idx",
        "residents_last_name_idx",
        "residents_normalized_name_trgm_idx",
        // #81's, which is what §50's list total is answered from rather than
        // one of §83's own — see `docs/runbooks/scale-proof.md`. #91 moved it
        // when the lifecycle predicate grew §44's exclusion.
        "residents_municipality_id_barangay_id_in_circulation_idx",
        // #124's, the same shape over §40's column: what §48's age-group card
        // is answered from, and the reason the card is not a sequential scan
        // of the whole table — same runbook.
        "residents_municipality_id_date_of_birth_in_circulation_idx",
        // #125's pair, the same shape again over §39's two closed sets: what
        // §49's sex and civil-status cards are answered from, under both a
        // municipal and a barangay scope — same runbook.
        "residents_scoped_sex_in_circulation_idx",
        "residents_scoped_civil_status_in_circulation_idx",
        // #125's third, partial on §44's stricter test rather than on the
        // registry's: what §48's duplicates card resolves each candidate pair's
        // two residents through, instead of the deployment-wide primary key.
        "residents_municipality_id_id_barangay_id_active_idx",
        // §60's scoped unique, which is also the index the code is looked up
        // by (§51's "Resident ID" search field).
        "residents_municipality_id_resident_code_key",
      ]),
    );

    // ADR-0007's index is a trigram GIN one specifically: a btree over the
    // same column would exist, satisfy a name check, and serve none of the
    // similarity queries §42 and §51 are built on.
    expect(byName.get("residents_normalized_name_trgm_idx")).toContain("USING gin");
    expect(byName.get("residents_normalized_name_trgm_idx")).toContain("gin_trgm_ops");
    /*
      #81's is a *partial* index specifically, and for the same reason: the
      whole point of it is that the list's lifecycle predicate is the index's
      own, so the total is answered without visiting the heap. A full index
      over the same two columns would exist, satisfy the name check above, and
      leave the count doing what #80 found it doing. This is the gate's copy of
      that claim — `pnpm test:scale` reads the plan, and it does not run here.

      **Both halves of the predicate are named** (#91). The soft-delete
      exclusion alone was enough until §44's merged records joined it, and a
      merged record is not soft-deleted — so an index still partial on
      `deleted_at is null` by itself would be one clause short of the query,
      which costs the count its `Heap Fetches: 0` while still looking like an
      index scan in every plan and passing every other assertion here.
    */
    /*
      All four of them, and the same `WHERE` on each (#124, #125). They are
      partial on one predicate because they are partial on one *function* —
      `residentInCirculation`, called by the query and by every one of the
      declarations — and `tests/unit/resident-circulation.test.ts` is what
      holds the migrations to its text. This is the half that reads the
      database, so it is also what catches a migration generated and never
      applied.
    */
    for (const index of [
      "residents_municipality_id_barangay_id_in_circulation_idx",
      "residents_municipality_id_date_of_birth_in_circulation_idx",
      "residents_scoped_sex_in_circulation_idx",
      "residents_scoped_civil_status_in_circulation_idx",
    ]) {
      expect(byName.get(index), index).toContain(
        "WHERE ((deleted_at IS NULL) AND (status <> 'MERGED'::resident_status))",
      );
    }

    /*
      §44's index is partial on the *stricter* test and is asserted separately
      for that reason (#125). `pairInCirculation` asks for the active record on
      both sides of a pair — an archived one is withdrawn from the queue and
      §47's restore puts it back — so an index partial on the registry's weaker
      exclusion would still be usable here and would stop being index-*only*,
      because `status` would then have to be rechecked against a column this
      index does not carry. Asserting it against the loop above would be
      asserting the wrong predicate and passing.
    */
    expect(
      byName.get("residents_municipality_id_id_barangay_id_active_idx"),
    ).toContain(
      "WHERE ((deleted_at IS NULL) AND (status = 'ACTIVE'::resident_status))",
    );

    /*
      **The column order, for the two indexes whose names stopped carrying it**
      (#125). Every other index on this table is named for its columns in
      order, so the name check above is also an order check; these two are
      shortened to `scoped` because the literal drizzle name runs past the 63
      characters PostgreSQL truncates an identifier at, and `scoped` says which
      two columns without saying where they sit.

      Order is the one decision in #125 that was arrived at by measuring rather
      than by reasoning, and the wrong one passes every assertion above.
      `(municipality_id, barangay_id, sex)` covers both readers, is partial on
      the same predicate and carries the same name — and takes three of #81's
      index's plans, which only `pnpm test:scale` sees and which the gate
      deliberately does not run. The grouped column is second so that the
      aggregate arrives already grouped and so that a query binding
      `barangay_id` alone cannot reach this index as a range.
    */
    expect(byName.get("residents_scoped_sex_in_circulation_idx")).toContain(
      "(municipality_id, sex, barangay_id)",
    );
    expect(
      byName.get("residents_scoped_civil_status_in_circulation_idx"),
    ).toContain("(municipality_id, civil_status, barangay_id)");
  });
});
