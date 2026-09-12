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
const { RESIDENT_REGISTRY_FLAG, SENIOR_MIN_AGE_SETTING, listResidents } = await import(
  "@/modules/residents"
);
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
    /** §52's barangay filter's options (#79). */
    barangays: { id: string; name: string }[];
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
  civilStatus?: "SINGLE" | "MARRIED" | "WIDOWED" | "SEPARATED" | "ANNULLED" | "DIVORCED";
  barangayId: string;
  municipalityId: string;
  status?: "ACTIVE" | "ARCHIVED" | "MERGED";
  /**
   * §44's survivor, required exactly when the status is `MERGED` (#96).
   *
   * `residents_merged_into_id_status` makes the pointer and the status one
   * fact, so a fixture cannot label a row merged without saying what absorbed
   * it — which is the constraint working: a merged record with nothing to
   * resolve to is the state that would turn an old resident code on a form
   * into a dead end.
   */
  mergedIntoId?: string;
  deleted?: boolean;
  /**
   * §52's registration and update instants, written rather than defaulted
   * (#79).
   *
   * The columns default to `now()`, which is the only value a test that never
   * names one can have — and a date-range filter is exactly the thing such a
   * test cannot check, because every row would be inside every range that
   * includes today. So the two date filters' fixtures say when they were
   * registered and last touched.
   *
   * `updatedAt` has `$onUpdate` on it, which applies to updates and not to
   * this insert, so a written value survives.
   */
  createdAt?: Date;
  updatedAt?: Date;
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
      civilStatus: fixture.civilStatus ?? ("SINGLE" as const),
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
      ...(fixture.createdAt === undefined ? {} : { createdAt: fixture.createdAt }),
      ...(fixture.updatedAt === undefined ? {} : { updatedAt: fixture.updatedAt }),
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

/**
 * One of the roster's residents by their code — what a fixture needs to point
 * a merged row at a survivor (#96).
 *
 * By code rather than by a captured id, because the roster is written fresh in
 * `beforeEach` and the codes are the stable names this file already refers to
 * its rows by.
 */
async function residentIdWithCode(code: string): Promise<string> {
  const [row] = await db
    .select({ id: residents.id })
    .from(residents)
    .where(and(eq(residents.municipalityId, sanRoqueId), eq(residents.residentCode, code)));

  return row!.id;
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
    const page = await listResidents(
      scoped,
      db,
      { limit: 5000, offset: 0, sort: "name", direction: "asc" },
      // #79's basis, which `listResidents` takes for §52's age-group filter.
      // A query that sets no age group does not read it, and the pair is §40's
      // own defaults rather than anything this case depends on.
      { thresholds: { minorMaxAge: 17, seniorMinAge: 60 }, asOf: "2026-01-15" },
    );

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

/**
 * **§52's filters, through the real handler and against real SQL** (PRD §52,
 * §61, §83; #79).
 *
 * Asserted by *row identity* rather than by counts, for the reason the sorting
 * suite gives: a count agrees under any predicate that happens to be
 * similarly selective, and only naming which residents came back proves the
 * `WHERE`.
 *
 * Three claims here are the ticket's own and are made nowhere else:
 *
 * 1. **The age group is the municipality's own arithmetic**, not §40's
 *    defaults baked into a query — asserted by moving a threshold and watching
 *    the *same* resident change which filter finds them and which
 *    classification the row carries, together (#75, #76, ADR-0020).
 * 2. **A filter cannot widen a row set.** A barangay actor's rows stay their
 *    barangay's whatever they name, and a barangay id belonging to another
 *    municipality changes nothing.
 * 3. **A filter narrows a search rather than replacing it**, which is the
 *    composition #78 and #79 have to keep between them.
 */
describe("§52's filters, applied in SQL (#79)", () => {
  it("narrows by barangay, for the reader the filter is for", async () => {
    await asMunicipalEmployee();

    // Poblacion's three, by identity: the barangay column is the evidence, and
    // so is who is *missing*.
    expect(await codesOn(`?limit=100&barangayId=${poblacion}`)).toEqual([
      "RES-000002",
      "RES-000006",
      "RES-000004",
    ]);

    const page = await listedPage(`?limit=100&barangayId=${poblacion}`);

    // The total is the filter's total, so paging over a filtered registry
    // behaves and the screen cannot describe a page of one set against the
    // count of another (§82).
    expect(page.total).toBe(3);
    for (const resident of page.residents) {
      expect(resident.barangayId).toBe(poblacion);
    }
  });

  it("narrows by sex and by civil status", async () => {
    await writeResidents([
      {
        code: "RES-000010",
        firstName: "Nita",
        lastName: "Zulueta",
        dateOfBirth: "1970-05-05",
        sex: "FEMALE",
        civilStatus: "WIDOWED",
        barangayId: poblacion,
        municipalityId: sanRoqueId,
      },
    ]);
    await asMunicipalEmployee();

    expect(await codesOn("?limit=100&sex=MALE")).toEqual([
      "RES-000002",
      "RES-000006",
      "RES-000004",
    ]);
    expect(await codesOn("?limit=100&civilStatus=WIDOWED")).toEqual(["RES-000010"]);
    // And they compose, as further conditions of one `WHERE` rather than as
    // alternatives.
    expect(await codesOn("?limit=100&sex=MALE&civilStatus=WIDOWED")).toEqual([]);
  });

  it("narrows by §40's age group, as a range of dates of birth", async () => {
    await asMunicipalEmployee();

    // Under §40's defaults — 17 and 60, which the seeded platform rows hold.
    // Cita Reyes was born in 2015 and is the only minor; Elsa Alonzo (1940)
    // and Ben Cruz (1960) are the senior citizens.
    expect(await codesOn("?limit=100&ageGroup=MINOR")).toEqual(["RES-000003"]);
    expect(await codesOn("?limit=100&ageGroup=SENIOR")).toEqual([
      "RES-000005",
      "RES-000002",
    ]);
    expect(await codesOn("?limit=100&ageGroup=ADULT")).toEqual([
      "RES-000007",
      "RES-000006",
      "RES-000004",
      "RES-000001",
    ]);

    // The three groups partition the registry: nobody is in two and nobody is
    // in none, which is the property an off-by-one in the boundary dates
    // breaks (#75).
    const grouped = await Promise.all(
      (["MINOR", "ADULT", "SENIOR"] as const).map((group) =>
        codesOn(`?limit=100&ageGroup=${group}`),
      ),
    );

    expect(new Set(grouped.flat())).toEqual(new Set(BY_SURNAME));
    expect(grouped.flat()).toHaveLength(BY_SURNAME.length);
  });

  it("agrees with the classification on the row, under this municipality's own thresholds", async () => {
    await asMunicipalEmployee();

    // **The ticket's central claim.** Every row a group filter answers with
    // carries that group in its own `classification`, and the classification
    // was derived by the same basis the filter was translated from
    // (ADR-0020).
    for (const ageGroup of ["MINOR", "ADULT", "SENIOR"] as const) {
      const page = await listedPage(`?limit=100&ageGroup=${ageGroup}`);

      expect(page.residents.length, ageGroup).toBeGreaterThan(0);
      for (const resident of page.residents) {
        expect(resident.classification.ageGroup, resident.residentCode).toBe(ageGroup);
      }
    }
  });

  it("moves with the threshold an administrator configured (#76)", async () => {
    // San Roque calls everybody 40 and over a senior citizen. Dino Reyes
    // (born 1975) is in his fifties, so he is an adult under §40's default 60
    // and a senior citizen under this.
    await db.insert(systemSettings).values({
      municipalityId: sanRoqueId,
      key: SENIOR_MIN_AGE_SETTING,
      value: 40,
    });
    await asMunicipalEmployee();

    const seniors = await codesOn("?limit=100&ageGroup=SENIOR");

    expect(seniors).toContain("RES-000004");
    expect(await codesOn("?limit=100&ageGroup=ADULT")).not.toContain("RES-000004");

    // And the row says so too. One basis for the filter and for the label, so
    // a page cannot show an adult among the senior citizens it was asked for.
    const page = await listedPage("?limit=100&ageGroup=SENIOR");

    for (const resident of page.residents) {
      expect(resident.classification.ageGroup, resident.residentCode).toBe("SENIOR");
    }

    // The other municipality is untouched: the thresholds are per tenant, and
    // so is the range the filter was built from (§40, ADR-0021).
    await writeResidents([
      {
        code: "RES-000001",
        firstName: "Zeny",
        lastName: "Aaaa",
        dateOfBirth: "1975-01-05",
        barangayId: exampleCityBarangay,
        municipalityId: exampleCityId,
      },
    ]);
    await asExampleCityEmployee();

    expect(await codesOn("?limit=100&ageGroup=SENIOR")).toEqual([]);
    expect(await codesOn("?limit=100&ageGroup=ADULT")).toEqual(["RES-000001"]);
  });

  it("narrows by registration date, both ends inclusive and either end alone", async () => {
    await writeResidents([
      {
        code: "RES-000020",
        firstName: "Early",
        lastName: "Zzza",
        dateOfBirth: "1990-01-01",
        barangayId: poblacion,
        municipalityId: sanRoqueId,
        // 31 March 2026 at 23:30 in Manila, which is the case an inclusive
        // upper bound written as `<=` that day's midnight would drop.
        createdAt: new Date("2026-03-31T15:30:00.000Z"),
      },
      {
        code: "RES-000021",
        firstName: "Later",
        lastName: "Zzzb",
        dateOfBirth: "1990-01-01",
        barangayId: poblacion,
        municipalityId: sanRoqueId,
        // 1 April 2026, 00:30 in Manila — the next quarter by a half hour.
        createdAt: new Date("2026-03-31T16:30:00.000Z"),
      },
    ]);
    await asMunicipalEmployee();

    const quarter = "?limit=100&registeredFrom=2026-01-01&registeredTo=2026-03-31";

    expect(await codesOn(quarter)).toEqual(["RES-000020"]);
    // April catches the second and not the first, which is the same boundary
    // read from the other side. Bounded at both ends rather than left open,
    // because the rest of the roster is registered at `now()` and an open
    // upper end would collect all of it.
    expect(
      await codesOn("?limit=100&registeredFrom=2026-04-01&registeredTo=2026-04-30"),
    ).toEqual(["RES-000021"]);
    // An open end is a legitimate range: everything up to the close of the
    // quarter, which here is the first of the two and none of the roster the
    // suite seeds with `now()`.
    expect(await codesOn("?limit=100&registeredTo=2026-03-31")).toEqual(["RES-000020"]);
  });

  it("narrows by update date, against the column that records it", async () => {
    await writeResidents([
      {
        code: "RES-000030",
        firstName: "Touched",
        lastName: "Zzzc",
        dateOfBirth: "1990-01-01",
        barangayId: poblacion,
        municipalityId: sanRoqueId,
        createdAt: new Date("2020-01-01T00:00:00.000Z"),
        updatedAt: new Date("2026-02-10T02:00:00.000Z"),
      },
    ]);
    await asMunicipalEmployee();

    expect(
      await codesOn("?limit=100&updatedFrom=2026-02-01&updatedTo=2026-02-28"),
    ).toEqual(["RES-000030"]);
    // The two ranges are over different columns, so a row registered years
    // before it was last edited is found by one and not the other — which is
    // §53's "recently modified" as distinct from "recently registered".
    expect(
      await codesOn("?limit=100&registeredFrom=2026-02-01&registeredTo=2026-02-28"),
    ).toEqual([]);
  });

  it("answers a range written backwards with no rows rather than swapping it", async () => {
    await asMunicipalEmployee();

    const page = await listedPage(
      "?limit=100&registeredFrom=2026-03-31&registeredTo=2026-01-01",
    );

    expect(page.residents).toEqual([]);
    expect(page.total).toBe(0);
  });

  it("narrows by §47's lifecycle, which is what decides whether the archived are in the answer", async () => {
    await writeResidents([
      {
        code: "RES-000040",
        firstName: "Archived",
        lastName: "Zzzd",
        dateOfBirth: "1990-01-01",
        barangayId: poblacion,
        municipalityId: sanRoqueId,
        // §47 writes the status and the soft-delete columns together
        // (CODING_STANDARDS 4.5), which is what Phase 7's archive operation
        // will do.
        status: "ARCHIVED",
        deleted: true,
      },
    ]);
    await asMunicipalEmployee();

    // Unfiltered is the registry in circulation, exactly as it was before this
    // ticket: the archived record is not in it.
    expect(await codesOn("?limit=100")).toEqual(BY_SURNAME);
    expect(await codesOn("?limit=100&status=ACTIVE")).toEqual(BY_SURNAME);
    // And asking for the archived answers with them — the one filter that
    // reaches past `deleted_at`, because §47's archived record *is* the
    // soft-deleted one.
    expect(await codesOn("?limit=100&status=ARCHIVED")).toEqual(["RES-000040"]);
  });

  /**
   * **§44's merged records, out of every answer** (#91, PRD §44, §47, §52).
   *
   * The archived case above is the one `deleted_at is null` already covered.
   * This is the one it did not: a merged record is *not* soft-deleted — §44's
   * controlled merge keeps the absorbed row whole and traceable rather than
   * removing it from circulation the way §47 does — so `deleted_at is null` is
   * true for it and every read in the module counted, listed and searched it
   * under a name a duplicate review had already resolved into another record.
   *
   * Asserted across all four ways in which the registry answers, because they
   * are four predicates and not one view: the default read, §52's two lifecycle
   * filters, and §51's search. The `total` is asserted beside the rows for the
   * same reason — it is its own statement over the same `where`, and a page
   * whose rows excluded a merged record while its count included it would read
   * as "showing 1–7 of 8" with nothing on the next page.
   *
   * Nothing writes this status yet (#96 is the merge), which is the point of
   * landing the exclusion first: it is the ripple, taken deliberately and ahead
   * of the feature that produces it.
   */
  it("excludes §44's merged records from every answer, including the total", async () => {
    await writeResidents([
      {
        code: "RES-000041",
        firstName: "Merged",
        lastName: "Zzze",
        dateOfBirth: "1990-01-01",
        barangayId: poblacion,
        municipalityId: sanRoqueId,
        /*
          Merged and *not* deleted, which is the whole case: written the way
          §44's merge will write it, so the fixture is the row the predicate has
          to exclude rather than one a soft-delete would have excluded anyway.
        */
        status: "MERGED",
        /*
          Pointing at a resident who is still in circulation, because since #96
          a merged row cannot exist without one: `merged_into_id` and the
          status are held together by a check constraint, and the survivor is
          what makes the withdrawn record's id still resolve (ADR-0006). The
          column takes no part in any predicate below — this case is about the
          status — but the row has to be one the table can hold.
        */
        mergedIntoId: await residentIdWithCode(BY_SURNAME[0]!),
      },
    ]);
    await asMunicipalEmployee();

    const unfiltered = await listedPage("?limit=100");

    expect(unfiltered.residents.map((row) => row.residentCode)).toEqual(BY_SURNAME);
    expect(unfiltered.total).toBe(BY_SURNAME.length);

    expect(await codesOn("?limit=100&status=ACTIVE")).toEqual(BY_SURNAME);
    // Not through the archived filter either — the one predicate that reaches
    // past `deleted_at` reaches past it for §47's archived records, not for a
    // second state that happens to share their invisibility.
    expect(await codesOn("?limit=100&status=ARCHIVED")).toEqual([]);
    // And §51's search does not find it, because the term narrows the same
    // predicate rather than replacing it.
    expect(await codesOn("?limit=100&q=Merged")).toEqual([]);
  });

  it("resets nothing and loses nothing when the window moves over a filtered set", async () => {
    await asMunicipalEmployee();

    // Page by page over the adults, which is the property `LIMIT`/`OFFSET`
    // over a filtered set has to have: the pages partition the matched rows
    // rather than repeating one and dropping another.
    const adults = "?limit=2&ageGroup=ADULT&sort=name&direction=asc";

    expect(await codesOn(adults)).toEqual(["RES-000007", "RES-000006"]);
    expect(await codesOn(`${adults}&offset=2`)).toEqual(["RES-000004", "RES-000001"]);
    expect(await codesOn(`${adults}&offset=4`)).toEqual([]);
    expect((await listedPage(`${adults}&offset=2`)).total).toBe(4);
  });

  it("narrows a search rather than replacing it (#78, #79)", async () => {
    await asMunicipalEmployee();

    // Both `Reyes` rows match the term; one is the minor and one is the adult,
    // so the filter picks between residents the search already found.
    expect(await codesOn("?limit=100&q=Reyes")).toEqual(["RES-000003", "RES-000004"]);
    expect(await codesOn("?limit=100&q=Reyes&ageGroup=MINOR")).toEqual(["RES-000003"]);
    expect(await codesOn("?limit=100&q=Reyes&barangayId=" + poblacion)).toEqual([
      "RES-000004",
    ]);
    // A filter that excludes everything the term matched is an empty answer
    // rather than the unfiltered search.
    expect(await codesOn("?limit=100&q=Reyes&sex=FEMALE&ageGroup=ADULT")).toEqual([]);
  });

  it("applies every filter in SQL rather than over a fetched set (CODING_STANDARDS 4.7)", async () => {
    await asMunicipalEmployee();

    const statements: string[] = [];
    const pool = (db as unknown as { $client: PoolLike }).$client;
    const original = pool.query.bind(pool);
    const spy = vi.spyOn(pool, "query").mockImplementation(((...args: unknown[]) => {
      const first = args[0];

      statements.push(
        typeof first === "string" ? first : String((first as { text?: string }).text),
      );

      return original(...args);
    }) as never);

    try {
      await listedPage(
        `?limit=100&barangayId=${poblacion}&ageGroup=ADULT&sex=MALE` +
          "&civilStatus=SINGLE&registeredFrom=2020-01-01&registeredTo=2030-12-31" +
          "&updatedFrom=2020-01-01&updatedTo=2030-12-31&status=ACTIVE",
      );
    } finally {
      spy.mockRestore();
    }

    const selectOfResidents = statements.find(
      (statement) =>
        statement.includes('from "residents"') && statement.includes('"resident_code"'),
    );

    expect(selectOfResidents, statements.join("\n")).toBeDefined();
    // Every filter as a predicate on its own column, and the columns bare on
    // the left of each comparison — which is what keeps §83's composite
    // indexes usable and is the shape #80 measures.
    for (const fragment of [
      '"barangay_id" =',
      '"date_of_birth" >=',
      '"date_of_birth" <=',
      '"sex" =',
      '"civil_status" =',
      '"created_at" >=',
      '"created_at" <',
      '"updated_at" >=',
      '"updated_at" <',
      '"status" =',
    ]) {
      expect(selectOfResidents, fragment).toContain(fragment);
    }

    // No function applied to a filtered column, which is the one shape that
    // cannot be index-backed: the age group is a range over `date_of_birth`
    // and the dates are compared against bound instants (§83, #80).
    expect(selectOfResidents).not.toContain("date(");
    expect(selectOfResidents).not.toContain("date_trunc");

    // And the count is over the same predicate, so the total is the filtered
    // total.
    const countOfResidents = statements.find(
      (statement) => statement.includes("count(") && statement.includes('from "residents"'),
    );

    expect(countOfResidents).toContain('"barangay_id" =');
  });
});

/**
 * §52's "barangay users are automatically restricted to their barangay", from
 * the filter's side (#79).
 *
 * The counterpart of the scope suite above: that one proved nothing in the
 * *request* could widen a barangay actor's rows when there was no barangay
 * field at all. There is one now, and it is a filter — so the claim has to be
 * made again against the field that exists.
 */
describe("§52's barangay filter cannot widen a row set (§52, §61, §79)", () => {
  it("leaves a barangay actor's rows their own, whatever barangay they name", async () => {
    for (const [label, barangayId] of [
      ["another barangay of their own municipality", () => poblacion],
      ["a barangay of another municipality", () => exampleCityBarangay],
      ["a barangay that does not exist", () => "0192f0e1-4c2a-7f3b-8a11-0000000000ff"],
    ] as const) {
      await asBarangayOneEmployee();

      const page = await listedPage(`?limit=100&barangayId=${barangayId()}`);

      // Their own barangay's four, and not an empty page: a barangay employee
      // who follows a colleague's shared link must see their own residents
      // rather than a blank screen they would read as a fault.
      expect(page.total, label).toBe(4);
      for (const resident of page.residents) {
        expect(resident.barangayId, label).toBe(barangayOne);
      }
    }
  });

  it("answers a municipal reader naming another municipality's barangay with nothing", async () => {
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
    await asMunicipalEmployee();

    // No rows rather than the other tenant's, and no rows rather than their
    // own municipality's: the tenant predicate came first, so the filter
    // narrows to an intersection that is empty (§15, §80). Nothing here
    // confirms that the barangay exists anywhere.
    const page = await listedPage(`?limit=100&barangayId=${exampleCityBarangay}`);

    expect(page.residents).toEqual([]);
    expect(page.total).toBe(0);
  });
});

/**
 * The values §52's barangay selector is allowed to take, as the registry
 * answers them (#79).
 *
 * On the list's own payload rather than read from §55's roster route, because
 * §21.3 grants §78's municipal employee no `org:barangay:read` — see
 * `ResidentListPayload.barangays`. So this is where "offering their own
 * municipality's barangays" is a claim that can be failed.
 */
describe("§52's barangay filter's options (#79)", () => {
  it("gives a municipality-wide reader their own municipality's barangays, and no other's", async () => {
    await asMunicipalEmployee();

    const page = await listedPage();
    const [ours, theirs] = await Promise.all([
      db.select({ id: barangays.id }).from(barangays).where(eq(barangays.municipalityId, sanRoqueId)),
      db.select({ id: barangays.id }).from(barangays).where(eq(barangays.municipalityId, exampleCityId)),
    ]);

    expect(page.barangays.length).toBeGreaterThan(1);
    expect(new Set(page.barangays.map((barangay) => barangay.id))).toEqual(
      new Set(ours.map((barangay) => barangay.id)),
    );
    for (const barangay of theirs) {
      expect(page.barangays.map((option) => option.id)).not.toContain(barangay.id);
    }
    // An id and a name and nothing else: §55's roster carries a PSGC code, a
    // status, an address and contact details, and a selector needs none of
    // them (§73).
    for (const barangay of page.barangays) {
      expect(Object.keys(barangay).sort()).toEqual(["id", "name"]);
    }
  });

  it("gives a barangay actor none, which is why they are offered no selector", async () => {
    await asBarangayOneEmployee();

    // Every row they can reach is in their barangay already. Not their own
    // barangay alone — nothing at all, because there is no choice to make
    // (§52, §61).
    expect((await listedPage()).barangays).toEqual([]);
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
