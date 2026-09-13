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
 * Ticket #118 end to end (PRD §21.3, §22.1, §33, §44, §47, §48, §52, §55, §61,
 * §62, §80): §48's coverage figure and its distribution, through the real route
 * handlers over real rows.
 *
 * It runs against the local Postgres, so §62's pipeline, the §21.3 permission,
 * the §22.1 scope, the §33 gate and the error contract (§85) are the production
 * ones. Clerk is the one thing faked, at the SDK boundary (§16.1), in the shape
 * `tests/integration/dashboard-metrics.test.ts` uses — and the gating claims
 * that file already makes about `/api/dashboard/total-residents` are made here
 * about the two new endpoints rather than assumed from the shared authorizer.
 *
 * Six claims, each an acceptance criterion stated where only a database can
 * settle it:
 *
 * 1. **An inactive barangay is not coverage.** The seed deactivates one unit
 *    per municipality (§47), so a count that read the roster rather than the
 *    status answers one too many.
 * 2. **Every barangay is charted, including the one at zero.** The seed's
 *    San Isidro is given no residents at all, which is the row a
 *    `GROUP BY residents.barangay_id` would omit — and the row a consolidator
 *    is looking for.
 * 3. **The entries sum to the total-residents figure.** Asserted against
 *    `GET /api/dashboard/total-residents`'s own answer for the same caller
 *    rather than against a number written here, which would be a third opinion
 *    that could agree with neither. The fixture puts residents in the
 *    *inactive* barangay too, so a distribution that excluded it — as the
 *    coverage figure rightly does — would fail this.
 * 4. **An entry's link opens a list whose total is the entry's figure.** The
 *    address is the pure mapping module's own output, its query string handed
 *    to `GET /api/residents` unchanged.
 * 5. **Both aggregates are computed under the caller's scope**, and nothing in
 *    the request can widen either: a barangay employee's coverage is their own
 *    unit and their distribution has one entry, however the URL and the
 *    `x-mics-*` headers are shaped (§80).
 * 6. **Another municipality's is unreachable**, and the capability decides
 *    whether either endpoint exists while granting nothing (§33,
 *    CODING_STANDARDS 1.5).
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
const { RESIDENT_REGISTRY_FLAG } = await import("@/modules/residents");
const { normalizeResidentName } = await import("@/modules/residents/normalization");
const { barangayResidentsHref } = await import("@/app/dashboard/metric-links");
const { GET: ACTIVE_BARANGAYS } = await import(
  "@/app/api/dashboard/active-barangays/route"
);
const { GET: BY_BARANGAY } = await import(
  "@/app/api/dashboard/residents-by-barangay/route"
);
const { GET: TOTAL_RESIDENTS } = await import(
  "@/app/api/dashboard/total-residents/route"
);
const { GET: LIST_RESIDENTS } = await import("@/app/api/residents/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "9a1c5f30-2b77-4d21-9f0e-6c5d1b2e3a44";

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

const COVERAGE_PATH = "/api/dashboard/active-barangays";
const DISTRIBUTION_PATH = "/api/dashboard/residents-by-barangay";
const TOTAL_PATH = "/api/dashboard/total-residents";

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

type CountBody = ErrorBody & { data?: { total: number } };

type DistributionBody = ErrorBody & {
  data?: { entries: { barangayId: string; name: string; total: number }[] };
};

type ListBody = ErrorBody & { data?: { total: number } };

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

  beginRequest(options.host, COVERAGE_PATH, options.inbound);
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

const readCoverage = async (search = "") =>
  ACTIVE_BARANGAYS(new Request(await urlFor(COVERAGE_PATH, search)));

const readDistribution = async (search = "") =>
  BY_BARANGAY(new Request(await urlFor(DISTRIBUTION_PATH, search)));

async function coverage(search = ""): Promise<number> {
  const response = await readCoverage(search);
  const body = (await response.json()) as CountBody;

  expect(response.status, JSON.stringify(body.error)).toBe(200);

  return body.data!.total;
}

async function distribution(
  search = "",
): Promise<{ barangayId: string; name: string; total: number }[]> {
  const response = await readDistribution(search);
  const body = (await response.json()) as DistributionBody;

  expect(response.status, JSON.stringify(body.error)).toBe(200);

  return body.data!.entries;
}

/** §48's total-residents figure for the same caller — what the entries sum to. */
async function totalResidents(): Promise<number> {
  const response = await TOTAL_RESIDENTS(new Request(await urlFor(TOTAL_PATH)));
  const body = (await response.json()) as CountBody;

  expect(response.status, JSON.stringify(body.error)).toBe(200);

  return body.data!.total;
}

/**
 * §50's list total *at the address an entry links to* — the entry's own link,
 * not a query string written here. Its search is lifted off the produced href
 * and handed to the route handler unchanged, so this fails if the mapping and
 * the aggregate ever disagree about which residents an entry means.
 */
async function listTotalAtEntryLink(barangayId: string): Promise<number> {
  const href = new URL(barangayResidentsHref(barangayId), `http://${SAN_ROQUE_HOST}`);

  expect(href.pathname).toBe("/residents");

  const response = await LIST_RESIDENTS(
    new Request(await urlFor("/api/residents", href.search)),
  );
  const body = (await response.json()) as ListBody;

  expect(response.status, JSON.stringify(body.error)).toBe(200);

  return body.data!.total;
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
 * The population the figures are taken over.
 *
 * Written so that no two of the answers under test are the same number, and so
 * that each of §118's distinctions has a row that turns on it:
 *
 * - **San Isidro is given nobody at all**, which is the entry a
 *   `GROUP BY residents.barangay_id` drops.
 * - **Bagong Silang is the seed's `INACTIVE` unit and is given a resident**
 *   (§47 keeps the ones already attributed to it), so a distribution that
 *   filtered by status would stop summing to the total-residents figure — while
 *   the coverage figure, which rightly does filter by it, is unaffected.
 * - Three of San Roque's rows are out of circulation and one is soft-deleted,
 *   so an entry that forgot §47 or §44 is visibly larger than the list its link
 *   opens.
 */
async function writePopulation(): Promise<void> {
  await writeResidents([
    // Barangay 1: three in circulation.
    { code: "RES-000001", firstName: "Ana", lastName: "Villanueva", barangayId: barangayOne, municipalityId: sanRoqueId },
    { code: "RES-000002", firstName: "Ben", lastName: "Cruz", barangayId: barangayOne, municipalityId: sanRoqueId },
    { code: "RES-000003", firstName: "Cita", lastName: "Reyes", barangayId: barangayOne, municipalityId: sanRoqueId },
    // Poblacion: two in circulation.
    { code: "RES-000004", firstName: "Dino", lastName: "Reyes", barangayId: poblacion, municipalityId: sanRoqueId },
    { code: "RES-000005", firstName: "Elsa", lastName: "Alonzo", barangayId: poblacion, municipalityId: sanRoqueId },
    // §47's archived record, which *is* the soft-deleted one, in Barangay 1.
    { code: "RES-000006", firstName: "Fidel", lastName: "Mendoza", barangayId: barangayOne, municipalityId: sanRoqueId, status: "ARCHIVED", deleted: true },
    // A soft-deleted row that is still `ACTIVE` — the repair state the
    // lifecycle predicate's `deleted_at is null` half exists for.
    { code: "RES-000007", firstName: "Gina", lastName: "Bautista", barangayId: poblacion, municipalityId: sanRoqueId, deleted: true },
    // The deactivated barangay's one resident: §47 leaves them exactly where
    // they are, so they are the register's even though their unit is not
    // coverage.
    { code: "RES-000009", firstName: "Jun", lastName: "Delos Santos", barangayId: bagongSilang, municipalityId: sanRoqueId },
  ]);

  // §44's merged record, pointing at the survivor that absorbed it.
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

  // Example City, so the other tenant's figures are different numbers.
  await writeResidents([
    { code: "RES-000001", firstName: "Iris", lastName: "Santos", barangayId: exampleCityBarangay, municipalityId: exampleCityId },
  ]);
}

/** What the fixtures above add up to, per scope. */
const SAN_ROQUE_IN_CIRCULATION = 6;
const BARANGAY_ONE_IN_CIRCULATION = 3;

/**
 * The seed writes four barangays per municipality and deactivates exactly one
 * of them (`DEMO_BARANGAYS`), so a count of the roster and a count of the
 * coverage are different numbers — which is what makes the first claim below
 * falsifiable rather than true by coincidence.
 *
 * The roster size is the seed's own constant, so a fifth demo barangay moves
 * both of these rather than failing here as an off-by-one nobody can place.
 */
const SAN_ROQUE_BARANGAYS = DEMO_BARANGAY_COUNT;
const SAN_ROQUE_ACTIVE_BARANGAYS = DEMO_BARANGAY_COUNT - 1;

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

describe("an inactive barangay is not coverage (§47, §48, §55)", () => {
  it("counts the active barangays and not the roster", async () => {
    await asMunicipalEmployee();

    // Four rows, one of them deactivated. A count with no status test answers
    // four, and the assertion below is what tells the two apart.
    expect(SAN_ROQUE_ACTIVE_BARANGAYS).toBeLessThan(SAN_ROQUE_BARANGAYS);
    expect(await coverage()).toBe(SAN_ROQUE_ACTIVE_BARANGAYS);
  });

  it("drops a barangay from the figure the moment it is deactivated", async () => {
    await asMunicipalEmployee();
    expect(await coverage()).toBe(SAN_ROQUE_ACTIVE_BARANGAYS);

    // §55's status is what the figure reads, so a merged or renamed unit stops
    // being coverage without anything else changing.
    await db
      .update(barangays)
      .set({ status: "INACTIVE" })
      .where(eq(barangays.id, sanIsidro));

    await asMunicipalEmployee();
    expect(await coverage()).toBe(SAN_ROQUE_ACTIVE_BARANGAYS - 1);
  });

  it("counts no other municipality's barangays", async () => {
    // Both tenants have the same four names — which is the seed's whole point
    // (§60) — so a coverage figure with no tenant predicate would answer with a
    // multiple of three rather than three.
    await asMunicipalEmployee();
    expect(await coverage()).toBe(SAN_ROQUE_ACTIVE_BARANGAYS);

    await asExampleCityEmployee();
    expect(await coverage()).toBe(SAN_ROQUE_ACTIVE_BARANGAYS);
  });
});

describe("every barangay is charted, including the ones at zero (§48)", () => {
  it("lists one entry per barangay of the municipality", async () => {
    await asMunicipalEmployee();

    const entries = await distribution();

    expect(entries).toHaveLength(SAN_ROQUE_BARANGAYS);
    expect(entries.map((entry) => entry.name).sort()).toEqual(
      ["Bagong Silang", "Barangay 1", "Poblacion", "San Isidro"].sort(),
    );
  });

  it("keeps the barangay that has registered nobody, at zero", async () => {
    await asMunicipalEmployee();

    const entries = await distribution();
    const empty = entries.find((entry) => entry.barangayId === sanIsidro);

    // The claim a `GROUP BY residents.barangay_id` cannot make: the unit that
    // has registered nobody is *present*, at zero, rather than absent.
    expect(empty).toBeDefined();
    expect(empty!.total).toBe(0);
  });

  it("keeps the deactivated barangay's residents, unlike the coverage figure", async () => {
    await asMunicipalEmployee();

    const entries = await distribution();
    const inactive = entries.find((entry) => entry.barangayId === bagongSilang);

    // §47 leaves a deactivated unit's records attributed to it. Excluding the
    // unit here would drop a real person from the chart while the
    // total-residents figure went on counting them — which the sum below is
    // what catches.
    expect(inactive!.total).toBe(1);
  });

  it("reads largest first, with a total order behind it", async () => {
    await asMunicipalEmployee();

    const entries = await distribution();
    const totals = entries.map((entry) => entry.total);

    expect(totals).toEqual([...totals].sort((a, b) => b - a));
    // The two barangays at the bottom are tied at zero and one; the tiebreak is
    // the name, so two loads of the same page cannot swap them.
    expect(entries[0]!.barangayId).toBe(barangayOne);
  });

  it("excludes archived, merged and soft-deleted residents from every entry", async () => {
    await asMunicipalEmployee();

    const entries = await distribution();
    const byId = new Map(entries.map((entry) => [entry.barangayId, entry.total]));

    // Barangay 1 holds six rows: three in circulation, one archived and
    // soft-deleted, one merged. An entry composing only the tenant predicate
    // would answer five.
    expect(byId.get(barangayOne)).toBe(BARANGAY_ONE_IN_CIRCULATION);
    // Poblacion holds three: two in circulation and one soft-deleted.
    expect(byId.get(poblacion)).toBe(2);
  });
});

describe("the entries sum to §48's total-residents figure (#116, #118)", () => {
  it("adds up, for a municipality-wide reader", async () => {
    await asMunicipalEmployee();

    const entries = await distribution();
    const summed = entries.reduce((running, entry) => running + entry.total, 0);

    // The acceptance criterion stated as the equation it is: both sides are
    // `actorScoped` over `residentsInCirculation()`, reached from two files, so
    // this fails the moment either grows its own copy of §47's exclusion — or
    // the moment the distribution starts filtering barangays by status.
    expect(summed).toBe(await totalResidents());
    expect(summed).toBe(SAN_ROQUE_IN_CIRCULATION);
  });

  it("adds up for a barangay reader too, over their own entry alone", async () => {
    await asBarangayOneEmployee();

    const entries = await distribution();
    const summed = entries.reduce((running, entry) => running + entry.total, 0);

    expect(summed).toBe(await totalResidents());
    expect(summed).toBe(BARANGAY_ONE_IN_CIRCULATION);
  });
});

describe("an entry's link opens the rows it counted (§50, §52)", () => {
  it("answers each entry's figure as the list's total", async () => {
    await asMunicipalEmployee();

    for (const entry of await distribution()) {
      // The address is `barangayResidentsHref`'s own output, its query string
      // handed to §50's route handler unchanged — so this is the figure and
      // the page it opens, compared rather than asserted separately.
      expect(await listTotalAtEntryLink(entry.barangayId), entry.name).toBe(
        entry.total,
      );

      // Signing back in, because reading the list consumed the request scope.
      await asMunicipalEmployee();
    }
  });

  it("opens an empty list for the barangay that has registered nobody", async () => {
    await asMunicipalEmployee();

    // The entry at zero is followable, and the page it lands on says so —
    // rather than being a bar with no link, or no bar at all.
    expect(await listTotalAtEntryLink(sanIsidro)).toBe(0);
  });
});

describe("both aggregates are computed under the caller's scope (§22.1, §61)", () => {
  it("answers a barangay employee about their own barangay", async () => {
    await asBarangayOneEmployee();
    expect(await coverage()).toBe(1);

    await asBarangayOneEmployee();
    const entries = await distribution();

    // Their own unit, and no row per barangay of the municipality with
    // everyone else's population blanked to zero — which would look like a
    // fact rather than like a refusal.
    expect(entries).toHaveLength(1);
    expect(entries[0]!.barangayId).toBe(barangayOne);
    expect(entries[0]!.total).toBe(BARANGAY_ONE_IN_CIRCULATION);
  });

  it("answers zero coverage to a reader whose own barangay was deactivated", async () => {
    await db
      .update(barangays)
      .set({ status: "INACTIVE" })
      .where(eq(barangays.id, barangayOne));

    await asBarangayOneEmployee();
    expect(await coverage()).toBe(0);

    // The distribution still lists it, and still counts its residents: §47
    // keeps them, and the reader's own records do not disappear because their
    // unit stopped accepting new ones.
    await asBarangayOneEmployee();
    expect(await distribution()).toHaveLength(1);
  });

  it("cannot be widened by anything in the request", async () => {
    // Neither endpoint takes a query string and neither repository takes an
    // id, so none of these has anywhere to land (§14, §80,
    // CODING_STANDARDS 1.1, 1.2).
    await asBarangayOneEmployee();
    expect(await coverage(`?barangayId=${poblacion}`)).toBe(1);
    expect(await coverage(`?municipalityId=${exampleCityId}`)).toBe(1);
    expect(await coverage("?scope=MUNICIPALITY")).toBe(1);

    await asBarangayOneEmployee();
    expect(await distribution(`?barangayId=${poblacion}`)).toHaveLength(1);

    // The headers the middleware sets for itself, sent by the caller instead
    // (§80). `trustedRequestHeaders` deletes inbound copies.
    await asBarangayOneEmployee(READER_GRANTS, {
      "x-mics-municipality-id": exampleCityId,
      "x-mics-barangay-id": poblacion,
    });
    expect(await coverage()).toBe(1);

    await asBarangayOneEmployee(READER_GRANTS, {
      "x-mics-municipality-id": exampleCityId,
      "x-mics-barangay-id": poblacion,
    });
    const entries = await distribution(
      `?barangayId=${poblacion}&municipalityId=${exampleCityId}`,
    );

    expect(entries).toHaveLength(1);
    expect(entries[0]!.barangayId).toBe(barangayOne);
  });

  it("refuses a reader whose role reaches no rows (CODING_STANDARDS 1.4)", async () => {
    // A barangay role with no barangay assigned yet (§56.1) has an absent
    // scope. Absent denies — it must not silently answer about the whole
    // municipality.
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      clerkUserId: "user_2unscoped",
      barangayId: null,
    });
    expect((await readCoverage()).status).toBe(403);

    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      clerkUserId: "user_2unscoped",
      barangayId: null,
    });
    expect((await readDistribution()).status).toBe(403);
  });
});

describe("another municipality's is unreachable (§15, §20.1)", () => {
  it("answers about the hostname's tenant and never about the other", async () => {
    await asMunicipalEmployee();
    const sanRoque = await distribution();

    await asExampleCityEmployee();
    const exampleCity = await distribution();

    // Both tenants carry the same four barangay names, so the ids are what
    // distinguishes the answers — and none of San Roque's appears in Example
    // City's.
    const sanRoqueIds = new Set(sanRoque.map((entry) => entry.barangayId));

    expect(exampleCity.every((entry) => !sanRoqueIds.has(entry.barangayId))).toBe(true);
    expect(exampleCity.reduce((running, entry) => running + entry.total, 0)).toBe(1);
  });

  it("refuses a member of another municipality on this hostname", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: EXAMPLE_CITY_ORG,
      clerkUserId: "user_2crosstenant",
      role: MUNICIPAL_EMPLOYEE,
    });

    const response = await readDistribution();
    const body = (await response.json()) as DistributionBody;

    expect(response.status).toBe(404);
    expect(body.error?.code).toBe("NOT_FOUND");
  });
});

describe("the capability decides whether either endpoint is there, and grants nothing (§33)", () => {
  it("answers 404 for a municipality the rollout has not reached", async () => {
    await capability(sanRoqueId, DASHBOARD_FLAG, false);

    await asMunicipalEmployee();
    const refusedCoverage = await readCoverage();

    await asMunicipalEmployee();
    const refusedDistribution = await readDistribution();

    // A capability a tenant does not have reads as one that was never there
    // (§33, CODING_STANDARDS 7.2).
    expect(refusedCoverage.status).toBe(404);
    expect(refusedDistribution.status).toBe(404);
    expect(((await refusedCoverage.json()) as CountBody).error?.code).toBe(
      "FEATURE_DISABLED",
    );
    expect(((await refusedDistribution.json()) as DistributionBody).error?.code).toBe(
      "FEATURE_DISABLED",
    );
  });

  it("still refuses a caller without org:report:read while the capability is on", async () => {
    // The actor holds the registry's own read grant — just not the one §48's
    // figures are behind. `FORBIDDEN` and not the capability's 404: they are a
    // member of this municipality and already know it exists.
    await asMunicipalEmployee([RESIDENT_READ]);
    expect((await readCoverage()).status).toBe(403);

    await asMunicipalEmployee([RESIDENT_READ]);
    expect((await readDistribution()).status).toBe(403);
  });

  it("denies the unauthorized actor identically whether the capability is on or off", async () => {
    // What an actor without the permission is told must not depend on the
    // rollout: otherwise the refusal is a probe for which municipalities have
    // the dashboard.
    await asMunicipalEmployee([RESIDENT_READ]);
    const whileOn = await readDistribution();

    await capability(sanRoqueId, DASHBOARD_FLAG, false);
    await asMunicipalEmployee([RESIDENT_READ]);
    const whileOff = await readDistribution();

    expect(whileOn.status).toBe(whileOff.status);
    expect(((await whileOn.json()) as DistributionBody).error?.code).toBe(
      ((await whileOff.json()) as DistributionBody).error?.code,
    );
  });

  it("refuses without a session, whatever the capability says (§63)", async () => {
    beginRequest(SAN_ROQUE_HOST, COVERAGE_PATH);
    expect(
      (await ACTIVE_BARANGAYS(new Request(`http://${SAN_ROQUE_HOST}${COVERAGE_PATH}`)))
        .status,
    ).toBe(401);

    beginRequest(SAN_ROQUE_HOST, DISTRIBUTION_PATH);
    expect(
      (await BY_BARANGAY(new Request(`http://${SAN_ROQUE_HOST}${DISTRIBUTION_PATH}`)))
        .status,
    ).toBe(401);
  });
});
