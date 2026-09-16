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
  residentCodeCounters,
  residents,
  systemSettings,
  users,
} from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";
import type { FeatureFlagKey } from "@/lib/feature-flags/registry";

/**
 * Ticket #129 end to end (PRD §21.3, §22.1, §33, §39, §40, §47, §50.1, §53,
 * §61, §62, §80, §85): §53's five demographic reports, through the real route
 * handlers over real rows.
 *
 * It runs against the local Postgres, so §62's pipeline, the §21.3 permission,
 * the §22.1 scope, the §33 gate and the error contract (§85) are the
 * production ones. Clerk is the one thing faked, at the SDK boundary (§16.1),
 * in the shape `tests/integration/reports-residents-by-barangay.test.ts` uses —
 * and this suite is deliberately that one's sibling rather than an extension of
 * it, because the five reports here are five endpoints and the claims below are
 * about how they agree with each other.
 *
 * Eight claims, each an acceptance criterion stated where only a database can
 * settle it:
 *
 * 1. **The three distributions read Phase 9's aggregates rather than new SQL.**
 *    Asserted against `/api/dashboard/age-groups`, `/api/dashboard/residents-by-sex`
 *    and `/api/dashboard/residents-by-civil-status`' own answers rather than
 *    numbers written here, which would be a third opinion that could agree with
 *    neither.
 * 2. **A value in a closed set that nobody holds appears at `0` rather than
 *    being absent** — over §39's two columns and §40's three groups, including
 *    a register that holds nobody at all.
 * 3. **Minors and senior citizens by barangay render one entry per barangay in
 *    scope, including barangays at zero.**
 * 4. **The per-barangay figures sum to the corresponding age-group figure for
 *    the same scope** — the test that catches a second classification basis,
 *    made for both groups and under both scopes.
 * 5. **Age groups come from the municipality's thresholds, resolved once per
 *    request.** Moving a threshold moves every one of these reports on the next
 *    read, together, and a resident on a boundary is counted in exactly one
 *    group by every one of them.
 * 6. **A barangay user sees only their own barangay's figures, however the
 *    parameters are supplied**, and another municipality's is unreachable.
 * 7. **Each report carries its parameters in the URL**, and a reload of the
 *    same address renders the same report.
 * 8. **All five are core**: reachable with `advanced_reports` genuinely *off*
 *    given `org:report:read`, and refused without that permission whether the
 *    capability is on or off.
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
const { seed, DEMO_BARANGAY_COUNT, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { trustedRequestHeaders } = await import("@/proxy");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { featureFlagRowCache } = await import("@/modules/feature-flags/source");
const { DASHBOARD_FLAG } = await import("@/modules/dashboard");
const { ADVANCED_REPORTS_FLAG } = await import("@/modules/reports/capability");
const { normalizeResidentName } = await import("@/modules/residents/normalization");
const { residentCalendarToday } = await import("@/modules/residents/calendar");
const { AGE_GROUPS, latestBirthDateForAge } = await import(
  "@/modules/residents/classification"
);
const { RESIDENT_SEXES, CIVIL_STATUSES } = await import(
  "@/modules/residents/contract"
);
const { MINOR_MAX_AGE_SETTING, SENIOR_MIN_AGE_SETTING } = await import(
  "@/modules/residents/thresholds"
);
const { mirrorMembership } = await import("../helpers/mirror");

const AGE_GROUP_REPORT = await import("@/app/api/reports/residents-by-age-group/route");
const SEX_REPORT = await import("@/app/api/reports/residents-by-sex/route");
const CIVIL_STATUS_REPORT = await import(
  "@/app/api/reports/residents-by-civil-status/route"
);
const MINORS_REPORT = await import("@/app/api/reports/minors-by-barangay/route");
const SENIORS_REPORT = await import(
  "@/app/api/reports/senior-citizens-by-barangay/route"
);
const DASHBOARD_AGE_GROUPS = await import("@/app/api/dashboard/age-groups/route");
const DASHBOARD_SEX = await import("@/app/api/dashboard/residents-by-sex/route");
const DASHBOARD_CIVIL_STATUS = await import(
  "@/app/api/dashboard/residents-by-civil-status/route"
);

const CORRELATION_ID = "1d4f8a20-6c31-4e7b-9a52-83bd05c1f7e2";

const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";

const BARANGAY_EMPLOYEE = "org:barangay_employee";
const MUNICIPAL_EMPLOYEE = "org:municipal_employee";

const REPORT_READ = "org:report:read";
const RESIDENT_READ = "org:resident:read";

const READER_GRANTS = [REPORT_READ, RESIDENT_READ];

/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT = "test";

/**
 * The five endpoints under test, each with the dashboard endpoint it must not
 * disagree with — `null` where §48 publishes no such figure, which is what
 * makes the two per-barangay reports the new shape #129 built.
 *
 * A table rather than five hand-written sections, because most of the claims
 * below are made about all five: a report that answered a different status code
 * from its siblings, or that leaked another municipality's rows, would be one
 * `it.each` row failing rather than a section somebody forgot to copy.
 */
const REPORTS = [
  {
    key: "residents-by-age-group" as const,
    path: "/api/reports/residents-by-age-group",
    handler: AGE_GROUP_REPORT.GET,
    shape: "counts" as const,
  },
  {
    key: "residents-by-sex" as const,
    path: "/api/reports/residents-by-sex",
    handler: SEX_REPORT.GET,
    shape: "counts" as const,
  },
  {
    key: "residents-by-civil-status" as const,
    path: "/api/reports/residents-by-civil-status",
    handler: CIVIL_STATUS_REPORT.GET,
    shape: "counts" as const,
  },
  {
    key: "minors-by-barangay" as const,
    path: "/api/reports/minors-by-barangay",
    handler: MINORS_REPORT.GET,
    shape: "entries" as const,
  },
  {
    key: "senior-citizens-by-barangay" as const,
    path: "/api/reports/senior-citizens-by-barangay",
    handler: SENIORS_REPORT.GET,
    shape: "entries" as const,
  },
];

let sanRoqueId = "";
let exampleCityId = "";
let barangayOne = "";
let poblacion = "";
let sanIsidro = "";
let bagongSilang = "";
let exampleCityBarangay = "";

type ErrorBody = {
  error?: { code: string; message: string; correlationId: string };
};

type Entry = { barangayId: string; name: string; total: number };

type Body = ErrorBody & {
  data?: { entries?: Entry[]; counts?: Record<string, number> };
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
        "x-forwarded-for": "203.0.113.11",
        // Whatever a caller sent under the names the proxy sets for itself
        // (§80, CODING_STANDARDS 2.2). Empty for every request but the ones
        // that spoof a tenant.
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
  role?: string;
  permissions?: string[];
  barangayId?: string | null;
  inbound?: Record<string, string>;
}): Promise<void> {
  const clerkUserId = options.clerkUserId ?? "user_2clerk";

  beginRequest(options.host, "/api/reports", options.inbound);
  clerk.session = {
    userId: clerkUserId,
    orgId: options.organizationId,
    orgRole: options.role ?? BARANGAY_EMPLOYEE,
    orgPermissions: options.permissions ?? READER_GRANTS,
  };
  clerk.publicMetadata = {};

  await mirrorMembership(db, {
    clerkOrgId: options.organizationId,
    clerkUserId,
    role: options.role ?? BARANGAY_EMPLOYEE,
    barangayId: options.barangayId ?? null,
  });
}

/** San Roque's Barangay 1 employee: scoped to one barangay (§22.1). */
const asBarangayOneEmployee = (
  permissions: string[] = READER_GRANTS,
  inbound: Record<string, string> = {},
) =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2barangay_one",
    barangayId: barangayOne,
    permissions,
    inbound,
  });

/** §78's municipal employee: municipality-wide scope, reads every barangay. */
const asMunicipalEmployee = (
  permissions: string[] = READER_GRANTS,
  inbound: Record<string, string> = {},
) =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2municipal",
    role: MUNICIPAL_EMPLOYEE,
    permissions,
    inbound,
  });

const asExampleCityEmployee = () =>
  signIn({
    host: EXAMPLE_CITY_HOST,
    organizationId: EXAMPLE_CITY_ORG,
    clerkUserId: "user_2examplecity",
    role: MUNICIPAL_EMPLOYEE,
  });

/** The URL a request arrives at, carrying ADR-0004's scope key. */
async function urlFor(path: string, search = ""): Promise<URL> {
  const url = new URL(`http://${request.headers.get("host")}${path}${search}`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return url;
}

type Handler = (request: Request) => Promise<Response>;

const call = async (handler: Handler, path: string, search = "") =>
  handler(new Request(await urlFor(path, search)));

/** One endpoint's body, with a 200 asserted and the error printed if not. */
async function read(handler: Handler, path: string, search = ""): Promise<Body> {
  const response = await call(handler, path, search);
  const body = (await response.json()) as Body;

  expect(response.status, JSON.stringify(body.error)).toBe(200);

  return body;
}

const counts = async (handler: Handler, path: string, search = "") =>
  (await read(handler, path, search)).data!.counts!;

const entries = async (handler: Handler, path: string, search = "") =>
  (await read(handler, path, search)).data!.entries!;

const ageGroups = () =>
  counts(AGE_GROUP_REPORT.GET, "/api/reports/residents-by-age-group");
const sexes = () => counts(SEX_REPORT.GET, "/api/reports/residents-by-sex");
const civilStatuses = () =>
  counts(CIVIL_STATUS_REPORT.GET, "/api/reports/residents-by-civil-status");
const minors = (search = "") =>
  entries(MINORS_REPORT.GET, "/api/reports/minors-by-barangay", search);
const seniors = (search = "") =>
  entries(SENIORS_REPORT.GET, "/api/reports/senior-citizens-by-barangay", search);

/** §29's override row, which is how a capability is switched on for a tenant. */
function capability(municipalityId: string, key: FeatureFlagKey, enabled: boolean) {
  featureFlagRowCache.clear();

  return db
    .insert(featureFlags)
    .values({ key, municipalityId, environment: ENVIRONMENT, enabled })
    .onConflictDoUpdate({
      target: [featureFlags.key, featureFlags.municipalityId, featureFlags.environment],
      set: { enabled },
    });
}

/**
 * §40's thresholds as a municipality's own setting (§76).
 *
 * Written as a `system_settings` row scoped to the municipality, which is the
 * shape `/settings/thresholds` produces — so "the age groups come from the
 * municipality's thresholds" is asserted against the mechanism a municipal
 * administrator actually uses rather than against an environment variable.
 */
function threshold(municipalityId: string, key: string, value: number) {
  return db
    .insert(systemSettings)
    .values({ key, municipalityId, value })
    .onConflictDoUpdate({
      target: [systemSettings.municipalityId, systemSettings.key],
      set: { value },
    });
}

/**
 * Today, as §40 reckons it — the day every date of birth below is built
 * backwards from.
 *
 * Read from the registry's own calendar rather than from `new Date()`, because
 * that module is what `resolveClassificationBasis` reads and the two must agree
 * about which day it is in `Asia/Manila` (§78). A fixture built from the
 * process's local midnight would classify differently from the endpoint for the
 * hours the two disagree, once a year, in CI.
 */
const TODAY = residentCalendarToday();

/**
 * A date of birth for somebody who is exactly `age` today.
 *
 * `latestBirthDateForAge` and never a hand-written year (ADR-0020, #75, #76):
 * the fixture is built from §40's own arithmetic, so a resident this suite
 * calls "aged 17" is aged 17 by the same function the endpoint counts them
 * with — including on 29 February, which is the one day a subtraction of years
 * written here would get wrong.
 */
const bornAged = (age: number) => latestBirthDateForAge(TODAY, age);

type Fixture = {
  code: string;
  firstName: string;
  lastName: string;
  barangayId: string;
  municipalityId: string;
  age: number;
  sex: "MALE" | "FEMALE";
  civilStatus:
    | "SINGLE"
    | "MARRIED"
    | "WIDOWED"
    | "SEPARATED"
    | "ANNULLED"
    | "DIVORCED";
  status?: "ACTIVE" | "ARCHIVED" | "MERGED";
  mergedIntoId?: string;
  deleted?: boolean;
};

async function writeResidents(fixtures: readonly Fixture[]): Promise<void> {
  await db.insert(residents).values(
    fixtures.map((fixture) => ({
      municipalityId: fixture.municipalityId,
      barangayId: fixture.barangayId,
      residentCode: fixture.code,
      firstName: fixture.firstName,
      lastName: fixture.lastName,
      middleName: null,
      dateOfBirth: bornAged(fixture.age),
      sex: fixture.sex,
      civilStatus: fixture.civilStatus,
      normalizedName: normalizeResidentName({
        firstName: fixture.firstName,
        middleName: null,
        lastName: fixture.lastName,
        suffix: null,
      }),
      normalizedPhone: null,
      status: fixture.status ?? ("ACTIVE" as const),
      mergedIntoId: fixture.mergedIntoId ?? null,
      deletedAt: fixture.deleted === true ? new Date() : null,
    })),
  );
}

async function residentIdWithCode(
  municipalityId: string,
  code: string,
): Promise<string> {
  const [row] = await db
    .select({ id: residents.id })
    .from(residents)
    .where(
      and(
        eq(residents.municipalityId, municipalityId),
        eq(residents.residentCode, code),
      ),
    );

  return row!.id;
}

async function barangayIdNamed(municipalityId: string, name: string): Promise<string> {
  const [row] = await db
    .select({ id: barangays.id })
    .from(barangays)
    .where(and(eq(barangays.municipalityId, municipalityId), eq(barangays.name, name)));

  return row!.id;
}

/**
 * The population these five reports are taken over.
 *
 * Built from ages rather than from dates, and deliberately placed on §40's
 * boundaries under the defaults `.env.test` declares (17 and 60):
 *
 * - **17 and 60** are the two boundary residents: the oldest minor and the
 *   youngest senior citizen. A report that classified with `<` where §40 says
 *   `<=` moves both.
 * - **18 and 59** are the two residents a *changed* threshold moves, and they
 *   are here so the threshold section has something to observe: raising
 *   `minorMaxAge` to 18 makes the first a minor, and lowering `seniorMinAge` to
 *   59 makes the second a senior citizen.
 * - **0** is a resident registered today, which is what an open-ended minor
 *   range has to include.
 *
 * San Isidro is given nobody and is the barangay that must still appear, at
 * zero, in both per-barangay reports. Bagong Silang is the seed's `INACTIVE`
 * unit and is given an adult, because §47 leaves a deactivated unit's residents
 * attributed to it. Barangay 1 holds an archived-and-soft-deleted row and a
 * merged one and Poblacion a still-`ACTIVE` soft-deleted row, so a report that
 * grew its own status test answers different numbers from §48's widgets.
 *
 * `DIVORCED` is deliberately held by nobody: it is the value the "a value in a
 * closed set that nobody holds appears at `0`" criterion is stated over.
 */
async function writePopulation(): Promise<void> {
  await writeResidents([
    { code: "RES-000001", firstName: "Ana", lastName: "Villanueva", barangayId: barangayOne, municipalityId: sanRoqueId, age: 5, sex: "FEMALE", civilStatus: "SINGLE" },
    { code: "RES-000002", firstName: "Ben", lastName: "Cruz", barangayId: barangayOne, municipalityId: sanRoqueId, age: 17, sex: "MALE", civilStatus: "SINGLE" },
    { code: "RES-000003", firstName: "Cita", lastName: "Reyes", barangayId: barangayOne, municipalityId: sanRoqueId, age: 18, sex: "FEMALE", civilStatus: "MARRIED" },
    { code: "RES-000004", firstName: "Dino", lastName: "Reyes", barangayId: barangayOne, municipalityId: sanRoqueId, age: 70, sex: "MALE", civilStatus: "WIDOWED" },
    { code: "RES-000005", firstName: "Elsa", lastName: "Alonzo", barangayId: poblacion, municipalityId: sanRoqueId, age: 0, sex: "MALE", civilStatus: "SINGLE" },
    { code: "RES-000006", firstName: "Fidel", lastName: "Mendoza", barangayId: poblacion, municipalityId: sanRoqueId, age: 59, sex: "FEMALE", civilStatus: "SEPARATED" },
    { code: "RES-000007", firstName: "Gina", lastName: "Bautista", barangayId: poblacion, municipalityId: sanRoqueId, age: 60, sex: "MALE", civilStatus: "MARRIED" },
    { code: "RES-000008", firstName: "Jun", lastName: "Delos Santos", barangayId: bagongSilang, municipalityId: sanRoqueId, age: 40, sex: "FEMALE", civilStatus: "ANNULLED" },
    // Out of circulation, and every one of them a minor or a senior citizen so
    // a report that counted them would be visibly wrong rather than lucky.
    { code: "RES-000009", firstName: "Hana", lastName: "Cruz", barangayId: barangayOne, municipalityId: sanRoqueId, age: 8, sex: "FEMALE", civilStatus: "SINGLE", status: "ARCHIVED", deleted: true },
    { code: "RES-000010", firstName: "Iris", lastName: "Santos", barangayId: poblacion, municipalityId: sanRoqueId, age: 80, sex: "FEMALE", civilStatus: "DIVORCED", deleted: true },
  ]);

  await writeResidents([
    {
      code: "RES-000011",
      firstName: "Karla",
      lastName: "Lim",
      barangayId: barangayOne,
      municipalityId: sanRoqueId,
      age: 9,
      sex: "FEMALE",
      civilStatus: "SINGLE",
      status: "MERGED",
      mergedIntoId: await residentIdWithCode(sanRoqueId, "RES-000001"),
    },
  ]);

  await writeResidents([
    { code: "RES-000001", firstName: "Lito", lastName: "Garcia", barangayId: exampleCityBarangay, municipalityId: exampleCityId, age: 25, sex: "MALE", civilStatus: "SINGLE" },
  ]);
}

/** San Roque's in-circulation population, under `.env.test`'s 17 and 60. */
const SAN_ROQUE = { MINOR: 3, ADULT: 3, SENIOR: 2 };
/** Barangay 1's own, which is what a barangay reader must see and no more. */
const BARANGAY_ONE = { MINOR: 2, ADULT: 1, SENIOR: 1 };
const SAN_ROQUE_BARANGAYS = DEMO_BARANGAY_COUNT;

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
      db.update(municipalities).set({ clerkOrgId }).where(eq(municipalities.id, id!)),
    ),
  );

  await db.delete(users);

  [barangayOne, poblacion, sanIsidro, bagongSilang, exampleCityBarangay] =
    await Promise.all([
      barangayIdNamed(sanRoqueId, "Barangay 1"),
      barangayIdNamed(sanRoqueId, "Poblacion"),
      barangayIdNamed(sanRoqueId, "San Isidro"),
      barangayIdNamed(sanRoqueId, "Bagong Silang"),
      barangayIdNamed(exampleCityId, "Barangay 1"),
    ]);

  /*
    `advanced_reports` is left **off** for every municipality here, and that is
    the suite's resting state rather than an omission: all five of #129's
    reports are core, so every claim below is made by a tenant the rollout has
    not reached. The one section that needs the capability switches it on
    itself.

    `dashboard` is on, because the comparisons in the first section read §48's
    own endpoints.
  */
  await Promise.all([
    capability(sanRoqueId, DASHBOARD_FLAG, true),
    capability(exampleCityId, DASHBOARD_FLAG, true),
  ]);
  featureFlagRowCache.clear();

  await writePopulation();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

describe("the three distributions read Phase 9's aggregates (§48, §49)", () => {
  it("answers §48's own age-group figures for a municipal reader", async () => {
    await asMunicipalEmployee();
    const report = await ageGroups();

    await asMunicipalEmployee();
    const widget = await counts(
      DASHBOARD_AGE_GROUPS.GET,
      "/api/dashboard/age-groups",
    );

    // Compared against the dashboard's answer rather than a number written
    // here, which would be a third opinion that could agree with neither. Both
    // are `countResidentsByAgeGroup`, so this fails the moment the report grows
    // its own reading of "which residents" or of "which ages".
    expect(report).toEqual(widget);
    expect(report).toEqual(SAN_ROQUE);
  });

  it("answers §49's own sex figures for a municipal reader", async () => {
    await asMunicipalEmployee();
    const report = await sexes();

    await asMunicipalEmployee();
    expect(report).toEqual(
      await counts(DASHBOARD_SEX.GET, "/api/dashboard/residents-by-sex"),
    );
    expect(report).toEqual({ MALE: 4, FEMALE: 4 });
  });

  it("answers §49's own civil-status figures for a municipal reader", async () => {
    await asMunicipalEmployee();
    const report = await civilStatuses();

    await asMunicipalEmployee();
    expect(report).toEqual(
      await counts(
        DASHBOARD_CIVIL_STATUS.GET,
        "/api/dashboard/residents-by-civil-status",
      ),
    );
  });

  it("answers the dashboard's figures for a barangay reader too", async () => {
    await asBarangayOneEmployee();
    const report = await ageGroups();

    await asBarangayOneEmployee();
    expect(report).toEqual(
      await counts(DASHBOARD_AGE_GROUPS.GET, "/api/dashboard/age-groups"),
    );
    expect(report).toEqual(BARANGAY_ONE);
  });

  it("excludes archived, merged and soft-deleted residents from every figure", async () => {
    await asMunicipalEmployee();
    const [byAge, bySex, byStatus] = [
      await ageGroups(),
      await (async () => {
        await asMunicipalEmployee();
        return sexes();
      })(),
      await (async () => {
        await asMunicipalEmployee();
        return civilStatuses();
      })(),
    ];

    // The out-of-circulation rows are a minor, a senior citizen and a
    // `DIVORCED` resident, so a report composing only the tenant predicate
    // would show each of them. It is the registry's own lifecycle predicate
    // that keeps them out, reached through the aggregate rather than restated.
    const IN_CIRCULATION = SAN_ROQUE.MINOR + SAN_ROQUE.ADULT + SAN_ROQUE.SENIOR;

    expect(Object.values(byAge).reduce((a, b) => a + b, 0)).toBe(IN_CIRCULATION);
    expect(Object.values(bySex).reduce((a, b) => a + b, 0)).toBe(IN_CIRCULATION);
    expect(Object.values(byStatus).reduce((a, b) => a + b, 0)).toBe(IN_CIRCULATION);
    expect(byStatus.DIVORCED).toBe(0);
  });
});

describe("a value nobody holds reads 0 rather than being absent (§39, §49)", () => {
  it("carries every one of §39's six civil statuses as a key", async () => {
    await asMunicipalEmployee();
    const report = await civilStatuses();

    expect(Object.keys(report).toSorted()).toEqual([...CIVIL_STATUSES].toSorted());
    // The one nobody in this register holds. *Nobody here is divorced* and
    // *nobody recorded it* are different facts, and only a key can tell them
    // apart.
    expect(report.DIVORCED).toBe(0);
  });

  it("carries both of §39's sexes as keys", async () => {
    await asMunicipalEmployee();

    expect(Object.keys(await sexes()).toSorted()).toEqual(
      [...RESIDENT_SEXES].toSorted(),
    );
  });

  it("carries all three of §40's groups as keys", async () => {
    await asMunicipalEmployee();

    expect(Object.keys(await ageGroups()).toSorted()).toEqual(
      [...AGE_GROUPS].toSorted(),
    );
  });

  it("answers every declared value at zero for a register that holds nobody", async () => {
    await db.delete(residents).where(eq(residents.municipalityId, sanRoqueId));

    await asMunicipalEmployee();
    expect(await ageGroups()).toEqual({ MINOR: 0, ADULT: 0, SENIOR: 0 });

    await asMunicipalEmployee();
    // Not `{}`, and not a 404: the report is the whole value set, and an empty
    // register is every instrument at zero rather than an absent report.
    expect(Object.keys(await civilStatuses())).toHaveLength(CIVIL_STATUSES.length);

    await asMunicipalEmployee();
    expect(Object.values(await sexes()).every((total) => total === 0)).toBe(true);
  });

  it("keeps the keys for a barangay reader whose barangay holds none of them", async () => {
    // Barangay 1 holds nobody `DIVORCED`, `SEPARATED` or `ANNULLED`. The record
    // is total under every scope, because the scope narrows which rows are
    // grouped and never which values are keys.
    await asBarangayOneEmployee();
    const report = await civilStatuses();

    expect(Object.keys(report)).toHaveLength(CIVIL_STATUSES.length);
    expect(report.DIVORCED).toBe(0);
    expect(report.SEPARATED).toBe(0);
  });
});

describe("minors and senior citizens by barangay (§40, §53)", () => {
  it("renders one entry per barangay in scope, including those at zero", async () => {
    await asMunicipalEmployee();
    const byBarangay = new Map((await minors()).map((row) => [row.barangayId, row.total]));

    expect(byBarangay.size).toBe(SAN_ROQUE_BARANGAYS);
    expect(byBarangay.get(barangayOne)).toBe(2);
    expect(byBarangay.get(poblacion)).toBe(1);
    // The row a `GROUP BY residents.barangay_id` drops, and the one programme
    // planning is looking for: a unit that has registered nobody at all.
    expect(byBarangay.get(sanIsidro)).toBe(0);
    // And a unit that has residents but no minors — zero for a second reason,
    // and it must be a row too. §47 leaves a deactivated unit's residents
    // attributed to it, so Bagong Silang is here at all.
    expect(byBarangay.get(bagongSilang)).toBe(0);
  });

  it("renders one entry per barangay for the senior citizens too", async () => {
    await asMunicipalEmployee();
    const byBarangay = new Map(
      (await seniors()).map((row) => [row.barangayId, row.total]),
    );

    expect(byBarangay.size).toBe(SAN_ROQUE_BARANGAYS);
    expect(byBarangay.get(barangayOne)).toBe(1);
    expect(byBarangay.get(poblacion)).toBe(1);
    expect(byBarangay.get(sanIsidro)).toBe(0);
    expect(byBarangay.get(bagongSilang)).toBe(0);
  });

  it("names every barangay, so an entry can be read without a second query", async () => {
    await asMunicipalEmployee();

    for (const row of await minors()) {
      expect(row.name, row.barangayId).toBeTypeOf("string");
      expect(row.name, row.barangayId).not.toBe("");
    }
  });

  it("excludes archived, merged and soft-deleted residents", async () => {
    // Barangay 1's archived-and-soft-deleted row and its merged one are both
    // minors, and Poblacion's soft-deleted `ACTIVE` row is a senior citizen. A
    // report composing only the tenant predicate would answer 4 and 2.
    await asMunicipalEmployee();
    expect((await minors()).find((row) => row.barangayId === barangayOne)?.total).toBe(2);

    await asMunicipalEmployee();
    expect((await seniors()).find((row) => row.barangayId === poblacion)?.total).toBe(1);
  });
});

describe("the per-barangay figures sum to the age-group figure (§40)", () => {
  /**
   * The test that catches a second classification basis.
   *
   * Both readings compose `birthDateRangeForAgeGroup` against the request's one
   * basis, over `residentsInCirculation` under `actorScoped` — so the sum is a
   * construction rather than a coincidence. A report that resolved its own
   * thresholds, or its own calendar day, would agree with this on most days and
   * disagree the moment the two reads straddled midnight or a threshold moved.
   */
  const sum = (rows: readonly Entry[]) =>
    rows.reduce((running, row) => running + row.total, 0);

  it("sums the minors to the age-group report's MINOR for a municipal reader", async () => {
    await asMunicipalEmployee();
    const rows = await minors();

    await asMunicipalEmployee();
    expect(sum(rows)).toBe((await ageGroups()).MINOR);
  });

  it("sums the senior citizens to the age-group report's SENIOR", async () => {
    await asMunicipalEmployee();
    const rows = await seniors();

    await asMunicipalEmployee();
    expect(sum(rows)).toBe((await ageGroups()).SENIOR);
  });

  it("sums to the same figures under a barangay reader's narrower scope", async () => {
    await asBarangayOneEmployee();
    const rows = await minors();

    await asBarangayOneEmployee();
    const groups = await ageGroups();

    expect(rows).toHaveLength(1);
    expect(sum(rows)).toBe(groups.MINOR);
    expect(groups.MINOR).toBe(BARANGAY_ONE.MINOR);
  });

  it("sums the three age groups to §48's own total for the same scope", async () => {
    await asMunicipalEmployee();
    const groups = await ageGroups();

    await asMunicipalEmployee();
    const bySex = await sexes();

    // The three groups and the two sexes are two partitions of one row set, so
    // they sum to the same number — which is the strongest statement available
    // that nothing was double-counted or dropped by the crossing.
    expect(Object.values(groups).reduce((a, b) => a + b, 0)).toBe(
      Object.values(bySex).reduce((a, b) => a + b, 0),
    );
  });
});

describe("the age groups are the municipality's thresholds (§40, #76)", () => {
  it("moves every report together when the municipality raises the minor age", async () => {
    // The fixture holds a resident aged exactly 18, who is an adult under
    // `.env.test`'s default of 17.
    await asMunicipalEmployee();
    expect((await ageGroups()).MINOR).toBe(SAN_ROQUE.MINOR);

    await threshold(sanRoqueId, MINOR_MAX_AGE_SETTING, 18);

    await asMunicipalEmployee();
    const groups = await ageGroups();

    await asMunicipalEmployee();
    const rows = await minors();

    // Both reports move, and they move by the same resident: the distribution
    // gains one minor and Barangay 1's entry gains one. A per-barangay report
    // that had resolved its own thresholds would still answer 2 here.
    expect(groups.MINOR).toBe(SAN_ROQUE.MINOR + 1);
    expect(groups.ADULT).toBe(SAN_ROQUE.ADULT - 1);
    expect(rows.find((row) => row.barangayId === barangayOne)?.total).toBe(3);
    expect(rows.reduce((running, row) => running + row.total, 0)).toBe(groups.MINOR);
  });

  it("moves every report together when the municipality lowers the senior age", async () => {
    // The fixture holds a resident aged exactly 59, in Poblacion.
    await threshold(sanRoqueId, SENIOR_MIN_AGE_SETTING, 59);

    await asMunicipalEmployee();
    const groups = await ageGroups();

    await asMunicipalEmployee();
    const rows = await seniors();

    expect(groups.SENIOR).toBe(SAN_ROQUE.SENIOR + 1);
    expect(rows.find((row) => row.barangayId === poblacion)?.total).toBe(2);
    expect(rows.reduce((running, row) => running + row.total, 0)).toBe(groups.SENIOR);
  });

  it("leaves the other municipality's reports where they were", async () => {
    // §40's thresholds are per municipality (ADR-0020), and the row above is
    // scoped to San Roque. Example City's adult stays an adult.
    await threshold(sanRoqueId, MINOR_MAX_AGE_SETTING, 30);

    await asExampleCityEmployee();
    const groups = await ageGroups();

    expect(groups).toEqual({ MINOR: 0, ADULT: 1, SENIOR: 0 });
  });

  it("counts a resident on the boundary in exactly one group, in every report", async () => {
    // The oldest minor is 17 and the youngest senior citizen is 60 under the
    // defaults, and both are in the fixture. §40's rule is `<=` and `>=`, so a
    // report that used `<` or `>` would move both — and the sums would still
    // add up, which is why this is stated over the boundary residents rather
    // than over the totals alone.
    await asMunicipalEmployee();
    const groups = await ageGroups();

    expect(groups.MINOR).toBe(SAN_ROQUE.MINOR);
    expect(groups.SENIOR).toBe(SAN_ROQUE.SENIOR);
    expect(groups.MINOR + groups.ADULT + groups.SENIOR).toBe(8);

    // Barangay 1 holds the 17-year-old and Poblacion the 60-year-old, so the
    // crossing has to place them in the same group as the distribution did.
    await asMunicipalEmployee();
    expect((await minors()).find((row) => row.barangayId === barangayOne)?.total).toBe(2);

    await asMunicipalEmployee();
    expect((await seniors()).find((row) => row.barangayId === poblacion)?.total).toBe(1);
  });

  it("counts a resident registered today as a minor, at both ends of the crossing", async () => {
    // The minor range is open at the recent end, and Poblacion's newborn is
    // where that is observed. A range written by hand as "between two dates"
    // would lose them.
    await asMunicipalEmployee();
    expect((await minors()).find((row) => row.barangayId === poblacion)?.total).toBe(1);
  });
});

describe("a barangay user's reports are their own barangay's (§22.1, §61, §80)", () => {
  it("covers one barangay, whatever the query string says", async () => {
    await asBarangayOneEmployee();
    let rows = await minors();

    expect(rows).toHaveLength(1);
    expect(rows[0]!.barangayId).toBe(barangayOne);
    expect(rows[0]!.total).toBe(BARANGAY_ONE.MINOR);

    // The query contract names no barangay and no municipality, and zod strips
    // what it does not name — so none of these has anywhere to land. The
    // aggregate takes no such parameter either.
    await asBarangayOneEmployee();
    rows = await minors(`?barangayId=${poblacion}`);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.barangayId).toBe(barangayOne);

    await asBarangayOneEmployee();
    rows = await minors(`?municipalityId=${exampleCityId}&scope=MUNICIPALITY`);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.barangayId).toBe(barangayOne);
  });

  it("covers one barangay when the proxy's own headers are spoofed", async () => {
    // The headers the middleware sets for itself, sent by the caller instead
    // (§80). `trustedRequestHeaders` deletes inbound copies.
    await asBarangayOneEmployee(READER_GRANTS, {
      "x-mics-municipality-id": exampleCityId,
      "x-mics-barangay-id": poblacion,
    });

    const rows = await seniors(`?barangayId=${poblacion}&municipalityId=${exampleCityId}`);

    expect(rows).toHaveLength(1);
    expect(rows[0]!.barangayId).toBe(barangayOne);
    expect(rows[0]!.total).toBe(BARANGAY_ONE.SENIOR);
  });

  it("narrows the distributions to their barangay too, however asked", async () => {
    await asBarangayOneEmployee(READER_GRANTS, {
      "x-mics-barangay-id": poblacion,
    });
    const report = await counts(
      AGE_GROUP_REPORT.GET,
      "/api/reports/residents-by-age-group",
      `?barangayId=${poblacion}`,
    );

    // Barangay 1's figures and not Poblacion's, and not the municipality's.
    expect(report).toEqual(BARANGAY_ONE);
  });

  it.each(REPORTS)(
    "refuses $key for a reader whose role reaches no rows (CODING_STANDARDS 1.4)",
    async ({ path, handler }) => {
      // A barangay role with no barangay assigned yet (§56.1) has an absent
      // scope. Absent denies — it must not silently report on the whole
      // municipality.
      await signIn({
        host: SAN_ROQUE_HOST,
        organizationId: SAN_ROQUE_ORG,
        clerkUserId: "user_2unscoped",
        barangayId: null,
      });

      expect((await call(handler, path)).status).toBe(403);
    },
  );
});

describe("another municipality's reports are unreachable (§15, §20.1)", () => {
  it("reports on the hostname's tenant and never on the other", async () => {
    await asMunicipalEmployee();
    const sanRoque = await minors();

    await asExampleCityEmployee();
    const exampleCity = await minors();

    // Both tenants carry the same four barangay names, which is the seed's
    // whole point (§60), so the ids are what distinguishes the answers.
    const sanRoqueIds = new Set(sanRoque.map((row) => row.barangayId));

    expect(exampleCity.every((row) => !sanRoqueIds.has(row.barangayId))).toBe(true);
    // Example City's only resident is an adult, so it has no minors at all —
    // and every one of its barangays is still an entry, at zero.
    expect(exampleCity.reduce((running, row) => running + row.total, 0)).toBe(0);
    expect(exampleCity.length).toBeGreaterThan(0);
  });

  it.each(REPORTS)(
    "refuses $key to a member of another municipality on this hostname",
    async ({ path, handler }) => {
      await signIn({
        host: SAN_ROQUE_HOST,
        organizationId: EXAMPLE_CITY_ORG,
        clerkUserId: "user_2crosstenant",
        role: MUNICIPAL_EMPLOYEE,
      });

      const response = await call(handler, path);
      const body = (await response.json()) as Body;

      expect(response.status).toBe(404);
      expect(body.error?.code).toBe("NOT_FOUND");
    },
  );
});

describe("the parameters travel in the address (§50.1, CODING_STANDARDS 6.5)", () => {
  it("orders the per-barangay reports by the figure, largest first, by default", async () => {
    await asMunicipalEmployee();
    const totals = (await minors()).map((row) => row.total);

    expect(totals).toEqual([...totals].sort((a, b) => b - a));
  });

  it("orders by name when the address says so", async () => {
    await asMunicipalEmployee();
    const names = (await seniors("?sort=name&direction=asc")).map((row) => row.name);

    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
  });

  it("orders by the smallest figure first when the address says so", async () => {
    await asMunicipalEmployee();
    const totals = (await minors("?sort=total&direction=asc")).map((row) => row.total);

    expect(totals).toEqual([...totals].sort((a, b) => a - b));
    // The barangay with no minors leads, which is what a programme planner
    // sorting this way is looking for.
    expect(totals[0]).toBe(0);
  });

  it("renders the same report on a reload of the same address", async () => {
    const address = "?sort=name&direction=desc";

    await asMunicipalEmployee();
    const first = await minors(address);

    await asMunicipalEmployee();
    const second = await minors(address);

    // A shared link and a reload are the same request, and the answer is a
    // function of the address alone. The order underneath is total, so this
    // also fails if two barangays the sort cannot separate can swap — which
    // three barangays at zero make a real possibility here.
    expect(second).toEqual(first);
  });

  it("answers the ordinary report for a hand-edited parameter", async () => {
    await asMunicipalEmployee();
    const ordinary = await minors();

    await asMunicipalEmployee();
    // Not a 422: the parse is total, so a stale or mangled link yields the
    // report rather than an error (CODING_STANDARDS 2.1).
    expect(await minors("?sort=sideways&direction=widdershins")).toEqual(ordinary);
  });

  it("leaves a distribution's figures untouched by an ordering", async () => {
    await asMunicipalEmployee();
    const plain = await ageGroups();

    await asMunicipalEmployee();
    // The three distributions answer a record and not a list, so the address's
    // ordering is the *page's* business and takes no part in the payload. What
    // must not happen is the record being reshaped into something ordered.
    expect(
      await counts(
        AGE_GROUP_REPORT.GET,
        "/api/reports/residents-by-age-group",
        "?sort=name&direction=asc",
      ),
    ).toEqual(plain);
  });
});

describe("an empty report is not a failure (§53, §85)", () => {
  it("answers 200 with no entries when the scope holds no barangays", async () => {
    // Every barangay the reader can reach is in the per-barangay reports, so
    // an empty answer means there are none — which for a municipal reader is a
    // roster that has not been set up. Residents are removed first because
    // `barangays` is their parent.
    await db.delete(residents).where(eq(residents.municipalityId, sanRoqueId));
    await db.delete(barangays).where(eq(barangays.municipalityId, sanRoqueId));

    await asMunicipalEmployee();
    const response = await call(MINORS_REPORT.GET, "/api/reports/minors-by-barangay");
    const body = (await response.json()) as Body;

    // A 200 carrying an empty array, never a 404 and never an error object:
    // that is what makes "no rows matched" a statement the page can render
    // rather than a failure it has to guess at.
    expect(response.status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.data!.entries).toEqual([]);
  });

  it("answers 200 with every key at zero when the register holds nobody", async () => {
    await db.delete(residents).where(eq(residents.municipalityId, sanRoqueId));

    await asMunicipalEmployee();
    const response = await call(SEX_REPORT.GET, "/api/reports/residents-by-sex");
    const body = (await response.json()) as Body;

    // A distribution's empty answer is not an empty payload: the value set is
    // the report, so "nobody" is every key at zero and the page says so.
    expect(response.status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.data!.counts).toEqual({ MALE: 0, FEMALE: 0 });
  });
});

describe("all five are core, as #127 classified them (§33)", () => {
  it.each(REPORTS)(
    "answers $key with advanced_reports off, for a municipal reader",
    async ({ path, handler }) => {
      // The flag is off for every municipality in this suite, and the reports
      // answer anyway: a capability gates reporting *depth*, and a restatement
      // of a figure §48 already shows is not depth.
      await asMunicipalEmployee();
      expect((await call(handler, path)).status).toBe(200);
    },
  );

  it.each(REPORTS)(
    "answers $key with advanced_reports explicitly off, for a barangay reader",
    async ({ path, handler }) => {
      // The flag is written **off** rather than left unset, which is the
      // distinction #129 asked for: an override row saying `false` is what a
      // municipality the rollout has deliberately not reached looks like, and
      // a gate that read "no row" as "allowed" would pass a test that merely
      // omitted the write.
      await capability(sanRoqueId, ADVANCED_REPORTS_FLAG, false);

      await asBarangayOneEmployee();
      expect((await call(handler, path)).status).toBe(200);
    },
  );

  it.each(REPORTS)("leaves $key unchanged when the capability is on", async ({
    path,
    handler,
    shape,
  }) => {
    await capability(sanRoqueId, ADVANCED_REPORTS_FLAG, false);
    await asMunicipalEmployee();
    const off = (await read(handler, path)).data![shape];

    await capability(sanRoqueId, ADVANCED_REPORTS_FLAG, true);
    await asMunicipalEmployee();

    // The flag adds reports; it does not change one. A core report that
    // answered differently with the capability on would mean the tier was
    // being read somewhere it should not be.
    expect((await read(handler, path)).data![shape]).toEqual(off);
  });

  it.each(REPORTS)(
    "refuses $key to a reader without org:report:read, with the capability on",
    async ({ path, handler }) => {
      await capability(sanRoqueId, ADVANCED_REPORTS_FLAG, true);

      // The actor holds the registry's own read grant — just not the one §53's
      // reports are behind. `FORBIDDEN` and not a 404: they are a member of
      // this municipality and already know it exists. This is what proves the
      // flag granted nothing (CODING_STANDARDS 1.5).
      await asMunicipalEmployee([RESIDENT_READ]);
      expect((await call(handler, path)).status).toBe(403);
    },
  );

  it.each(REPORTS)(
    "denies $key identically whether the capability is on or off",
    async ({ path, handler }) => {
      await capability(sanRoqueId, ADVANCED_REPORTS_FLAG, true);
      await asMunicipalEmployee([RESIDENT_READ]);
      const whileOn = await call(handler, path);

      await capability(sanRoqueId, ADVANCED_REPORTS_FLAG, false);
      await asMunicipalEmployee([RESIDENT_READ]);
      const whileOff = await call(handler, path);

      // What an actor without the permission is told must not depend on the
      // rollout: otherwise the refusal is a probe for which municipalities have
      // the capability.
      expect(whileOn.status).toBe(whileOff.status);
      expect(((await whileOn.json()) as Body).error?.code).toBe(
        ((await whileOff.json()) as Body).error?.code,
      );
    },
  );
});
