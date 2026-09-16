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
 * Ticket #127 end to end (PRD §21.3, §22.1, §33, §47, §50.1, §53, §61, §62,
 * §80, §85): §53's residents-by-barangay report, through the real route
 * handler over real rows.
 *
 * It runs against the local Postgres, so §62's pipeline, the §21.3 permission,
 * the §22.1 scope, the §33 gate and the error contract (§85) are the
 * production ones. Clerk is the one thing faked, at the SDK boundary (§16.1),
 * in the shape `tests/integration/dashboard-barangays.test.ts` uses — and the
 * claims that file already makes about the *dashboard's* distribution are made
 * here about the report rather than assumed from the shared aggregate.
 *
 * Seven claims, each an acceptance criterion stated where only a database can
 * settle it:
 *
 * 1. **The figures equal the dashboard's for the same scope.** Asserted
 *    against `GET /api/dashboard/residents-by-barangay`'s own answer rather
 *    than a number written here, which would be a third opinion that could
 *    agree with neither. Both are `residentsByBarangay`, so this fails the
 *    moment the report grows its own reading of "which residents".
 * 2. **The report reads the existing aggregate rather than re-deriving it** —
 *    the same claim from the other side: §47's archived, §44's merged and the
 *    soft-deleted are out of the report because they are out of that
 *    aggregate, and every barangay is in it including the one at zero.
 * 3. **A barangay user's report covers only their own barangay, however the
 *    parameters are supplied** — query string, spoofed `x-mics-*` headers, and
 *    both together.
 * 4. **Another municipality's report is unreachable by any request shape.**
 * 5. **The parameters are carried in the URL**, and a reload of the same
 *    address renders the same report.
 * 6. **An empty report is distinguishable from a failure**: a 200 carrying no
 *    entries, never a 404 and never an `error` object.
 * 7. **The core/advanced split behaves as #127 declared it.** The report is
 *    reachable with `advanced_reports` off given `org:report:read`; a reader
 *    without that permission is refused with the flag on; and the flag is
 *    found on when the *municipality* enabled it, with no platform-level row
 *    written.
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
const { resolveRequestContext } = await import("@/modules/auth");
const { mayReadReports, requireReportReader } = await import(
  "@/app/api/reports/authorize"
);
const { mayReadDashboard } = await import("@/app/api/dashboard/authorize");
const { AppError } = await import("@/lib/errors/app-error");
const { GET: REPORT } = await import(
  "@/app/api/reports/residents-by-barangay/route"
);
const { GET: DASHBOARD_BY_BARANGAY } = await import(
  "@/app/api/dashboard/residents-by-barangay/route"
);
const { mirrorMembership } = await import("../helpers/mirror");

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

const REPORT_PATH = "/api/reports/residents-by-barangay";
const DASHBOARD_PATH = "/api/dashboard/residents-by-barangay";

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

type ReportBody = ErrorBody & { data?: { entries: Entry[] } };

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

  beginRequest(options.host, REPORT_PATH, options.inbound);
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

const readReport = async (search = "") =>
  REPORT(new Request(await urlFor(REPORT_PATH, search)));

async function report(search = ""): Promise<Entry[]> {
  const response = await readReport(search);
  const body = (await response.json()) as ReportBody;

  expect(response.status, JSON.stringify(body.error)).toBe(200);

  return body.data!.entries;
}

/** §48's own distribution for the same caller — what the report must equal. */
async function dashboardDistribution(): Promise<Entry[]> {
  const response = await DASHBOARD_BY_BARANGAY(
    new Request(await urlFor(DASHBOARD_PATH)),
  );
  const body = (await response.json()) as ReportBody;

  expect(response.status, JSON.stringify(body.error)).toBe(200);

  return body.data!.entries;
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
      dateOfBirth: "1990-01-01",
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
 * The population the report is taken over — `dashboard-barangays`' fixture,
 * deliberately, so the two suites are comparing the same rows.
 *
 * San Isidro is given nobody, Bagong Silang is the seed's `INACTIVE` unit and
 * is given a resident, and San Roque holds an archived-and-soft-deleted row, a
 * still-`ACTIVE` soft-deleted row and a merged one — so a report that composed
 * only the tenant predicate, or grew its own status test, answers different
 * numbers from §48's widget.
 */
async function writePopulation(): Promise<void> {
  await writeResidents([
    { code: "RES-000001", firstName: "Ana", lastName: "Villanueva", barangayId: barangayOne, municipalityId: sanRoqueId },
    { code: "RES-000002", firstName: "Ben", lastName: "Cruz", barangayId: barangayOne, municipalityId: sanRoqueId },
    { code: "RES-000003", firstName: "Cita", lastName: "Reyes", barangayId: barangayOne, municipalityId: sanRoqueId },
    { code: "RES-000004", firstName: "Dino", lastName: "Reyes", barangayId: poblacion, municipalityId: sanRoqueId },
    { code: "RES-000005", firstName: "Elsa", lastName: "Alonzo", barangayId: poblacion, municipalityId: sanRoqueId },
    { code: "RES-000006", firstName: "Fidel", lastName: "Mendoza", barangayId: barangayOne, municipalityId: sanRoqueId, status: "ARCHIVED", deleted: true },
    { code: "RES-000007", firstName: "Gina", lastName: "Bautista", barangayId: poblacion, municipalityId: sanRoqueId, deleted: true },
    { code: "RES-000009", firstName: "Jun", lastName: "Delos Santos", barangayId: bagongSilang, municipalityId: sanRoqueId },
  ]);

  await writeResidents([
    {
      code: "RES-000008",
      firstName: "Hana",
      lastName: "Cruz",
      barangayId: barangayOne,
      municipalityId: sanRoqueId,
      status: "MERGED",
      mergedIntoId: await residentIdWithCode(sanRoqueId, "RES-000002"),
    },
  ]);

  await writeResidents([
    { code: "RES-000001", firstName: "Iris", lastName: "Santos", barangayId: exampleCityBarangay, municipalityId: exampleCityId },
  ]);
}

const SAN_ROQUE_IN_CIRCULATION = 6;
const BARANGAY_ONE_IN_CIRCULATION = 3;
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
    the suite's resting state rather than an omission: residents-by-barangay is
    a core report, so every claim below is made by a tenant the rollout has not
    reached. The one section that needs the capability switches it on itself.

    `dashboard` is on, because the comparison the first claim makes reads §48's
    own endpoint.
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

describe("the report reads §48's aggregate rather than re-deriving it (#118, #127)", () => {
  it("answers the dashboard's own figures for a municipal reader", async () => {
    await asMunicipalEmployee();
    const rows = await report();

    await asMunicipalEmployee();
    const widget = await dashboardDistribution();

    // Compared against the dashboard's answer rather than a number written
    // here, which would be a third opinion that could agree with neither. Both
    // are `residentsByBarangay`, so this fails the moment the report grows its
    // own reading of "which residents".
    expect(new Map(rows.map((row) => [row.barangayId, row.total]))).toEqual(
      new Map(widget.map((row) => [row.barangayId, row.total])),
    );
  });

  it("answers the dashboard's own figures for a barangay reader too", async () => {
    await asBarangayOneEmployee();
    const rows = await report();

    await asBarangayOneEmployee();
    const widget = await dashboardDistribution();

    expect(rows).toEqual(widget);
    expect(rows).toHaveLength(1);
  });

  it("lists every barangay, including the one that has registered nobody", async () => {
    await asMunicipalEmployee();
    const rows = await report();

    expect(rows).toHaveLength(SAN_ROQUE_BARANGAYS);

    // The row a `GROUP BY residents.barangay_id` drops, and the one a
    // consolidator is looking for.
    expect(rows.find((row) => row.barangayId === sanIsidro)?.total).toBe(0);
    // §47 leaves a deactivated unit's residents attributed to it.
    expect(rows.find((row) => row.barangayId === bagongSilang)?.total).toBe(1);
  });

  it("excludes archived, merged and soft-deleted residents from every figure", async () => {
    await asMunicipalEmployee();
    const byId = new Map((await report()).map((row) => [row.barangayId, row.total]));

    // Barangay 1 holds six rows: three in circulation, one archived and
    // soft-deleted, one merged. A report composing only the tenant predicate
    // would answer five. It is the registry's own lifecycle predicate that
    // makes this true, reached through the aggregate rather than restated.
    expect(byId.get(barangayOne)).toBe(BARANGAY_ONE_IN_CIRCULATION);
    expect(byId.get(poblacion)).toBe(2);
    expect([...byId.values()].reduce((running, total) => running + total, 0)).toBe(
      SAN_ROQUE_IN_CIRCULATION,
    );
  });
});

describe("the parameters travel in the address (§50.1, CODING_STANDARDS 6.5)", () => {
  it("orders by the figure, largest first, when nothing is asked", async () => {
    await asMunicipalEmployee();
    const totals = (await report()).map((row) => row.total);

    expect(totals).toEqual([...totals].sort((a, b) => b - a));
  });

  it("orders by name when the address says so", async () => {
    await asMunicipalEmployee();
    const names = (await report("?sort=name&direction=asc")).map((row) => row.name);

    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
  });

  it("orders by the smallest figure first when the address says so", async () => {
    await asMunicipalEmployee();
    const totals = (await report("?sort=total&direction=asc")).map((row) => row.total);

    expect(totals).toEqual([...totals].sort((a, b) => a - b));
    expect(totals[0]).toBe(0);
  });

  it("renders the same report on a reload of the same address", async () => {
    const address = "?sort=name&direction=desc";

    await asMunicipalEmployee();
    const first = await report(address);

    await asMunicipalEmployee();
    const second = await report(address);

    // A shared link and a reload are the same request, and the answer is a
    // function of the address alone. The order is total, so this also fails if
    // two rows the sort cannot separate can swap.
    expect(second).toEqual(first);
  });

  it("answers the ordinary report for a hand-edited parameter", async () => {
    await asMunicipalEmployee();
    const ordinary = await report();

    await asMunicipalEmployee();
    // Not a 422: the parse is total, so a stale or mangled link yields the
    // report rather than an error (CODING_STANDARDS 2.1).
    expect(await report("?sort=sideways&direction=widdershins")).toEqual(ordinary);
  });
});

describe("a barangay user's report is their own barangay's (§22.1, §61, §80)", () => {
  it("covers one barangay, whatever the query string says", async () => {
    await asBarangayOneEmployee();
    let rows = await report();

    expect(rows).toHaveLength(1);
    expect(rows[0]!.barangayId).toBe(barangayOne);
    expect(rows[0]!.total).toBe(BARANGAY_ONE_IN_CIRCULATION);

    // The query contract names no barangay and no municipality, and zod strips
    // what it does not name — so none of these has anywhere to land. The
    // aggregate takes no such parameter either.
    await asBarangayOneEmployee();
    rows = await report(`?barangayId=${poblacion}`);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.barangayId).toBe(barangayOne);

    await asBarangayOneEmployee();
    rows = await report(`?municipalityId=${exampleCityId}&scope=MUNICIPALITY`);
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

    const rows = await report(
      `?barangayId=${poblacion}&municipalityId=${exampleCityId}`,
    );

    expect(rows).toHaveLength(1);
    expect(rows[0]!.barangayId).toBe(barangayOne);
  });

  it("refuses a reader whose role reaches no rows (CODING_STANDARDS 1.4)", async () => {
    // A barangay role with no barangay assigned yet (§56.1) has an absent
    // scope. Absent denies — it must not silently report on the whole
    // municipality.
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      clerkUserId: "user_2unscoped",
      barangayId: null,
    });

    expect((await readReport()).status).toBe(403);
  });
});

describe("another municipality's report is unreachable (§15, §20.1)", () => {
  it("reports on the hostname's tenant and never on the other", async () => {
    await asMunicipalEmployee();
    const sanRoque = await report();

    await asExampleCityEmployee();
    const exampleCity = await report();

    // Both tenants carry the same four barangay names, which is the seed's
    // whole point (§60), so the ids are what distinguishes the answers.
    const sanRoqueIds = new Set(sanRoque.map((row) => row.barangayId));

    expect(exampleCity.every((row) => !sanRoqueIds.has(row.barangayId))).toBe(true);
    expect(exampleCity.reduce((running, row) => running + row.total, 0)).toBe(1);
  });

  it("refuses a member of another municipality on this hostname", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: EXAMPLE_CITY_ORG,
      clerkUserId: "user_2crosstenant",
      role: MUNICIPAL_EMPLOYEE,
    });

    const response = await readReport();
    const body = (await response.json()) as ReportBody;

    expect(response.status).toBe(404);
    expect(body.error?.code).toBe("NOT_FOUND");
  });
});

describe("an empty report is not a failure (§53, §85)", () => {
  it("answers 200 with no entries when the scope holds no barangays", async () => {
    // Every barangay the reader can reach is in this report, so an empty
    // answer means there are none — which for a municipal reader is a roster
    // that has not been set up. Residents are removed first because
    // `barangays` is their parent.
    await db.delete(residents).where(eq(residents.municipalityId, sanRoqueId));
    await db.delete(barangays).where(eq(barangays.municipalityId, sanRoqueId));

    await asMunicipalEmployee();
    const response = await readReport();
    const body = (await response.json()) as ReportBody;

    // A 200 carrying an empty array, never a 404 and never an error object:
    // that is what makes "no rows matched" a statement the page can render
    // rather than a failure it has to guess at.
    expect(response.status).toBe(200);
    expect(body.error).toBeUndefined();
    expect(body.data!.entries).toEqual([]);
  });
});

describe("the core/advanced split, as #127 declared it (§33)", () => {
  it("answers a core report with advanced_reports off", async () => {
    // The flag is off for every municipality in this suite, and the report
    // answers anyway: a capability gates reporting *depth*, and a restatement
    // of a figure §48 already shows is not depth.
    await asMunicipalEmployee();
    expect((await readReport()).status).toBe(200);

    await asBarangayOneEmployee();
    expect((await readReport()).status).toBe(200);
  });

  it("is unchanged when the capability is switched on", async () => {
    await asMunicipalEmployee();
    const off = await report();

    await capability(sanRoqueId, ADVANCED_REPORTS_FLAG, true);
    await asMunicipalEmployee();

    // The flag adds reports; it does not change one. A core report that
    // answered differently with the capability on would mean the tier was
    // being read somewhere it should not be.
    expect(await report()).toEqual(off);
  });

  it("refuses a reader without org:report:read, with the capability on", async () => {
    await capability(sanRoqueId, ADVANCED_REPORTS_FLAG, true);

    // The actor holds the registry's own read grant — just not the one §53's
    // reports are behind. `FORBIDDEN` and not a 404: they are a member of this
    // municipality and already know it exists. This is what proves the flag
    // granted nothing (CODING_STANDARDS 1.5).
    await asMunicipalEmployee([RESIDENT_READ]);
    expect((await readReport()).status).toBe(403);
  });

  it("denies the unauthorized actor identically whether the capability is on or off", async () => {
    await capability(sanRoqueId, ADVANCED_REPORTS_FLAG, true);
    await asMunicipalEmployee([RESIDENT_READ]);
    const whileOn = await readReport();

    await capability(sanRoqueId, ADVANCED_REPORTS_FLAG, false);
    await asMunicipalEmployee([RESIDENT_READ]);
    const whileOff = await readReport();

    // What an actor without the permission is told must not depend on the
    // rollout: otherwise the refusal is a probe for which municipalities have
    // the capability.
    expect(whileOn.status).toBe(whileOff.status);
    expect(((await whileOn.json()) as ReportBody).error?.code).toBe(
      ((await whileOff.json()) as ReportBody).error?.code,
    );
  });
});

describe("the surfaces behind org:report:read agree about a caller", () => {
  /**
   * `mayReadReports` and `mayReadDashboard` are the same rule — §21.3's
   * `org:report:read` *and* a scope (CODING_STANDARDS 1.3) — asked by two
   * surfaces, and they are two functions because the surfaces are two: a
   * report's absence is decided by its tier and a widget's by the `dashboard`
   * capability, so neither file may import the other's gate wholesale.
   *
   * What must never drift is the pairing itself. §48's figures and §53's
   * reports are the same disclosure behind the same key, so a change to one
   * that was not made to the other would hand a reader a report the dashboard
   * refuses them, or the reverse. Pinned here rather than argued in a comment,
   * because a comment is what was already there when the second copy was
   * written.
   *
   * Pure functions over a synthesized context: no request, no database, and no
   * hostname — which is why a matrix is affordable.
   */
  const GRANTS = [[], [REPORT_READ], [RESIDENT_READ], [REPORT_READ, RESIDENT_READ]];

  const SCOPES = [
    null,
    { kind: "MUNICIPALITY" as const },
    { kind: "BARANGAY" as const, barangayId: "0192f0e1-4c2a-7f3b-8a11-000000000009" },
  ];

  it("answers identically for every pairing of grant and scope", () => {
    for (const permissions of GRANTS) {
      for (const scope of SCOPES) {
        const context = {
          municipalityId: sanRoqueId,
          clerkUserId: "user_2matrix",
          organizationId: SAN_ROQUE_ORG,
          actorId: null,
          actorRole: MUNICIPAL_EMPLOYEE,
          permissions,
          scope,
          correlationId: CORRELATION_ID,
          ipAddress: null,
          userAgent: null,
        } as Parameters<typeof mayReadReports>[0];

        expect(
          mayReadReports(context),
          `${permissions.join("+") || "no grant"} / ${scope?.kind ?? "no scope"}`,
        ).toBe(mayReadDashboard(context));
      }
    }
  });

  it("requires both halves, so an absent scope denies (CODING_STANDARDS 1.4)", () => {
    const withGrantNoScope = {
      municipalityId: sanRoqueId,
      clerkUserId: "user_2matrix",
      organizationId: SAN_ROQUE_ORG,
      actorId: null,
      actorRole: MUNICIPAL_EMPLOYEE,
      permissions: [REPORT_READ],
      scope: null,
      correlationId: CORRELATION_ID,
      ipAddress: null,
      userAgent: null,
    } as Parameters<typeof mayReadReports>[0];

    expect(mayReadReports(withGrantNoScope)).toBe(false);
  });
});

describe("an advanced report's gate, at the authorizer itself", () => {
  /**
   * The authorizer, called directly.
   *
   * Written while #127 had classified four of §53's reports as advanced and
   * nothing had built them, so there was no endpoint to point a request at.
   * #130 has since built all four and
   * `tests/integration/reports-advanced.test.ts` makes every claim below
   * again through the real route handlers — which is the stronger form, and is
   * why that suite exists rather than this section growing.
   *
   * This stays because it is a claim about a different thing: `requireReportReader`
   * is the one place a tier becomes a flag, and asserting it *at that function*
   * is what keeps #127's classification proven independently of whichever
   * endpoints happen to exist. An endpoint deleted tomorrow must not take the
   * gate's only test with it.
   */
  async function authorizeAdvanced(): Promise<string> {
    const resolution = await resolveRequestContext();

    expect(resolution.kind).toBe("RESOLVED");

    try {
      await requireReportReader(
        (resolution as { context: Parameters<typeof requireReportReader>[0] }).context,
        "recently-registered",
      );

      return "ALLOWED";
    } catch (thrown) {
      expect(thrown).toBeInstanceOf(AppError);

      return (thrown as InstanceType<typeof AppError>).code;
    }
  }

  it("refuses an advanced report for a municipality the rollout has not reached", async () => {
    await asMunicipalEmployee();

    // A capability a tenant does not have reads as one that does not exist
    // (§33, CODING_STANDARDS 7.2).
    expect(await authorizeAdvanced()).toBe("FEATURE_DISABLED");
  });

  it("finds the capability on when the municipality enabled it, with no platform write", async () => {
    // `advanced_reports` is `delegable: true`, so a municipal administrator
    // switches it on for their own municipality through §36 and the platform
    // does nothing. The write below is municipality-scoped, which is exactly
    // the shape §36's own route produces.
    await capability(sanRoqueId, ADVANCED_REPORTS_FLAG, true);

    // And the platform's row is still off. The seed writes one per key per
    // environment at the flag's declared default (CODING_STANDARDS 5.2), so
    // "no platform write" is not "no platform row" — it is that the row the
    // platform owns was never touched, and the capability is on anyway. A
    // denial test that assumed the platform is the only writer would be
    // asserting the opposite of this.
    const [platformRow] = await db
      .select({ enabled: featureFlags.enabled })
      .from(featureFlags)
      .where(
        and(
          eq(featureFlags.key, ADVANCED_REPORTS_FLAG),
          eq(featureFlags.environment, ENVIRONMENT),
          sql`${featureFlags.municipalityId} is null`,
        ),
      );

    expect(platformRow?.enabled).toBe(false);

    await asMunicipalEmployee();
    expect(await authorizeAdvanced()).toBe("ALLOWED");
  });

  it("leaves the other municipality untouched", async () => {
    await capability(sanRoqueId, ADVANCED_REPORTS_FLAG, true);

    await asExampleCityEmployee();
    expect(await authorizeAdvanced()).toBe("FEATURE_DISABLED");
  });

  it("still refuses a reader without org:report:read, before the flag is asked", async () => {
    await capability(sanRoqueId, ADVANCED_REPORTS_FLAG, true);
    await asMunicipalEmployee([RESIDENT_READ]);

    // Permission before flag (§33, CODING_STANDARDS 1.5): the refusal is about
    // the grant, and turning the capability on changed nothing about it.
    expect(await authorizeAdvanced()).toBe("FORBIDDEN");
  });
});
