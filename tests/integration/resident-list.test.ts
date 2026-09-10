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

/**
 * Ticket #77 end to end (PRD §50, §50.1, §52, §61, §79, §82, §33, §21.3): a
 * staff member opens the registry and is answered with one page of rows, in
 * the order they asked for, out of a set the query decided.
 *
 * It runs against the local Postgres through the real route handler, so §62's
 * pipeline, the §21.3 permission, the §22.1 scope, the §33 gate and the error
 * contract (§85) are the production ones. Clerk is the one thing faked, at the
 * SDK boundary (§16.1), in the shape
 * `tests/integration/resident-registration.test.ts` uses.
 *
 * Three claims here are worth naming, because nothing else in the suite makes
 * them:
 *
 * 1. **The window, the order and the row set are the database's.** Asserted on
 *    the SQL the driver was actually given, not only on the rows that came
 *    back — a page assembled in memory would answer identically and fail §82
 *    the day a municipality has two hundred thousand residents
 *    (CODING_STANDARDS 4.7).
 * 2. **Sorting is proved by row identity across pages.** Counts agree under
 *    any order at all; only naming which resident is on which page proves the
 *    `ORDER BY` and the tiebreak that keeps `LIMIT`/`OFFSET` a partition
 *    rather than a lottery.
 * 3. **Nothing in the request can widen the tenant or the scope.** Tried in
 *    every shape the request has: a query parameter, a spoofed `x-mics-*`
 *    header, and the two together.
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
const { RESIDENT_REGISTRY_FLAG, listResidents } = await import("@/modules/residents");
const { MAX_RESIDENT_PAGE_SIZE, DEFAULT_RESIDENT_PAGE_SIZE } = await import(
  "@/modules/residents/list-contract"
);
const { normalizeResidentName } = await import("@/modules/residents/normalization");
const { resolveRequestContext } = await import("@/modules/auth");
const { requireScope, requireTenant } = await import(
  "@/lib/auth/tenant-request-context"
);
const { GET: LIST_RESIDENTS } = await import("@/app/api/residents/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "6d1f0f3c-2a44-4a6e-9b2f-7c8d1e4a5b61";

const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";

const BARANGAY_EMPLOYEE = "org:barangay_employee";
const MUNICIPAL_EMPLOYEE = "org:municipal_employee";

const READ = "org:resident:read";
const CREATE = "org:resident:create";
const UPDATE = "org:resident:update";

const BARANGAY_GRANTS = [READ, CREATE, UPDATE];
/** §78's "reads every barangay, mutates none". */
const MUNICIPAL_EMPLOYEE_GRANTS = [READ];

/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT = "test";

let sanRoqueId = "";
let exampleCityId = "";
let barangayOne = "";
let poblacion = "";
let exampleCityBarangay = "";

/** As much of `pg`'s pool as the SQL assertion below reaches for. */
type PoolLike = { query: (...args: unknown[]) => unknown };

type ErrorBody = {
  error?: {
    code: string;
    message: string;
    correlationId: string;
  };
};

type ListedResident = {
  id: string;
  residentCode: string;
  barangayId: string;
  barangayName: string;
  firstName: string;
  middleName: string | null;
  lastName: string;
  suffix: string | null;
  dateOfBirth: string;
  sex: "MALE" | "FEMALE";
  status: string;
  classification: {
    age: number;
    ageGroup: "MINOR" | "ADULT" | "SENIOR";
    isMinor: boolean;
    isSenior: boolean;
    asOf: string;
  };
};

type ListBody = ErrorBody & {
  data?: {
    residents: ListedResident[];
    total: number;
    limit: number;
    offset: number;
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

  beginRequest(options.host, "/api/residents", options.inbound);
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

/** San Roque's Barangay 1 employee: scoped to one barangay (§22.1). */
const asBarangayOneEmployee = (
  permissions: string[] = BARANGAY_GRANTS,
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
const asMunicipalEmployee = (inbound: Record<string, string> = {}) =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2municipal",
    role: MUNICIPAL_EMPLOYEE,
    permissions: MUNICIPAL_EMPLOYEE_GRANTS,
    inbound,
  });

const asExampleCityEmployee = () =>
  signIn({
    host: EXAMPLE_CITY_HOST,
    organizationId: EXAMPLE_CITY_ORG,
    clerkUserId: "user_2examplecity",
    barangayId: exampleCityBarangay,
  });

/** §29's override row, which is how the capability is switched on for a tenant. */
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

/**
 * A page as a caller receives it: through the handler, with ADR-0004's scope
 * key on the URL, because a read without one is refused by the wrapper.
 */
async function listResidentsAt(search = ""): Promise<Response> {
  const url = new URL(`http://${request.headers.get("host")}/api/residents${search}`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return LIST_RESIDENTS(new Request(url));
}

async function listedPage(search = ""): Promise<NonNullable<ListBody["data"]>> {
  const response = await listResidentsAt(search);
  const body = (await response.json()) as ListBody;

  expect(response.status, JSON.stringify(body.error)).toBe(200);

  return body.data!;
}

/** The resident codes on one page, in the order the page holds them. */
async function codesOn(search = ""): Promise<string[]> {
  const page = await listedPage(search);

  return page.residents.map((resident) => resident.residentCode);
}

/**
 * A resident written straight to the table.
 *
 * Direct rather than through `POST /api/residents`, deliberately: this suite
 * is about the read, and registering through the write route would make every
 * fixture depend on the barangay the actor happens to be scoped to — which is
 * exactly the thing being varied here. `tests/integration/resident-registration.test.ts`
 * is where the write is the subject.
 */
type Fixture = {
  code: string;
  firstName: string;
  lastName: string;
  dateOfBirth: string;
  sex?: "MALE" | "FEMALE";
  barangayId: string;
  municipalityId: string;
  status?: "ACTIVE" | "ARCHIVED";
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
      sex: fixture.sex ?? "FEMALE",
      civilStatus: "SINGLE" as const,
      normalizedName: normalizeResidentName({
        firstName: fixture.firstName,
        middleName: null,
        lastName: fixture.lastName,
        suffix: null,
      }),
      normalizedPhone: null,
      status: fixture.status ?? ("ACTIVE" as const),
      deletedAt: fixture.deleted === true ? new Date() : null,
    })),
  );
}

/**
 * San Roque's roster, written so that every ordering the tests ask for has a
 * different answer from every other.
 *
 * The surnames, the dates of birth and the barangays each disagree with the
 * others about who comes first, which is what makes "sorted by X" a claim a
 * test can fail. Two residents share the surname `Reyes` so the id tiebreak
 * has something to break.
 */
const SAN_ROQUE_ROSTER = (): Fixture[] => [
  { code: "RES-000001", firstName: "Ana", lastName: "Villanueva", dateOfBirth: "1998-03-02", sex: "FEMALE", barangayId: barangayOne, municipalityId: sanRoqueId },
  { code: "RES-000002", firstName: "Ben", lastName: "Cruz", dateOfBirth: "1960-11-30", sex: "MALE", barangayId: poblacion, municipalityId: sanRoqueId },
  { code: "RES-000003", firstName: "Cita", lastName: "Reyes", dateOfBirth: "2015-07-19", sex: "FEMALE", barangayId: barangayOne, municipalityId: sanRoqueId },
  { code: "RES-000004", firstName: "Dino", lastName: "Reyes", dateOfBirth: "1975-01-05", sex: "MALE", barangayId: poblacion, municipalityId: sanRoqueId },
  { code: "RES-000005", firstName: "Elsa", lastName: "Alonzo", dateOfBirth: "1940-06-14", sex: "FEMALE", barangayId: barangayOne, municipalityId: sanRoqueId },
  { code: "RES-000006", firstName: "Fidel", lastName: "Mendoza", dateOfBirth: "2003-09-23", sex: "MALE", barangayId: poblacion, municipalityId: sanRoqueId },
  { code: "RES-000007", firstName: "Gina", lastName: "Bautista", dateOfBirth: "1988-12-01", sex: "FEMALE", barangayId: barangayOne, municipalityId: sanRoqueId },
];

/** The whole roster in surname order, which is the registry's default (§83). */
const BY_SURNAME = [
  "RES-000005", // Alonzo
  "RES-000007", // Bautista
  "RES-000002", // Cruz
  "RES-000006", // Mendoza
  "RES-000003", // Reyes, Cita
  "RES-000004", // Reyes, Dino
  "RES-000001", // Villanueva
];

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

  await Promise.all([capability(sanRoqueId, true), capability(exampleCityId, true)]);
  await writeResidents(SAN_ROQUE_ROSTER());
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

describe("one page of residents, and the total the query matched (§50, §82)", () => {
  it("answers the window it was asked for and echoes back the one it used", async () => {
    await asMunicipalEmployee();

    const page = await listedPage("?limit=3&offset=3");

    expect(page.residents).toHaveLength(3);
    // The total is the whole matched set, not the page: it is what tells a
    // reader there is more, and what the pagination control counts against.
    expect(page.total).toBe(7);
    expect(page).toMatchObject({ limit: 3, offset: 3 });
  });

  it("carries §50's columns, with §40's age and classification derived per request", async () => {
    await asMunicipalEmployee();

    const page = await listedPage("?limit=1&sort=name");
    const [oldest] = page.residents;

    // Elsa Alonzo, born 1940: first alphabetically and a senior citizen under
    // §40's default thresholds. The age is asserted as a range rather than a
    // number, so the case does not expire on a birthday (#75).
    expect(oldest).toMatchObject({
      residentCode: "RES-000005",
      firstName: "Elsa",
      lastName: "Alonzo",
      dateOfBirth: "1940-06-14",
      sex: "FEMALE",
      barangayName: "Barangay 1",
      status: "ACTIVE",
    });
    expect(oldest!.classification.ageGroup).toBe("SENIOR");
    expect(oldest!.classification.isSenior).toBe(true);
    expect(oldest!.classification.isMinor).toBe(false);
    expect(oldest!.classification.age).toBeGreaterThan(60);
    // The day the reading was taken on travels with it, so a page rendered
    // across midnight is distinguishable from a fresh one (ADR-0020).
    expect(oldest!.classification.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("classifies every row on one page against the same day", async () => {
    await asMunicipalEmployee();

    const page = await listedPage("?limit=100");
    const days = new Set(page.residents.map((resident) => resident.classification.asOf));

    // One basis per request, applied to the page (#75, ADR-0020). Two days in
    // one table would mean the thresholds were resolved per row.
    expect(days.size).toBe(1);
    expect(page.residents).toHaveLength(7);
  });

  it("carries no contact detail and no normalized column (§73, ADR-0007)", async () => {
    await asBarangayOneEmployee();

    const page = await listedPage();

    for (const resident of page.residents) {
      expect(Object.keys(resident)).not.toContain("mobileNumber");
      expect(Object.keys(resident)).not.toContain("email");
      expect(Object.keys(resident)).not.toContain("normalizedName");
      expect(Object.keys(resident)).not.toContain("municipalityId");
    }
  });

  it("leaves §47's soft-deleted rows out, as reading one by id does", async () => {
    await writeResidents([
      {
        code: "RES-000900",
        firstName: "Removed",
        lastName: "Aaaa",
        dateOfBirth: "1980-01-01",
        barangayId: barangayOne,
        municipalityId: sanRoqueId,
        status: "ARCHIVED",
        deleted: true,
      },
    ]);
    await asMunicipalEmployee();

    const page = await listedPage("?limit=100");

    expect(page.total).toBe(7);
    expect(page.residents.map((resident) => resident.residentCode)).not.toContain(
      "RES-000900",
    );
  });
});

describe("an unusable parameter (§77, CODING_STANDARDS 2.1)", () => {
  it("yields the first page rather than an error", async () => {
    await asMunicipalEmployee();

    const page = await listedPage(
      "?limit=nonsense&offset=backwards&sort=sideways&direction=up",
    );

    expect(page).toMatchObject({
      limit: DEFAULT_RESIDENT_PAGE_SIZE,
      offset: 0,
      total: 7,
    });
    expect(page.residents.map((resident) => resident.residentCode)).toEqual(BY_SURNAME);
  });

  it("enforces §82's ceiling in the contract", async () => {
    await asMunicipalEmployee();

    // A page size this endpoint does not serve is answered with the ordinary
    // page, and `limit` on the payload says so.
    expect((await listedPage("?limit=5000")).limit).toBe(DEFAULT_RESIDENT_PAGE_SIZE);
  });

  it("enforces §82's ceiling again in the repository", async () => {
    await asMunicipalEmployee();

    const resolution = await resolveRequestContext();

    if (resolution.kind !== "RESOLVED") {
      throw new Error(`the request context did not resolve: ${resolution.reason}`);
    }

    const scoped = requireScope(requireTenant(resolution.context));
    // Reached past the contract, as a later caller might: the ceiling is a
    // property of the query and not of the request, so it holds here too.
    const page = await listResidents(scoped, db, {
      limit: 5000,
      offset: 0,
      sort: "name",
      direction: "asc",
    });

    expect(page.limit).toBe(MAX_RESIDENT_PAGE_SIZE);
  });
});

describe("the window and the order are the database's (§82, CODING_STANDARDS 4.7)", () => {
  it("pages and orders in SQL rather than in memory", async () => {
    await asMunicipalEmployee();

    const statements: string[] = [];
    /*
      The driver's own entry point, which is where the SQL actually is. Read
      here rather than through a drizzle logger so that nothing about the
      production client has to change to make this observable, and so that a
      query built anywhere — including one a later refactor moves — is still
      seen.
    */
    const pool = (db as unknown as { $client: PoolLike }).$client;
    const original = pool.query.bind(pool);
    const spy = vi.spyOn(pool, "query").mockImplementation(((...args: unknown[]) => {
      const first = args[0];

      statements.push(
        typeof first === "string" ? first : String((first as { text?: string }).text),
      );

      // Through to the real driver: the claim is about the SQL that was sent,
      // and the rows still have to be the right ones.
      return original(...args);
    }) as never);

    try {
      await listedPage("?limit=2&offset=2&sort=dateOfBirth&direction=desc");
    } finally {
      spy.mockRestore();
    }

    const selectOfResidents = statements.find(
      (statement) =>
        statement.includes('from "residents"') && statement.includes('"resident_code"'),
    );

    expect(selectOfResidents, statements.join("\n")).toBeDefined();
    // The three things §50.1's diagram puts in the query, in the query.
    expect(selectOfResidents).toContain("order by");
    expect(selectOfResidents).toContain("limit");
    expect(selectOfResidents).toContain("offset");
    expect(selectOfResidents).toContain('"municipality_id"');
    // And the count is its own statement over the same predicate, rather than
    // the length of a set somebody fetched.
    expect(
      statements.some(
        (statement) =>
          statement.includes("count(") && statement.includes('from "residents"'),
      ),
    ).toBe(true);
  });
});

describe("sorting, proved by row identity across pages (§50)", () => {
  it("orders by surname, which is the registry's resting order", async () => {
    await asMunicipalEmployee();

    expect(await codesOn("?limit=100")).toEqual(BY_SURNAME);
    // Descending reverses both halves of the name — the two `Reyes` rows swap,
    // because the order is the surname *and* the first name and both flip. The
    // id tiebreak behind them does not, which is what keeps a page boundary
    // falling inside a tie from repeating or dropping a row.
    expect(await codesOn("?limit=100&sort=name&direction=desc")).toEqual([
      "RES-000001", // Villanueva
      "RES-000004", // Reyes, Dino
      "RES-000003", // Reyes, Cita
      "RES-000006", // Mendoza
      "RES-000002", // Cruz
      "RES-000007", // Bautista
      "RES-000005", // Alonzo
    ]);
  });

  it("puts the same rows on the same pages, one page at a time", async () => {
    await asMunicipalEmployee();

    // The identity claim: page N of size 1 is the Nth row of the full order.
    for (const [index, code] of BY_SURNAME.entries()) {
      expect(await codesOn(`?limit=1&offset=${index}`), `row ${index}`).toEqual([code]);
    }

    // And the pages partition the set: no row is repeated and none is lost,
    // which is what the id tiebreak buys where two residents share a surname.
    const paged = [
      ...(await codesOn("?limit=3&offset=0")),
      ...(await codesOn("?limit=3&offset=3")),
      ...(await codesOn("?limit=3&offset=6")),
    ];

    expect(paged).toEqual(BY_SURNAME);
  });

  it("orders by date of birth, oldest first and newest first", async () => {
    await asMunicipalEmployee();

    expect(await codesOn("?limit=100&sort=dateOfBirth&direction=asc")).toEqual([
      "RES-000005", // 1940
      "RES-000002", // 1960
      "RES-000004", // 1975
      "RES-000007", // 1988
      "RES-000001", // 1998
      "RES-000006", // 2003
      "RES-000003", // 2015
    ]);
    expect(await codesOn("?limit=100&sort=dateOfBirth&direction=desc")).toEqual([
      "RES-000003",
      "RES-000006",
      "RES-000001",
      "RES-000007",
      "RES-000004",
      "RES-000002",
      "RES-000005",
    ]);
  });

  it("orders by §40's derived age, which is the date of birth read backwards", async () => {
    await asMunicipalEmployee();

    // Ascending age is the youngest first, which is the *latest* date of
    // birth: the derived value has no column, and the ordering is the
    // inversion the repository applies (ADR-0020).
    const youngestFirst = await codesOn("?limit=100&sort=age&direction=asc");

    expect(youngestFirst).toEqual(
      await codesOn("?limit=100&sort=dateOfBirth&direction=desc"),
    );
    expect(youngestFirst[0]).toBe("RES-000003"); // born 2015

    const page = await listedPage("?limit=100&sort=age&direction=asc");
    const ages = page.residents.map((resident) => resident.classification.age);

    expect([...ages].sort((a, b) => a - b)).toEqual(ages);
  });

  it("orders by the barangay's name, which is the join's column", async () => {
    await asMunicipalEmployee();

    const codes = await codesOn("?limit=100&sort=barangay&direction=asc");

    // Barangay 1 before Poblacion, and within each the id tiebreak, which is
    // registration order (ADR-0003).
    expect(codes).toEqual([
      "RES-000001",
      "RES-000003",
      "RES-000005",
      "RES-000007",
      "RES-000002",
      "RES-000004",
      "RES-000006",
    ]);
  });

  it("orders by sex and by status without losing a row", async () => {
    await asMunicipalEmployee();

    for (const sort of ["sex", "status"]) {
      const codes = await codesOn(`?limit=100&sort=${sort}`);

      expect([...codes].sort(), sort).toEqual([...BY_SURNAME].sort());
    }

    expect(await codesOn("?limit=100&sort=sex&direction=asc")).toEqual([
      // `MALE` before `FEMALE`: a Postgres enum sorts by the order its values
      // were declared in, which is `resident_sex`'s own (§39). The men, then
      // the women, each in registration order behind the tiebreak.
      "RES-000002",
      "RES-000004",
      "RES-000006",
      "RES-000001",
      "RES-000003",
      "RES-000005",
      "RES-000007",
    ]);
  });
});

describe("the row set is the query's, and nothing can widen it (§52, §61, §79)", () => {
  it("gives a barangay user their own barangay and nothing else", async () => {
    await asBarangayOneEmployee();

    const page = await listedPage("?limit=100");

    expect(page.residents.map((resident) => resident.residentCode)).toEqual([
      "RES-000005",
      "RES-000007",
      "RES-000003",
      "RES-000001",
    ]);
    // The total is the total *they* match, not the municipality's: a count of
    // seven beside four rows would disclose the size of a set they cannot see.
    expect(page.total).toBe(4);
    for (const resident of page.residents) {
      expect(resident.barangayId).toBe(barangayOne);
    }
  });

  it("ignores a barangay a barangay user names, in any shape", async () => {
    const spoofedHeaders = {
      "x-mics-municipality-id": exampleCityId,
      "x-mics-barangay-id": poblacion,
    };

    for (const [label, search, inbound] of [
      ["a query parameter", `?limit=100&barangayId=${poblacion}`, {}],
      ["a spoofed header", "?limit=100", spoofedHeaders],
      ["both at once", `?limit=100&barangayId=${poblacion}&scope=MUNICIPALITY`, spoofedHeaders],
    ] as const) {
      await asBarangayOneEmployee(BARANGAY_GRANTS, inbound);

      const page = await listedPage(search);

      expect(page.total, label).toBe(4);
      for (const resident of page.residents) {
        expect(resident.barangayId, label).toBe(barangayOne);
      }
    }
  });

  it("gives a municipal reader every barangay of their own municipality", async () => {
    await asMunicipalEmployee();

    const page = await listedPage("?limit=100");
    const seen = new Set(page.residents.map((resident) => resident.barangayId));

    expect(page.total).toBe(7);
    expect(seen).toEqual(new Set([barangayOne, poblacion]));
  });

  it("never answers with another municipality's resident, however the request is shaped", async () => {
    await writeResidents([
      {
        code: "RES-000001",
        firstName: "Zeny",
        lastName: "Aaaa",
        dateOfBirth: "1970-02-02",
        barangayId: exampleCityBarangay,
        municipalityId: exampleCityId,
      },
    ]);

    for (const [label, inbound] of [
      ["nothing spoofed", {}],
      ["a spoofed municipality header", { "x-mics-municipality-id": exampleCityId }],
    ] as const) {
      await asMunicipalEmployee(inbound);

      const page = await listedPage(`?limit=100&municipalityId=${exampleCityId}`);

      expect(page.total, label).toBe(7);
      expect(
        page.residents.some((resident) => resident.firstName === "Zeny"),
        label,
      ).toBe(false);
    }

    // And the other tenant's own reader sees their one row and none of ours,
    // which is the same predicate read from the other side.
    await asExampleCityEmployee();

    const theirs = await listedPage("?limit=100");

    expect(theirs.total).toBe(1);
    expect(theirs.residents[0]!.firstName).toBe("Zeny");
  });
});

describe("who may read the registry (§21.3, §33)", () => {
  it("refuses a caller without org:resident:read", async () => {
    // The grants a barangay employee holds, minus the read.
    await asBarangayOneEmployee([CREATE, UPDATE]);

    const response = await listResidentsAt();
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(403);
    expect(body.error?.code).toBe("FORBIDDEN");
  });

  it("refuses a barangay role with no barangay assigned (CODING_STANDARDS 1.4)", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      clerkUserId: "user_2unassigned",
      barangayId: null,
    });

    // An absent scope reaches no rows, and is refused rather than silently
    // matching every one of them.
    const response = await listResidentsAt();

    expect(response.status).toBe(403);
  });

  it("refuses the endpoint when the capability is off (§33, ADR-0013)", async () => {
    await capability(sanRoqueId, false);
    await asMunicipalEmployee();

    const response = await listResidentsAt();
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(404);
    expect(body.error?.code).toBe("FEATURE_DISABLED");
  });

  it("does not let the capability stand in for the permission (CODING_STANDARDS 1.5)", async () => {
    // The flag on and the permission absent is still a refusal, and it is the
    // *permission's* refusal — which is what proves switching the capability
    // on granted nothing.
    await asBarangayOneEmployee([CREATE]);
    expect((await listResidentsAt()).status).toBe(403);

    await capability(sanRoqueId, false);
    await asBarangayOneEmployee([CREATE]);

    // Off, the same caller is refused by the same check, in §33's order: the
    // permission first, the gate second.
    const response = await listResidentsAt();
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(403);
    expect(body.error?.code).toBe("FORBIDDEN");
  });
});
