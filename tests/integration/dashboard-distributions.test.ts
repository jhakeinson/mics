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
import type { CivilStatus, ResidentSex } from "@/modules/residents";
import type { AgeGroup } from "@/modules/residents/classification";

/**
 * Ticket #119 end to end (PRD §21.3, §22.1, §33, §39, §40, §44, §47, §48, §49,
 * §52, §61, §62, §80): §49's three distributions, through the real route
 * handlers over real rows.
 *
 * It runs against the local Postgres, so §62's pipeline, the §21.3 permission,
 * the §22.1 scope, the §33 gate and the error contract (§85) are the production
 * ones. Clerk is the one thing faked, at the SDK boundary (§16.1), in the shape
 * `tests/integration/dashboard-barangays.test.ts` uses — and the gating claims
 * that file makes about its own endpoints are made here about the two new ones
 * rather than assumed from the shared authorizer.
 *
 * Five claims, each an acceptance criterion stated where only a database can
 * settle it:
 *
 * 1. **Every declared value is in the answer, at zero when nobody holds it.**
 *    The fixture deliberately leaves four of §39's six civil statuses unheld,
 *    which are exactly the rows a `GROUP BY` returns nothing for — and the
 *    difference between *nobody here is widowed* and *nobody recorded it*.
 * 2. **Each of the three distributions sums to the total-residents figure.**
 *    Asserted against `GET /api/dashboard/total-residents`'s own answer for the
 *    same caller rather than against a number written here, which would be a
 *    third opinion that could agree with neither. The fixture puts archived,
 *    merged and soft-deleted rows in every value, so a distribution that forgot
 *    §47 or §44 is visibly larger than the total.
 * 3. **Each segment's link opens a list whose total is the segment's figure**,
 *    including the segments at zero. The address is the pure mapping module's
 *    own output, its query string handed to `GET /api/residents` unchanged.
 * 4. **Every distribution is computed under the caller's scope**, and nothing
 *    in the request can widen it: a barangay employee's figures are their own
 *    barangay's, however the URL and the `x-mics-*` headers are shaped (§80).
 * 5. **The capability decides whether the endpoints exist while granting
 *    nothing** (§33, CODING_STANDARDS 1.5), and another municipality's is
 *    unreachable.
 *
 * The age-group distribution is asserted here too although its endpoint is
 * #117's: this ticket's claim is that the *chart* reads that aggregate rather
 * than a second one, so the sum it has to keep is the same sum, and a third
 * reading of §40 landing on the dashboard would break it here.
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
const { CIVIL_STATUSES, RESIDENT_SEXES } = await import("@/modules/residents/contract");
const { AGE_GROUPS } = await import("@/modules/residents/classification");
const { normalizeResidentName } = await import("@/modules/residents/normalization");
const { ageGroupHref, civilStatusResidentsHref, sexResidentsHref } = await import(
  "@/app/dashboard/metric-links"
);
const { GET: BY_SEX } = await import("@/app/api/dashboard/residents-by-sex/route");
const { GET: BY_CIVIL_STATUS } = await import(
  "@/app/api/dashboard/residents-by-civil-status/route"
);
const { GET: BY_AGE_GROUP } = await import("@/app/api/dashboard/age-groups/route");
const { GET: TOTAL_RESIDENTS } = await import(
  "@/app/api/dashboard/total-residents/route"
);
const { GET: LIST_RESIDENTS } = await import("@/app/api/residents/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "9a1c5f30-2b77-4d21-9f0e-6c5d1b2e3a55";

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

const SEX_PATH = "/api/dashboard/residents-by-sex";
const CIVIL_STATUS_PATH = "/api/dashboard/residents-by-civil-status";
const AGE_GROUPS_PATH = "/api/dashboard/age-groups";
const TOTAL_PATH = "/api/dashboard/total-residents";

let sanRoqueId = "";
let exampleCityId = "";
let barangayOne = "";
let poblacion = "";
let exampleCityBarangay = "";

type ErrorBody = {
  error?: { code: string; message: string; correlationId: string };
};

type CountBody = ErrorBody & { data?: { total: number } };

type BreakdownBody<Value extends string> = ErrorBody & {
  data?: { counts: Record<Value, number> };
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

  beginRequest(options.host, SEX_PATH, options.inbound);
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

const readBreakdown = async (handler: Handler, path: string, search = "") =>
  handler(new Request(await urlFor(path, search)));

async function breakdown<Value extends string>(
  handler: Handler,
  path: string,
  search = "",
): Promise<Record<Value, number>> {
  const response = await readBreakdown(handler, path, search);
  const body = (await response.json()) as BreakdownBody<Value>;

  expect(response.status, JSON.stringify(body.error)).toBe(200);

  return body.data!.counts;
}

const sexes = (search = "") =>
  breakdown<ResidentSex>(BY_SEX as Handler, SEX_PATH, search);
const civilStatuses = (search = "") =>
  breakdown<CivilStatus>(BY_CIVIL_STATUS as Handler, CIVIL_STATUS_PATH, search);
const ageGroups = (search = "") =>
  breakdown<AgeGroup>(BY_AGE_GROUP as Handler, AGE_GROUPS_PATH, search);

/** §48's total-residents figure for the same caller — what each sums to. */
async function totalResidents(): Promise<number> {
  const response = await TOTAL_RESIDENTS(new Request(await urlFor(TOTAL_PATH)));
  const body = (await response.json()) as CountBody;

  expect(response.status, JSON.stringify(body.error)).toBe(200);

  return body.data!.total;
}

/**
 * §50's list total *at the address a segment links to* — the segment's own
 * link, not a query string written here. Its search is lifted off the produced
 * href and handed to the route handler unchanged, so this fails if the mapping
 * and the aggregate ever disagree about which residents a segment means.
 */
async function listTotalAtSegmentLink(href: string): Promise<number> {
  const address = new URL(href, `http://${SAN_ROQUE_HOST}`);

  expect(address.pathname).toBe("/residents");

  const response = await LIST_RESIDENTS(
    new Request(await urlFor("/api/residents", address.search)),
  );
  const body = (await response.json()) as CountBody;

  expect(response.status, JSON.stringify(body.error)).toBe(200);

  return body.data!.total;
}

function summed(counts: Record<string, number>): number {
  return Object.values(counts).reduce((running, total) => running + total, 0);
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

type Fixture = {
  code: string;
  firstName: string;
  lastName: string;
  barangayId: string;
  municipalityId: string;
  sex: ResidentSex;
  civilStatus: CivilStatus;
  dateOfBirth: string;
  status?: "ACTIVE" | "ARCHIVED" | "MERGED";
  /** §44's survivor, required exactly when the status is `MERGED` (#96). */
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
 * Dates of birth that land in §40's three groups under the default thresholds,
 * spread far enough from a boundary that a run on any day puts them where this
 * file expects. Which resident is which group is #117's claim, not this one —
 * what this needs is that all three groups are non-empty so the sum has
 * something to lose.
 */
const BORN_A_MINOR = "2015-06-01";
const BORN_AN_ADULT = "1990-06-01";
const BORN_A_SENIOR = "1945-06-01";

/**
 * The population the distributions are taken over.
 *
 * Written so that each of #119's distinctions has a row that turns on it:
 *
 * - **Four of §39's six civil statuses are held by nobody in circulation.**
 *   `SEPARATED`, `ANNULLED` and `DIVORCED` have no row at all, and `WIDOWED`
 *   has only rows that §47 and §44 exclude — so a widget rendering whatever a
 *   `GROUP BY` returned would be missing four bars, and a widget that forgot
 *   the lifecycle would show `WIDOWED` at two.
 * - **Both sexes are held**, unevenly, so a distribution that lost its grouping
 *   would answer with one key at the total rather than with two.
 * - **All three age groups are held**, so the age sum is falsifiable.
 * - Three of San Roque's rows are out of circulation and one is soft-deleted,
 *   so any distribution that forgot §47 or §44 is visibly larger than the
 *   total-residents figure it must equal.
 */
async function writePopulation(): Promise<void> {
  await writeResidents([
    { code: "RES-000001", firstName: "Ana", lastName: "Villanueva", barangayId: barangayOne, municipalityId: sanRoqueId, sex: "FEMALE", civilStatus: "SINGLE", dateOfBirth: BORN_A_MINOR },
    { code: "RES-000002", firstName: "Ben", lastName: "Cruz", barangayId: barangayOne, municipalityId: sanRoqueId, sex: "MALE", civilStatus: "MARRIED", dateOfBirth: BORN_AN_ADULT },
    { code: "RES-000003", firstName: "Cita", lastName: "Reyes", barangayId: barangayOne, municipalityId: sanRoqueId, sex: "FEMALE", civilStatus: "MARRIED", dateOfBirth: BORN_A_SENIOR },
    { code: "RES-000004", firstName: "Dino", lastName: "Reyes", barangayId: poblacion, municipalityId: sanRoqueId, sex: "MALE", civilStatus: "SINGLE", dateOfBirth: BORN_AN_ADULT },
    { code: "RES-000005", firstName: "Elsa", lastName: "Alonzo", barangayId: poblacion, municipalityId: sanRoqueId, sex: "FEMALE", civilStatus: "SINGLE", dateOfBirth: BORN_AN_ADULT },
    // §47's archived record, which *is* the soft-deleted one. `WIDOWED`, so a
    // distribution that forgot the lifecycle grows a bar nobody holds.
    { code: "RES-000006", firstName: "Fidel", lastName: "Mendoza", barangayId: barangayOne, municipalityId: sanRoqueId, sex: "MALE", civilStatus: "WIDOWED", dateOfBirth: BORN_A_SENIOR, status: "ARCHIVED", deleted: true },
    // A soft-deleted row that is still `ACTIVE` — the repair state the
    // lifecycle predicate's `deleted_at is null` half exists for.
    { code: "RES-000007", firstName: "Gina", lastName: "Bautista", barangayId: poblacion, municipalityId: sanRoqueId, sex: "FEMALE", civilStatus: "WIDOWED", dateOfBirth: BORN_A_SENIOR, deleted: true },
  ]);

  // §44's merged record, pointing at the survivor that absorbed it.
  await writeResidents([
    {
      code: "RES-000008",
      firstName: "Hana",
      lastName: "Cruz",
      barangayId: barangayOne,
      municipalityId: sanRoqueId,
      sex: "FEMALE",
      civilStatus: "SEPARATED",
      dateOfBirth: BORN_AN_ADULT,
      status: "MERGED",
      mergedIntoId: await residentIdWithCode(sanRoqueId, "RES-000002"),
    },
  ]);

  // Example City, so the other tenant's figures are different numbers.
  await writeResidents([
    { code: "RES-000001", firstName: "Iris", lastName: "Santos", barangayId: exampleCityBarangay, municipalityId: exampleCityId, sex: "MALE", civilStatus: "ANNULLED", dateOfBirth: BORN_AN_ADULT },
  ]);
}

/** What the fixtures above add up to, per scope. */
const SAN_ROQUE_IN_CIRCULATION = 5;
const BARANGAY_ONE_IN_CIRCULATION = 3;

/** The values no row in circulation holds — the bars that must still be drawn. */
const UNHELD_CIVIL_STATUSES: readonly CivilStatus[] = [
  "WIDOWED",
  "SEPARATED",
  "ANNULLED",
  "DIVORCED",
];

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

describe("every declared value is in the answer, at zero when nobody holds it (§39, §49)", () => {
  it("answers with all of §39's sexes", async () => {
    await asMunicipalEmployee();

    const counts = await sexes();

    expect(Object.keys(counts).sort()).toEqual([...RESIDENT_SEXES].sort());
  });

  it("answers with all six of §39's civil statuses", async () => {
    await asMunicipalEmployee();

    const counts = await civilStatuses();

    // The claim a `GROUP BY` cannot make on its own: four of these have no row
    // in circulation behind them, and a chart drawn from the returned rows
    // would be missing four bars.
    expect(Object.keys(counts).sort()).toEqual([...CIVIL_STATUSES].sort());
  });

  it("answers zero for a status nobody in circulation holds", async () => {
    await asMunicipalEmployee();

    const counts = await civilStatuses();

    for (const status of UNHELD_CIVIL_STATUSES) {
      // `0` and not absent — which is what tells *nobody here is widowed* from
      // *nobody recorded it*. `WIDOWED` in particular has two rows behind it,
      // both excluded by §47 and by the soft delete, so a distribution that
      // forgot the lifecycle answers two here.
      expect(counts[status], status).toBe(0);
    }
  });

  it("counts the values somebody does hold", async () => {
    await asMunicipalEmployee();

    // Three women and two men in circulation; the archived, soft-deleted and
    // merged rows are out of both.
    expect(await sexes()).toEqual({ FEMALE: 3, MALE: 2 });

    await asMunicipalEmployee();
    expect((await civilStatuses()).MARRIED).toBe(2);
  });
});

describe("each distribution sums to §48's total-residents figure (#116, #119)", () => {
  it("adds up, for a municipality-wide reader", async () => {
    await asMunicipalEmployee();
    const total = await totalResidents();

    // The acceptance criterion stated as the three equations it is. Every side
    // is `actorScoped` over `residentsInCirculation()`, reached from four
    // files, so these fail the moment any of them grows its own copy of §47's
    // exclusion.
    await asMunicipalEmployee();
    expect(summed(await sexes())).toBe(total);

    await asMunicipalEmployee();
    expect(summed(await civilStatuses())).toBe(total);

    await asMunicipalEmployee();
    expect(summed(await ageGroups())).toBe(total);

    expect(total).toBe(SAN_ROQUE_IN_CIRCULATION);
  });

  it("adds up for a barangay reader too, over their own rows alone", async () => {
    await asBarangayOneEmployee();
    const total = await totalResidents();

    await asBarangayOneEmployee();
    expect(summed(await sexes())).toBe(total);

    await asBarangayOneEmployee();
    expect(summed(await civilStatuses())).toBe(total);

    await asBarangayOneEmployee();
    expect(summed(await ageGroups())).toBe(total);

    expect(total).toBe(BARANGAY_ONE_IN_CIRCULATION);
  });
});

describe("a segment's link opens the rows it counted (§50, §52)", () => {
  it("answers each sex's figure as the list's total", async () => {
    for (const sex of RESIDENT_SEXES) {
      await asMunicipalEmployee();
      const counts = await sexes();

      // The address is `sexResidentsHref`'s own output, its query string handed
      // to §50's route handler unchanged — so this is the figure and the page
      // it opens, compared rather than asserted separately.
      await asMunicipalEmployee();
      expect(await listTotalAtSegmentLink(sexResidentsHref(sex)), sex).toBe(counts[sex]);
    }
  });

  it("answers each civil status's figure as the list's total, including at zero", async () => {
    for (const status of CIVIL_STATUSES) {
      await asMunicipalEmployee();
      const counts = await civilStatuses();

      await asMunicipalEmployee();
      expect(await listTotalAtSegmentLink(civilStatusResidentsHref(status)), status).toBe(
        counts[status],
      );
    }
  });

  it("answers each age group's figure as the list's total", async () => {
    for (const ageGroup of AGE_GROUPS) {
      await asMunicipalEmployee();
      const counts = await ageGroups();

      // §40's boundary arithmetic, read by the aggregate and by §52's filter
      // against one municipality's thresholds — so the chart's bar and the
      // list's total are one function's answer (ADR-0020).
      await asMunicipalEmployee();
      expect(await listTotalAtSegmentLink(ageGroupHref(ageGroup)), ageGroup).toBe(
        counts[ageGroup],
      );
    }
  });

  it("opens an empty list for a status nobody holds", async () => {
    for (const status of UNHELD_CIVIL_STATUSES) {
      await asMunicipalEmployee();

      // The segment at zero is followable, and the page it lands on says so —
      // which is where a reader checks the claim that nobody here is widowed.
      expect(await listTotalAtSegmentLink(civilStatusResidentsHref(status)), status).toBe(
        0,
      );
    }
  });
});

describe("every distribution is computed under the caller's scope (§22.1, §61)", () => {
  it("answers a barangay employee about their own barangay", async () => {
    await asBarangayOneEmployee();

    // Barangay 1 holds five rows: three in circulation (two women, one man),
    // one archived and soft-deleted, one merged.
    expect(await sexes()).toEqual({ FEMALE: 2, MALE: 1 });

    await asBarangayOneEmployee();
    const statuses = await civilStatuses();

    expect(statuses.SINGLE).toBe(1);
    expect(statuses.MARRIED).toBe(2);
    expect(statuses.WIDOWED).toBe(0);
  });

  it("cannot be widened by anything in the request", async () => {
    // Neither endpoint takes a query string and neither aggregate takes an id,
    // so none of these has anywhere to land (§14, §80, CODING_STANDARDS 1.1,
    // 1.2).
    await asBarangayOneEmployee();
    expect(summed(await sexes(`?barangayId=${poblacion}`))).toBe(
      BARANGAY_ONE_IN_CIRCULATION,
    );

    await asBarangayOneEmployee();
    expect(summed(await civilStatuses(`?municipalityId=${exampleCityId}`))).toBe(
      BARANGAY_ONE_IN_CIRCULATION,
    );

    await asBarangayOneEmployee();
    expect(summed(await sexes("?scope=MUNICIPALITY"))).toBe(
      BARANGAY_ONE_IN_CIRCULATION,
    );

    // The headers the middleware sets for itself, sent by the caller instead
    // (§80). `trustedRequestHeaders` deletes inbound copies.
    await asBarangayOneEmployee(READER_GRANTS, {
      "x-mics-municipality-id": exampleCityId,
      "x-mics-barangay-id": poblacion,
    });
    expect(summed(await sexes())).toBe(BARANGAY_ONE_IN_CIRCULATION);

    await asBarangayOneEmployee(READER_GRANTS, {
      "x-mics-municipality-id": exampleCityId,
      "x-mics-barangay-id": poblacion,
    });
    expect(summed(await civilStatuses())).toBe(BARANGAY_ONE_IN_CIRCULATION);
  });

  it("refuses a reader whose role reaches no rows (CODING_STANDARDS 1.4)", async () => {
    // A barangay role with no barangay assigned yet (§56.1) has an absent
    // scope. Absent denies — it must not silently answer about the whole
    // municipality.
    const unscoped = () =>
      signIn({
        host: SAN_ROQUE_HOST,
        organizationId: SAN_ROQUE_ORG,
        clerkUserId: "user_2unscoped",
        barangayId: null,
      });

    await unscoped();
    expect((await readBreakdown(BY_SEX as Handler, SEX_PATH)).status).toBe(403);

    await unscoped();
    expect(
      (await readBreakdown(BY_CIVIL_STATUS as Handler, CIVIL_STATUS_PATH)).status,
    ).toBe(403);
  });
});

describe("another municipality's is unreachable (§15, §20.1)", () => {
  it("answers about the hostname's tenant and never about the other", async () => {
    await asExampleCityEmployee();

    // Example City holds exactly one resident, annulled and male — a shape San
    // Roque's register does not have, so an aggregate missing its tenant
    // predicate could not produce it.
    expect(await sexes()).toEqual({ MALE: 1, FEMALE: 0 });

    await asExampleCityEmployee();
    const statuses = await civilStatuses();

    expect(statuses.ANNULLED).toBe(1);
    expect(summed(statuses)).toBe(1);
  });

  it("refuses a member of another municipality on this hostname", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: EXAMPLE_CITY_ORG,
      clerkUserId: "user_2crosstenant",
      role: MUNICIPAL_EMPLOYEE,
    });

    const response = await readBreakdown(BY_SEX as Handler, SEX_PATH);
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(404);
    expect(body.error?.code).toBe("NOT_FOUND");
  });
});

describe("the capability decides whether the endpoints are there, and grants nothing (§33)", () => {
  it("answers 404 for a municipality the rollout has not reached", async () => {
    await capability(sanRoqueId, DASHBOARD_FLAG, false);

    await asMunicipalEmployee();
    const refusedSexes = await readBreakdown(BY_SEX as Handler, SEX_PATH);

    await asMunicipalEmployee();
    const refusedStatuses = await readBreakdown(
      BY_CIVIL_STATUS as Handler,
      CIVIL_STATUS_PATH,
    );

    // A capability a tenant does not have reads as one that was never there
    // (§33, CODING_STANDARDS 7.2).
    expect(refusedSexes.status).toBe(404);
    expect(refusedStatuses.status).toBe(404);
    expect(((await refusedSexes.json()) as ErrorBody).error?.code).toBe(
      "FEATURE_DISABLED",
    );
    expect(((await refusedStatuses.json()) as ErrorBody).error?.code).toBe(
      "FEATURE_DISABLED",
    );
  });

  it("still refuses a caller without org:report:read while the capability is on", async () => {
    // The actor holds the registry's own read grant — just not the one §48's
    // figures are behind. `FORBIDDEN` and not the capability's 404: they are a
    // member of this municipality and already know it exists.
    await asMunicipalEmployee([RESIDENT_READ]);
    expect((await readBreakdown(BY_SEX as Handler, SEX_PATH)).status).toBe(403);

    await asMunicipalEmployee([RESIDENT_READ]);
    expect(
      (await readBreakdown(BY_CIVIL_STATUS as Handler, CIVIL_STATUS_PATH)).status,
    ).toBe(403);
  });

  it("denies the unauthorized actor identically whether the capability is on or off", async () => {
    // What an actor without the permission is told must not depend on the
    // rollout: otherwise the refusal is a probe for which municipalities have
    // the dashboard.
    await asMunicipalEmployee([RESIDENT_READ]);
    const whileOn = await readBreakdown(BY_SEX as Handler, SEX_PATH);

    await capability(sanRoqueId, DASHBOARD_FLAG, false);
    await asMunicipalEmployee([RESIDENT_READ]);
    const whileOff = await readBreakdown(BY_SEX as Handler, SEX_PATH);

    expect(whileOn.status).toBe(whileOff.status);
    expect(((await whileOn.json()) as ErrorBody).error?.code).toBe(
      ((await whileOff.json()) as ErrorBody).error?.code,
    );
  });

  it("refuses without a session, whatever the capability says (§63)", async () => {
    beginRequest(SAN_ROQUE_HOST, SEX_PATH);
    expect(
      (await BY_SEX(new Request(`http://${SAN_ROQUE_HOST}${SEX_PATH}`))).status,
    ).toBe(401);

    beginRequest(SAN_ROQUE_HOST, CIVIL_STATUS_PATH);
    expect(
      (await BY_CIVIL_STATUS(new Request(`http://${SAN_ROQUE_HOST}${CIVIL_STATUS_PATH}`)))
        .status,
    ).toBe(401);
  });
});
