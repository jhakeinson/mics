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
import type { AgeGroup } from "@/modules/residents/classification";
import type { FeatureFlagKey } from "@/lib/feature-flags/registry";

/**
 * Ticket #117 end to end (PRD §21.3, §22.1, §33, §40, §47, §48, §52, §61, §62):
 * §48's age-group figures, through the real route handler over real rows.
 *
 * It runs against the local Postgres, so the thresholds are resolved through
 * §29's inheritance the way production resolves them, the buckets are compiled
 * into SQL by the real aggregate, and the comparisons are the ones PostgreSQL
 * actually makes. Clerk is the one thing faked, at the SDK boundary (§16.1),
 * in the shape `tests/integration/dashboard-metrics.test.ts` uses.
 *
 * Five claims, and each is one of the ticket's acceptance criteria stated where
 * only a database can settle it:
 *
 * 1. **The three figures sum to the total.** `date_of_birth` is not nullable
 *    and the three ranges partition the calendar, so the sum is the
 *    total-residents figure exactly — a discrepancy is a bug rather than a
 *    residual group. Asserted against `/api/dashboard/total-residents` and
 *    against §50's own total, rather than against a number written here.
 * 2. **A resident on a boundary age falls in the group their own record says
 *    they are in.** The population is seeded *at* both boundaries and on either
 *    side of them, at both ends of each one-year band — the resident whose
 *    birthday is today and the one whose birthday is tomorrow. The expectation
 *    is not a number in this file: it is §50's per-row classification, which is
 *    `ageOn` and `classifyAge` applied to each row. So the range arithmetic and
 *    the per-row arithmetic are checked against each other, which is the whole
 *    point of the figures being ranges of the *same* function (ADR-0020).
 * 3. **Each figure is the total of the list it links to.** Read through §52's
 *    own `ageGroup` filter, for the same caller — the criterion stated as the
 *    equation it is.
 * 4. **The thresholds are the municipality's, and changing one changes the
 *    figures on the next read.** Two tenants, the same date of birth, two
 *    different groups; and a threshold written between two reads moves the
 *    residents it now covers.
 * 5. **The figures are computed under the caller's scope**, like every other
 *    aggregate on §48 — and the endpoint is behind the same gate and the same
 *    permission as the total, which grants nothing.
 *
 * What is deliberately *not* here is a cache-freshness test: every cached read
 * carries the tenant-wide tag, so "write, read, see the new value" would pass
 * whether or not the write named the `dashboard` section. The section the
 * widget names is asserted in `tests/unit/dashboard-age-groups-widget.test.tsx`.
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
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { trustedRequestHeaders } = await import("@/proxy");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { featureFlagRowCache } = await import("@/modules/feature-flags/source");
const { DASHBOARD_FLAG } = await import("@/modules/dashboard");
const { RESIDENT_REGISTRY_FLAG } = await import("@/modules/residents");
const { MINOR_MAX_AGE_SETTING, SENIOR_MIN_AGE_SETTING } = await import(
  "@/modules/residents/thresholds"
);
const { AGE_GROUPS, earliestBirthDateForAge, latestBirthDateForAge } = await import(
  "@/modules/residents/classification"
);
const { residentCalendarToday } = await import("@/modules/residents/calendar");
const { normalizeResidentName } = await import("@/modules/residents/normalization");
const { GET: AGE_GROUP_FIGURES } = await import("@/app/api/dashboard/age-groups/route");
const { GET: TOTAL_RESIDENTS } = await import(
  "@/app/api/dashboard/total-residents/route"
);
const { GET: LIST_RESIDENTS } = await import("@/app/api/residents/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "b41d7a0e-5c88-4f21-9b3e-2d7c4a1e6f09";

const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";

const BARANGAY_EMPLOYEE = "org:barangay_employee";
const MUNICIPAL_EMPLOYEE = "org:municipal_employee";

const REPORT_READ = "org:report:read";
const RESIDENT_READ = "org:resident:read";

/** Both halves of what this suite reads: §48's figures and §50's list. */
const READER_GRANTS = [REPORT_READ, RESIDENT_READ];

/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT = "test";

const PATH = "/api/dashboard/age-groups";

/**
 * §40's thresholds, written per municipality so neither tenant is reading a
 * platform default — and written *differently*, because "the municipality's
 * own thresholds" is only observable when the two disagree.
 */
const SAN_ROQUE_MINOR_MAX = 17;
const SAN_ROQUE_SENIOR_MIN = 60;
const EXAMPLE_CITY_MINOR_MAX = 21;
const EXAMPLE_CITY_SENIOR_MIN = 70;

let sanRoqueId = "";
let exampleCityId = "";
let barangayOne = "";
let poblacion = "";
let exampleCityBarangay = "";

type ErrorBody = {
  error?: { code: string; message: string; correlationId: string };
};

type FiguresBody = ErrorBody & { data?: { counts: Record<AgeGroup, number> } };

type CountBody = ErrorBody & { data?: { total: number } };

type ListBody = ErrorBody & {
  data?: {
    total: number;
    residents: {
      residentCode: string;
      classification: { age: number; ageGroup: AgeGroup };
    }[];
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
        "x-forwarded-for": "203.0.113.11",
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
}): Promise<void> {
  const clerkUserId = options.clerkUserId ?? "user_2clerk";

  beginRequest(options.host, PATH);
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
const asBarangayOneEmployee = (permissions: string[] = READER_GRANTS) =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2barangay_one",
    barangayId: barangayOne,
    permissions,
  });

/** Municipality-wide scope: reads every barangay of San Roque. */
const asMunicipalEmployee = (permissions: string[] = READER_GRANTS) =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2municipal",
    role: MUNICIPAL_EMPLOYEE,
    permissions,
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

/** §48's age-group figures, as a caller receives them. */
const readFigures = async () => AGE_GROUP_FIGURES(new Request(await urlFor(PATH)));

async function figures(): Promise<Record<AgeGroup, number>> {
  const response = await readFigures();
  const body = (await response.json()) as FiguresBody;

  expect(response.status, JSON.stringify(body.error)).toBe(200);

  return body.data!.counts;
}

/** §48's total-residents figure — the number the three must add up to. */
async function totalFigure(): Promise<number> {
  const response = await TOTAL_RESIDENTS(
    new Request(await urlFor("/api/dashboard/total-residents")),
  );
  const body = (await response.json()) as CountBody;

  expect(response.status, JSON.stringify(body.error)).toBe(200);

  return body.data!.total;
}

/**
 * §50's list for the same caller, optionally through §52's `ageGroup` filter.
 *
 * The window is opened wide enough to hold the whole seeded population,
 * because the per-row classifications are what the figures are checked
 * against: a page of them would check a page of the claim.
 */
async function list(
  ageGroup?: AgeGroup,
): Promise<NonNullable<ListBody["data"]>> {
  const filter = ageGroup === undefined ? "" : `?ageGroup=${ageGroup}`;
  const search = `${filter}${filter === "" ? "?" : "&"}limit=100`;
  const response = await LIST_RESIDENTS(new Request(await urlFor("/api/residents", search)));
  const body = (await response.json()) as ListBody;

  expect(response.status, JSON.stringify(body.error)).toBe(200);

  return body.data!;
}

/** The groups §50 puts this caller's residents in, one row at a time (§40). */
async function classifiedRowByRow(): Promise<Record<AgeGroup, number>> {
  const tally: Record<AgeGroup, number> = { MINOR: 0, ADULT: 0, SENIOR: 0 };

  for (const item of (await list()).residents) {
    tally[item.classification.ageGroup] += 1;
  }

  return tally;
}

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

/** §40's threshold for one municipality, written where §29 resolves it from. */
function setThreshold(municipalityId: string, key: string, value: number) {
  return db
    .insert(systemSettings)
    .values({ municipalityId, key, value })
    .onConflictDoUpdate({
      target: [systemSettings.municipalityId, systemSettings.key],
      set: { value },
    });
}

const TODAY = residentCalendarToday();

/**
 * The two dates of birth at the ends of one age's band: the resident whose
 * birthday is *today* and the one whose birthday is *tomorrow*, both of whom
 * are exactly `age` today (§40).
 *
 * Taken from the registry's own range helpers, which is not circular: the
 * assertions below read each resident's age back off §50's per-row
 * classification, which derives it through `ageOn` instead. A helper that was a
 * day out would produce a row whose reported age is not the age this file asked
 * for, and every claim made about that resident would fail.
 */
function bandEdges(age: number): readonly [string, string] {
  return [latestBirthDateForAge(TODAY, age), earliestBirthDateForAge(TODAY, age)];
}

/** Nineteen today: an adult in San Roque, a minor in Example City. */
const DISPUTED_AGE = 19;
const DISPUTED_BIRTH_DATE = latestBirthDateForAge(TODAY, DISPUTED_AGE);

type Fixture = {
  code: string;
  firstName: string;
  lastName: string;
  dateOfBirth: string;
  barangayId: string;
  municipalityId: string;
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
      dateOfBirth: fixture.dateOfBirth,
      sex: "FEMALE" as const,
      civilStatus: "SINGLE" as const,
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
 * The ages San Roque's population is seeded at: both of §40's boundaries and
 * the year on either side of each.
 *
 * With `minorMaxAge` 17 and `seniorMinAge` 60 that is 16 and 17 (minors), 18
 * and 59 (adults), 60 and 61 (senior citizens) — so an off-by-one in either
 * direction at either boundary moves at least one resident between two figures
 * and fails the row-by-row comparison below.
 */
const BOUNDARY_AGES = [
  SAN_ROQUE_MINOR_MAX - 1,
  SAN_ROQUE_MINOR_MAX,
  SAN_ROQUE_MINOR_MAX + 1,
  SAN_ROQUE_SENIOR_MIN - 1,
  SAN_ROQUE_SENIOR_MIN,
  SAN_ROQUE_SENIOR_MIN + 1,
] as const;

/**
 * The population the figures are taken over.
 *
 * Each boundary age contributes two residents — the one whose birthday is today
 * and the one whose birthday is tomorrow — split across two barangays, so a
 * barangay reader's figures are a different set of numbers from the
 * municipality's and "the right counts for the wrong scope" fails rather than
 * passing by coincidence.
 *
 * Three rows are out of circulation, one in each group, so a figure that forgot
 * §47's archive or §44's merge would be visibly larger than the list's total for
 * that group.
 */
async function writePopulation(): Promise<void> {
  let code = 0;
  const next = () => `RES-${String(++code).padStart(6, "0")}`;

  const boundary = BOUNDARY_AGES.flatMap((age, index) => {
    const [birthdayToday, birthdayTomorrow] = bandEdges(age);

    return [
      {
        code: next(),
        firstName: `Today${index}`,
        lastName: "Boundary",
        dateOfBirth: birthdayToday,
        barangayId: barangayOne,
        municipalityId: sanRoqueId,
      },
      {
        code: next(),
        firstName: `Tomorrow${index}`,
        lastName: "Boundary",
        dateOfBirth: birthdayTomorrow,
        barangayId: poblacion,
        municipalityId: sanRoqueId,
      },
    ];
  });

  await writeResidents([
    ...boundary,
    // Two more in Barangay 1 and one in Poblacion, so no two scopes hold the
    // same three numbers.
    {
      code: next(),
      firstName: "Newborn",
      lastName: "Santos",
      dateOfBirth: TODAY,
      barangayId: barangayOne,
      municipalityId: sanRoqueId,
    },
    {
      code: next(),
      firstName: "Lola",
      lastName: "Ramos",
      dateOfBirth: bandEdges(90)[0],
      barangayId: barangayOne,
      municipalityId: sanRoqueId,
    },
    {
      code: next(),
      firstName: "Tito",
      lastName: "Ramos",
      dateOfBirth: bandEdges(30)[0],
      barangayId: poblacion,
      municipalityId: sanRoqueId,
    },
    // The disputed date of birth, in San Roque as well as in Example City, so
    // the two municipalities' readings of one date can be compared.
    {
      code: next(),
      firstName: "Iris",
      lastName: "Disputed",
      dateOfBirth: DISPUTED_BIRTH_DATE,
      barangayId: poblacion,
      municipalityId: sanRoqueId,
    },
    // §47's archived record, which *is* the soft-deleted one — a senior citizen.
    {
      code: "RES-000100",
      firstName: "Fidel",
      lastName: "Mendoza",
      dateOfBirth: bandEdges(SAN_ROQUE_SENIOR_MIN)[0],
      barangayId: barangayOne,
      municipalityId: sanRoqueId,
      status: "ARCHIVED",
      deleted: true,
    },
    // A soft-deleted row that is still `ACTIVE` — an adult.
    {
      code: "RES-000101",
      firstName: "Gina",
      lastName: "Bautista",
      dateOfBirth: bandEdges(SAN_ROQUE_MINOR_MAX + 1)[0],
      barangayId: poblacion,
      municipalityId: sanRoqueId,
      deleted: true,
    },
  ]);

  // §44's merged record — a minor, pointing at the survivor that absorbed it.
  await writeResidents([
    {
      code: "RES-000102",
      firstName: "Hana",
      lastName: "Cruz",
      dateOfBirth: bandEdges(SAN_ROQUE_MINOR_MAX)[0],
      barangayId: barangayOne,
      municipalityId: sanRoqueId,
      status: "MERGED",
      mergedIntoId: await residentIdWithCode(sanRoqueId, "RES-000001"),
    },
  ]);

  /*
    Example City: one resident of an age the two municipalities disagree about.
    Nineteen is an adult under San Roque's thresholds and a minor under Example
    City's, which is what makes "against the thresholds *that* municipality
    configured" observable rather than asserted.
  */
  await writeResidents([
    {
      code: "RES-000001",
      firstName: "Iris",
      lastName: "Santos",
      dateOfBirth: DISPUTED_BIRTH_DATE,
      barangayId: exampleCityBarangay,
      municipalityId: exampleCityId,
    },
  ]);
}


beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);

  // The disputed age has to actually be disputed, or the claim it carries is
  // vacuous.
  expect(DISPUTED_AGE).toBeGreaterThan(SAN_ROQUE_MINOR_MAX);
  expect(DISPUTED_AGE).toBeLessThanOrEqual(EXAMPLE_CITY_MINOR_MAX);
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

  await Promise.all(
    [
      [sanRoqueId, SAN_ROQUE_ORG],
      [exampleCityId, EXAMPLE_CITY_ORG],
    ].map(([id, clerkOrgId]) =>
      db.update(municipalities).set({ clerkOrgId }).where(eq(municipalities.id, id!)),
    ),
  );

  await db.delete(users);

  [barangayOne, poblacion, exampleCityBarangay] = await Promise.all([
    barangayIdNamed(sanRoqueId, "Barangay 1"),
    barangayIdNamed(sanRoqueId, "Poblacion"),
    barangayIdNamed(exampleCityId, "Barangay 1"),
  ]);

  await Promise.all([
    capability(sanRoqueId, DASHBOARD_FLAG, true),
    capability(exampleCityId, DASHBOARD_FLAG, true),
    capability(sanRoqueId, RESIDENT_REGISTRY_FLAG, true),
    capability(exampleCityId, RESIDENT_REGISTRY_FLAG, true),
    // §40's thresholds, written per tenant so neither reads a platform default.
    setThreshold(sanRoqueId, MINOR_MAX_AGE_SETTING, SAN_ROQUE_MINOR_MAX),
    setThreshold(sanRoqueId, SENIOR_MIN_AGE_SETTING, SAN_ROQUE_SENIOR_MIN),
    setThreshold(exampleCityId, MINOR_MAX_AGE_SETTING, EXAMPLE_CITY_MINOR_MAX),
    setThreshold(exampleCityId, SENIOR_MIN_AGE_SETTING, EXAMPLE_CITY_SENIOR_MIN),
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

describe("the three figures sum to the total (§48)", () => {
  it("adds up to the total-residents figure for a municipality-wide reader", async () => {
    await asMunicipalEmployee();

    const counts = await figures();
    const sum = AGE_GROUPS.reduce((running, group) => running + counts[group], 0);

    // `date_of_birth` is not nullable and the three ranges partition the
    // calendar, so this is an equation rather than an approximation: a residual
    // group would be a bug.
    expect(sum).toBe(await totalFigure());
    expect(sum).toBe((await list()).total);
  });

  it("adds up to the barangay reader's own total", async () => {
    await asBarangayOneEmployee();

    const counts = await figures();

    expect(AGE_GROUPS.reduce((running, group) => running + counts[group], 0)).toBe(
      await totalFigure(),
    );
  });

  it("counts nobody who is out of circulation (§44, §47)", async () => {
    await asMunicipalEmployee();

    // Three of the seeded rows are archived, merged or soft-deleted — one in
    // each group. They are in the table and in none of the figures, which is
    // what composing `residentsInCirculation()` rather than a second copy of
    // the exclusion buys.
    const [{ rows }] = await db
      .select({ rows: sql<number>`count(*)`.mapWith(Number) })
      .from(residents)
      .where(eq(residents.municipalityId, sanRoqueId));
    const counts = await figures();

    expect(rows).toBe(
      AGE_GROUPS.reduce((running, group) => running + counts[group], 0) + 3,
    );
  });
});

describe("a resident on a boundary age is counted where their record says (§40)", () => {
  it("agrees with §50's own per-row classification, resident for resident", async () => {
    await asMunicipalEmployee();

    /*
      The heart of the ticket. The left side is one SQL statement over three
      date-of-birth ranges; the right side is `ageOn` and `classifyAge` applied
      to each row by §50's payload. They are two readings of §40 — the range and
      the per-row derivation — and the population is seeded *at* both boundaries
      and at both ends of each one-year band, so a day's drift in either
      direction moves a resident between two figures.
    */
    expect(await figures()).toEqual(await classifiedRowByRow());
  });

  it("puts a resident of exactly minorMaxAge among the minors, and one a year older among the adults", async () => {
    await asMunicipalEmployee();

    const byAge = new Map(
      (await list()).residents.map((item) => [
        item.classification.age,
        item.classification.ageGroup,
      ]),
    );

    // The boundary read off the rows themselves, so this says what the
    // municipality's thresholds put each age in rather than restating them.
    expect(byAge.get(SAN_ROQUE_MINOR_MAX - 1)).toBe("MINOR");
    expect(byAge.get(SAN_ROQUE_MINOR_MAX)).toBe("MINOR");
    expect(byAge.get(SAN_ROQUE_MINOR_MAX + 1)).toBe("ADULT");
  });

  it("puts a resident of exactly seniorMinAge among the senior citizens, and one a year younger among the adults", async () => {
    await asMunicipalEmployee();

    const byAge = new Map(
      (await list()).residents.map((item) => [
        item.classification.age,
        item.classification.ageGroup,
      ]),
    );

    expect(byAge.get(SAN_ROQUE_SENIOR_MIN - 1)).toBe("ADULT");
    expect(byAge.get(SAN_ROQUE_SENIOR_MIN)).toBe("SENIOR");
    expect(byAge.get(SAN_ROQUE_SENIOR_MIN + 1)).toBe("SENIOR");
  });

  it("counts a boundary resident in the figure their own age puts them in", async () => {
    await asMunicipalEmployee();

    const counts = await figures();
    const ages = (await list()).residents.map((item) => item.classification.age);

    /*
      A boundary resident and a *figure*, named in one assertion. The
      expectation is built from the ages read off the rows and from the two
      threshold numbers this municipality was configured with — it goes through
      neither `classifyAge` nor `birthDateRangeForAgeGroup`, so it is §40's rule
      as a sentence ("a minor is aged `minorMaxAge` or under") rather than a
      third call to one of the two implementations under comparison.

      The population is seeded at 16, 17, 18, 59, 60 and 61, so each of these
      three counts changes if either boundary is off by a year in either
      direction.
    */
    expect(counts.MINOR).toBe(ages.filter((age) => age <= SAN_ROQUE_MINOR_MAX).length);
    expect(counts.SENIOR).toBe(ages.filter((age) => age >= SAN_ROQUE_SENIOR_MIN).length);
    expect(counts.ADULT).toBe(
      ages.filter(
        (age) => age > SAN_ROQUE_MINOR_MAX && age < SAN_ROQUE_SENIOR_MIN,
      ).length,
    );
  });

  it("seeded both ends of every boundary band, so the claim above is not vacuous", async () => {
    await asMunicipalEmployee();

    // The resident whose birthday is today and the one whose birthday is
    // tomorrow are both exactly this age — the two rows a range that was a day
    // wide of the mark would split.
    const ages = (await list()).residents.map((item) => item.classification.age);

    for (const age of BOUNDARY_AGES) {
      expect(ages.filter((seeded) => seeded === age), String(age)).toHaveLength(2);
    }
  });
});

describe("each figure is the total of the list it links to (§48, §52)", () => {
  it("matches §52's own age-group filter for a municipality-wide reader", async () => {
    await asMunicipalEmployee();

    const counts = await figures();

    for (const ageGroup of AGE_GROUPS) {
      // Both sides are `birthDateRangeForAgeGroup` over
      // `residentsInCirculation()` under `actorScoped`, reached from two files.
      // This fails the moment either grows its own copy of §40's boundaries.
      expect((await list(ageGroup)).total, ageGroup).toBe(counts[ageGroup]);
    }
  });

  it("matches it for a barangay reader too, over their own rows", async () => {
    await asBarangayOneEmployee();

    const counts = await figures();

    for (const ageGroup of AGE_GROUPS) {
      expect((await list(ageGroup)).total, ageGroup).toBe(counts[ageGroup]);
    }
  });
});

describe("the thresholds are the municipality's (§40, §48)", () => {
  it("reads the same date of birth into two different groups for two tenants", async () => {
    await asMunicipalEmployee();
    const sanRoque = await list();

    expect(
      sanRoque.residents.find((item) => item.classification.age === DISPUTED_AGE)
        ?.classification.ageGroup,
    ).toBe("ADULT");

    await asExampleCityEmployee();
    const exampleCity = await figures();

    // One resident in Example City, of an age San Roque calls an adult. Example
    // City's own `minorMaxAge` is 21, so their only resident is a minor — the
    // aggregate compiled *that* municipality's thresholds into its query.
    expect(exampleCity).toEqual({ MINOR: 1, ADULT: 0, SENIOR: 0 });
  });

  it("changes the figures on the next read when a threshold moves", async () => {
    await asMunicipalEmployee();

    const before = await figures();

    // Everyone who was a minor stays one, and the adults of exactly
    // `minorMaxAge + 1` join them: two residents, one at each end of that
    // band.
    await setThreshold(sanRoqueId, MINOR_MAX_AGE_SETTING, SAN_ROQUE_MINOR_MAX + 1);

    await asMunicipalEmployee();
    const after = await figures();

    expect(after.MINOR).toBe(before.MINOR + 2);
    expect(after.ADULT).toBe(before.ADULT - 2);
    expect(after.SENIOR).toBe(before.SENIOR);

    // And the new figures are still the list's own totals, so the filter moved
    // with them rather than the two drifting apart.
    expect(await classifiedRowByRow()).toEqual(after);
  });

  it("moves residents the other way when the senior threshold drops", async () => {
    await asMunicipalEmployee();

    const before = await figures();

    // `seniorMinAge` down by one takes the two residents aged exactly
    // `seniorMinAge - 1` out of the adults and into the senior citizens.
    await setThreshold(sanRoqueId, SENIOR_MIN_AGE_SETTING, SAN_ROQUE_SENIOR_MIN - 1);

    await asMunicipalEmployee();
    const after = await figures();

    expect(after.SENIOR).toBe(before.SENIOR + 2);
    expect(after.ADULT).toBe(before.ADULT - 2);
    expect(after.MINOR).toBe(before.MINOR);
  });
});

describe("the figures are computed under the caller's scope (§22.1, §61)", () => {
  it("answers a barangay employee about their own barangay", async () => {
    await asMunicipalEmployee();
    const municipality = await figures();

    await asBarangayOneEmployee();
    const barangay = await figures();

    // Strictly smaller in every group, because both barangays hold residents of
    // every group — so a figure computed municipality-wide and shown to a
    // barangay clerk would be visible here rather than plausible.
    for (const ageGroup of AGE_GROUPS) {
      expect(barangay[ageGroup], ageGroup).toBeLessThan(municipality[ageGroup]);
    }
  });

  it("refuses a reader whose role reaches no rows (CODING_STANDARDS 1.4)", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      clerkUserId: "user_2unscoped",
      barangayId: null,
    });

    expect((await readFigures()).status).toBe(403);
  });
});

describe("the gate and the permission are the dashboard's (§21.3, §33)", () => {
  it("is unavailable for a municipality the rollout has not reached", async () => {
    await capability(sanRoqueId, DASHBOARD_FLAG, false);

    await asMunicipalEmployee();

    const response = await readFigures();
    const body = (await response.json()) as FiguresBody;

    expect(response.status).toBe(404);
    expect(body.error?.code).toBe("FEATURE_DISABLED");
  });

  it("still refuses a caller without org:report:read while the flag is on", async () => {
    await asMunicipalEmployee([RESIDENT_READ]);

    const response = await readFigures();
    const body = (await response.json()) as FiguresBody;

    // The flag granted nothing: the same refusal as before it was switched on
    // (CODING_STANDARDS 1.5).
    expect(response.status).toBe(403);
    expect(body.error?.code).toBe("FORBIDDEN");
  });

  it("refuses a member of another municipality on this hostname (§20.1)", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: EXAMPLE_CITY_ORG,
      clerkUserId: "user_2crosstenant",
      role: MUNICIPAL_EMPLOYEE,
    });

    expect((await readFigures()).status).toBe(404);
  });
});
