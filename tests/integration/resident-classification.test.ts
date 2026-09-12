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
  residentCodeCounters,
  residents,
  systemSettings,
  users,
} from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

/**
 * Ticket #75 against real Postgres (PRD §40): age and classification derived
 * at read time, from the *municipality's* thresholds.
 *
 * The acceptance criterion this suite exists for is the one no unit test can
 * make: two municipalities, the same date of birth, different thresholds, and
 * two different readings — through the real route handler, off real rows, with
 * §29's inheritance resolved the way production resolves it. That is what
 * makes a stored classification wrong (#7), and it is the decision most likely
 * to be optimised away later.
 *
 * Everything around it is the fallback chain, because "a municipality that has
 * never been configured behaves exactly as it does today" is a promise about
 * three layers and only the database can say which one answered: the tenant's
 * own row, the platform default row, and `serverEnv()`.
 *
 * Clerk is the one thing faked, at the SDK boundary (§16.1), in the shape
 * `tests/integration/resident-registration.test.ts` uses. The proxy, the
 * session reconciliation, the permission and scope checks, the §33 gate, the
 * repository and the payload are the production code.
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

vi.mock("next/headers", () => ({
  headers: async () => request.headers,
}));

vi.mock("next/cache", () => ({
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

const { db, closeClient, transactionalDb } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES, PLATFORM_SETTINGS } = await import("@/db/seed");
const { trustedRequestHeaders } = await import("@/proxy");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { featureFlagRowCache } = await import("@/modules/feature-flags/source");
const { RESIDENT_REGISTRY_FLAG, resolveClassificationBasis } = await import(
  "@/modules/residents"
);
const { MINOR_MAX_AGE_SETTING, SENIOR_MIN_AGE_SETTING } = await import(
  "@/modules/residents/thresholds"
);
const { POST: REGISTER } = await import("@/app/api/residents/route");
const { GET: READ_RESIDENT } = await import("@/app/api/residents/[id]/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "8c1f0f3c-2a44-4a6e-9b2f-7c8d1e4a5b75";

const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";

const BARANGAY_EMPLOYEE = "org:barangay_employee";
const BARANGAY_GRANTS = [
  "org:resident:read",
  "org:resident:create",
  "org:resident:update",
];

/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT = "test";

/**
 * The day every case below is read on, fixed so an assertion about an age is
 * an assertion and not a slowly rotting arithmetic fact.
 *
 * Noon in Manila, deliberately away from either midnight: the timezone
 * boundary itself is `tests/unit/resident-classification.test.ts`'s subject,
 * and a fixture sitting on it would make every case here a second test of it.
 */
const TODAY_IN_MANILA = "2026-09-11";
const NOON_IN_MANILA = new Date("2026-09-11T04:00:00.000Z");

/**
 * One date of birth, read by two municipalities — the acceptance criterion's
 * "the same date of birth".
 *
 * 20 years old on `TODAY_IN_MANILA`: an adult under §40's defaults, and a
 * minor anywhere the local threshold is higher.
 */
const TWENTY_YEARS = "2006-05-01";
/** 65 years old: a senior citizen under §40's defaults, and not under 70. */
const SIXTY_FIVE_YEARS = "1961-05-01";

let sanRoqueId = "";
let exampleCityId = "";
let barangayOne = "";
let exampleCityBarangay = "";

type ClassificationBody = {
  error?: { code: string };
  data?: {
    id: string;
    dateOfBirth: string;
    classification: {
      age: number;
      ageGroup: string;
      isMinor: boolean;
      isSenior: boolean;
      asOf: string;
    };
  };
};

function beginRequest(host: string, path: string): void {
  const headers = trustedRequestHeaders(
    new NextRequest(`http://${host}${path}`, {
      headers: new Headers({ host, "user-agent": "vitest" }),
    }),
  );

  headers.set(CORRELATION_HEADER, CORRELATION_ID);

  request.scope = {};
  request.headers = headers;
}

/** A barangay employee of one municipality, on that municipality's hostname. */
async function signIn(options: {
  host: string;
  organizationId: string;
  clerkUserId: string;
  barangayId: string;
}): Promise<void> {
  beginRequest(options.host, "/api/residents");
  clerk.session = {
    userId: options.clerkUserId,
    orgId: options.organizationId,
    orgRole: BARANGAY_EMPLOYEE,
    orgPermissions: BARANGAY_GRANTS,
  };
  clerk.publicMetadata = {};

  await mirrorMembership(db, {
    clerkOrgId: options.organizationId,
    clerkUserId: options.clerkUserId,
    role: BARANGAY_EMPLOYEE,
    barangayId: options.barangayId,
  });
}

const asSanRoqueEmployee = () =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2barangay_one",
    barangayId: barangayOne,
  });

const asExampleCityEmployee = () =>
  signIn({
    host: EXAMPLE_CITY_HOST,
    organizationId: EXAMPLE_CITY_ORG,
    clerkUserId: "user_2examplecity",
    barangayId: exampleCityBarangay,
  });

/** §29's override row, which is how the registry is switched on for a tenant. */
function capability(municipalityId: string) {
  featureFlagRowCache.clear();

  return db
    .insert(featureFlags)
    .values({
      key: RESIDENT_REGISTRY_FLAG,
      municipalityId,
      environment: ENVIRONMENT,
      enabled: true,
    })
    .onConflictDoUpdate({
      target: [featureFlags.key, featureFlags.municipalityId, featureFlags.environment],
      set: { enabled: true },
    });
}

/**
 * A threshold row, at either scope — a municipality's own, or the platform
 * default when `municipalityId` is null (#75).
 *
 * #76 is the surface an administrator will use; here the row is the fixture,
 * written the way the seed writes the platform's.
 */
function setThreshold(
  municipalityId: string | null,
  key: string,
  value: unknown,
): Promise<unknown> {
  return db
    .insert(systemSettings)
    .values({ municipalityId, key, value })
    .onConflictDoUpdate({
      target: [systemSettings.municipalityId, systemSettings.key],
      set: { value },
    });
}

const register = (host: string, dateOfBirth: string) =>
  REGISTER(
    new Request(`http://${host}/api/residents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        firstName: "Juan",
        lastName: "Dela Cruz",
        dateOfBirth,
        sex: "MALE",
        civilStatus: "SINGLE",
      }),
    }),
  );

/** A read as one arrives: with ADR-0004's scope key. */
async function readResident(id: string): Promise<ClassificationBody> {
  const url = new URL(`http://${request.headers.get("host")}/api/residents/${id}`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  const response = await READ_RESIDENT(new Request(url), {
    params: Promise.resolve({ id }),
  } as RouteContext<"/api/residents/[id]">);

  return (await response.json()) as ClassificationBody;
}

/** Registers a resident as the currently signed-in employee and reads it back. */
async function registeredAndRead(
  host: string,
  dateOfBirth: string,
): Promise<NonNullable<ClassificationBody["data"]>> {
  // Since #92 the registration answers `{ outcome, resident }` rather than the
  // record alone. `duplicate_detection` is off here, so the outcome is always
  // a record — and each fixture is read back by id anyway, which is what this
  // suite is actually about.
  const created = (await (await register(host, dateOfBirth)).json()) as {
    data?: { outcome: string; resident: { id: string } };
  };

  expect(created.data?.outcome).toBe("REGISTERED");

  const read = await readResident(created.data!.resident.id);

  expect(read.data).toBeDefined();

  return read.data!;
}

/**
 * A context of the kind the routes build, for driving the resolution directly.
 *
 * The layering cases below use this rather than a whole request, because what
 * they are about is which of three layers answered — and a route read would
 * assert that through two more moving parts without saying anything more.
 */
function contextFor(municipalityId: string) {
  return {
    municipalityId,
    clerkUserId: "user_2local",
    organizationId: SAN_ROQUE_ORG,
    actorId: null,
    actorRole: BARANGAY_EMPLOYEE,
    permissions: BARANGAY_GRANTS,
    scope: { kind: "MUNICIPALITY" } as const,
    correlationId: CORRELATION_ID,
    ipAddress: null,
    userAgent: null,
  };
}

async function barangayIdNamed(municipalityId: string, name: string): Promise<string> {
  const [row] = await db
    .select({ id: barangays.id })
    .from(barangays)
    .where(sql`${barangays.municipalityId} = ${municipalityId} and ${barangays.name} = ${name}`);

  return row!.id;
}

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
});

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  // Only `Date`: the pg driver's own timers have to keep running, and the
  // calendar is the only clock §40 reads.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOON_IN_MANILA);

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings}, ${featureFlags}, ${barangays}, ${residents}, ${residentCodeCounters} cascade`,
  );
  await seed(db);
  featureFlagRowCache.clear();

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
      db.update(municipalities).set({ clerkOrgId }).where(eq(municipalities.id, id!)),
    ),
  );

  await db.delete(users);

  [barangayOne, exampleCityBarangay] = await Promise.all([
    barangayIdNamed(sanRoqueId, "Barangay 1"),
    barangayIdNamed(exampleCityId, "Barangay 1"),
  ]);

  await Promise.all([capability(sanRoqueId), capability(exampleCityId)]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

describe("two municipalities, one date of birth (§40, #75)", () => {
  it("classifies it differently under each municipality's own thresholds", async () => {
    // San Roque keeps §40's defaults — it has no row of its own, which is the
    // state every municipality starts in. Example City's council has decided
    // locally that a minor is anyone up to 25 and a senior citizen is 70.
    await Promise.all([
      setThreshold(exampleCityId, MINOR_MAX_AGE_SETTING, 25),
      setThreshold(exampleCityId, SENIOR_MIN_AGE_SETTING, 70),
    ]);

    await asSanRoqueEmployee();
    const sanRoqueReading = await registeredAndRead(SAN_ROQUE_HOST, TWENTY_YEARS);

    await asExampleCityEmployee();
    const exampleCityReading = await registeredAndRead(
      EXAMPLE_CITY_HOST,
      TWENTY_YEARS,
    );

    // The same stored value, on the wire from both.
    expect(sanRoqueReading.dateOfBirth).toBe(TWENTY_YEARS);
    expect(exampleCityReading.dateOfBirth).toBe(TWENTY_YEARS);

    // The same age, because an age is not a matter of local policy.
    expect(sanRoqueReading.classification.age).toBe(20);
    expect(exampleCityReading.classification.age).toBe(20);

    // And two different classifications, which is the whole ticket.
    expect(sanRoqueReading.classification).toMatchObject({
      ageGroup: "ADULT",
      isMinor: false,
      isSenior: false,
    });
    expect(exampleCityReading.classification).toMatchObject({
      ageGroup: "MINOR",
      isMinor: true,
      isSenior: false,
    });
  });

  it("does the same at the senior citizen threshold", async () => {
    await setThreshold(exampleCityId, SENIOR_MIN_AGE_SETTING, 70);

    await asSanRoqueEmployee();
    const sanRoqueReading = await registeredAndRead(SAN_ROQUE_HOST, SIXTY_FIVE_YEARS);

    await asExampleCityEmployee();
    const exampleCityReading = await registeredAndRead(
      EXAMPLE_CITY_HOST,
      SIXTY_FIVE_YEARS,
    );

    expect(sanRoqueReading.classification).toMatchObject({
      age: 65,
      ageGroup: "SENIOR",
      isSenior: true,
    });
    expect(exampleCityReading.classification).toMatchObject({
      age: 65,
      ageGroup: "ADULT",
      isSenior: false,
    });
  });

  it("does not let one municipality's threshold reach the other's residents", async () => {
    // The tenancy half of the same criterion: the resolution is narrowed by
    // `tenantOwnedOrGlobal`, so the only row outside a municipality's own that
    // it can read is the platform default (CODING_STANDARDS 1.2).
    await setThreshold(exampleCityId, MINOR_MAX_AGE_SETTING, 25);

    const [sanRoque, exampleCity] = await Promise.all([
      resolveClassificationBasis(contextFor(sanRoqueId), db),
      resolveClassificationBasis(contextFor(exampleCityId), db),
    ]);

    expect(sanRoque.thresholds.minorMaxAge).toBe(17);
    expect(exampleCity.thresholds.minorMaxAge).toBe(25);
  });
});

describe("where a threshold comes from (§40's three layers, #75)", () => {
  it("takes the municipality's own row over the platform default", async () => {
    await setThreshold(null, MINOR_MAX_AGE_SETTING, 21);
    await setThreshold(sanRoqueId, MINOR_MAX_AGE_SETTING, 15);

    const basis = await resolveClassificationBasis(contextFor(sanRoqueId), db);

    expect(basis.thresholds.minorMaxAge).toBe(15);
  });

  it("falls back to the platform default for a municipality that has set none", async () => {
    // The platform row is moved off §40's own default so that inheriting it is
    // distinguishable from reading the environment behind it.
    await setThreshold(null, MINOR_MAX_AGE_SETTING, 21);

    const basis = await resolveClassificationBasis(contextFor(sanRoqueId), db);

    expect(basis.thresholds.minorMaxAge).toBe(21);
    // The key it did not set still comes from the seeded platform row: the
    // layers answer per key, so moving one threshold does not orphan the other.
    expect(basis.thresholds.seniorMinAge).toBe(60);
  });

  it("falls back to the environment when the table holds no row at all", async () => {
    // The state a deployment is in before `pnpm db:seed` has ever run, which
    // is a real state: the application boots and serves first.
    await db.delete(systemSettings);

    const basis = await resolveClassificationBasis(contextFor(sanRoqueId), db);

    expect(basis.thresholds).toEqual({ minorMaxAge: 17, seniorMinAge: 60 });
  });

  it("leaves a municipality that has never been configured exactly as it was", async () => {
    // The seeded platform rows are §40's own defaults, so this is the
    // behaviour every tenant had before this ticket — asserted against the
    // seed rather than against two literals, so a change to §40's defaults
    // shows up here as one edit.
    const seeded = Object.fromEntries(
      PLATFORM_SETTINGS.map((setting) => [setting.key, setting.value]),
    );

    const basis = await resolveClassificationBasis(contextFor(sanRoqueId), db);

    expect(basis.thresholds).toEqual({
      minorMaxAge: seeded[MINOR_MAX_AGE_SETTING],
      seniorMinAge: seeded[SENIOR_MIN_AGE_SETTING],
    });
  });

  it("ignores a row whose value is not an age, and reads the layer behind it", async () => {
    // The column is `jsonb` and the value is administrator-supplied through
    // #76, so a string or a negative number is a row this read path has to
    // survive rather than a shape it may assume. It must not take a
    // municipality's registry down (§85, CODING_STANDARDS 2.4, 7.1).
    await setThreshold(sanRoqueId, MINOR_MAX_AGE_SETTING, "eighteen");
    await setThreshold(sanRoqueId, SENIOR_MIN_AGE_SETTING, -3);

    const basis = await resolveClassificationBasis(contextFor(sanRoqueId), db);

    expect(basis.thresholds).toEqual({ minorMaxAge: 17, seniorMinAge: 60 });
  });

  it("reads today on the Philippine calendar", async () => {
    const basis = await resolveClassificationBasis(contextFor(sanRoqueId), db);

    expect(basis.asOf).toBe(TODAY_IN_MANILA);
  });
});

describe("nothing about §40 is stored (#75)", () => {
  it("reads a birthday differently the next morning, with nothing written", async () => {
    // Story 9, as a fact about the database rather than about a function: the
    // row is written once and read twice, and the reading changes because the
    // day did. Nothing ran in between — no job, no migration, no update.
    await asSanRoqueEmployee();

    const eighteenTomorrow = "2008-09-12";
    const created = (await (
      await register(SAN_ROQUE_HOST, eighteenTomorrow)
    ).json()) as { data?: { outcome: string; resident: { id: string } } };

    const today = await readResident(created.data!.resident.id);

    expect(today.data!.classification).toMatchObject({
      age: 17,
      ageGroup: "MINOR",
      isMinor: true,
      asOf: "2026-09-11",
    });

    const [before] = await db
      .select()
      .from(residents)
      .where(eq(residents.id, created.data!.resident.id));

    vi.setSystemTime(new Date("2026-09-12T04:00:00.000Z"));

    // A new request, because the basis is resolved once per request on purpose.
    await asSanRoqueEmployee();

    const tomorrow = await readResident(created.data!.resident.id);

    expect(tomorrow.data!.classification).toMatchObject({
      age: 18,
      ageGroup: "ADULT",
      isMinor: false,
      asOf: "2026-09-12",
    });

    const [after] = await db
      .select()
      .from(residents)
      .where(eq(residents.id, created.data!.resident.id));

    // The row is byte-for-byte what it was, `updated_at` included: the second
    // reading was not a write.
    expect(after).toEqual(before);
  });

  it("has no column §40 could go stale in", async () => {
    // The tripwire for the optimisation #7 warns about. A classification
    // column added later would pass every other test in this suite while
    // being wrong the day after a birthday or a threshold change, so the
    // absence is asserted rather than assumed (CODING_STANDARDS 8.5).
    const columns = await db.execute<{ column_name: string }>(
      sql`select column_name from information_schema.columns
          where table_schema = 'public' and table_name = 'residents'
          order by column_name`,
    );

    const derived = columns.rows
      .map((row) => row.column_name)
      .filter((name) => /age|classification|minor|senior/.test(name));

    expect(derived).toEqual([]);

    // And no generated column anywhere on the table, which would be the same
    // mistake expressed in DDL — and would additionally be unable to see the
    // municipality's thresholds at all.
    const generated = await db.execute<{ column_name: string }>(
      sql`select column_name from information_schema.columns
          where table_schema = 'public' and table_name = 'residents'
            and is_generated <> 'NEVER'`,
    );

    expect(generated.rows).toEqual([]);
  });
});

describe("system_settings' municipality scope (#75)", () => {
  it("lets two municipalities hold the same key with different values", async () => {
    await setThreshold(sanRoqueId, MINOR_MAX_AGE_SETTING, 15);
    await setThreshold(exampleCityId, MINOR_MAX_AGE_SETTING, 25);

    const rows = await db
      .select({ municipalityId: systemSettings.municipalityId, value: systemSettings.value })
      .from(systemSettings)
      .where(eq(systemSettings.key, MINOR_MAX_AGE_SETTING))
      .orderBy(systemSettings.municipalityId);

    // Three rows for one key: the platform default the seed wrote, and one
    // each. Before #75 the table-wide unique on `key` allowed exactly one.
    expect(rows).toHaveLength(3);
    expect(rows.filter((row) => row.municipalityId === null)).toHaveLength(1);
  });

  it("still refuses a second platform default for a key", async () => {
    // `NULLS NOT DISTINCT`: without it every re-run of the seed would insert
    // another global row and the fallback would be whichever one the query
    // happened to return first.
    await expect(
      db
        .insert(systemSettings)
        .values({ municipalityId: null, key: MINOR_MAX_AGE_SETTING, value: 21 }),
    ).rejects.toThrow();
  });

  it("takes a municipality's settings with the municipality", async () => {
    await setThreshold(sanRoqueId, MINOR_MAX_AGE_SETTING, 15);

    await db.delete(municipalities).where(eq(municipalities.id, sanRoqueId));

    const remaining = await db
      .select({ municipalityId: systemSettings.municipalityId })
      .from(systemSettings)
      .where(eq(systemSettings.key, MINOR_MAX_AGE_SETTING));

    // The tenant's row cascaded; the platform default, which never had a
    // municipality to cascade from, is still there.
    expect(remaining).toEqual([{ municipalityId: null }]);
  });
});
