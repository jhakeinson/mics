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
  duplicateCandidates,
  featureFlags,
  municipalities,
  residentCodeCounters,
  residents,
  systemSettings,
  users,
} from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";
import type { FeatureFlagKey } from "@/lib/feature-flags/registry";
import { AGE_GROUPS, type AgeGroup } from "@/modules/residents/classification";
import { CIVIL_STATUSES, RESIDENT_SEXES } from "@/modules/residents/contract";
import type { CivilStatus, ResidentSex } from "@/modules/residents";

/**
 * Ticket #122 end to end (PRD §21.3, §22.1, §33, §40, §44, §47, §48, §49, §50,
 * §52, §61, §62, §80): §49's barangay dashboard, which is §48's widgets
 * computed under a different scope, through the real route handlers over real
 * rows.
 *
 * The page's own composition — nine widgets, no selector, and neither figure
 * that is about the barangays — is
 * `tests/unit/dashboard-page-gating.test.tsx`'s, where it can be asserted
 * without a database. What only a database can settle is the claim underneath
 * it: that composing those nine widgets at a barangay's scope needed no tenth
 * query, because every aggregate was already the caller's.
 *
 * Five claims, each an acceptance criterion stated where the rows decide it:
 *
 * 1. **The municipality's totals are the sum of the barangay figures**, over
 *    one seeded population, for every resident aggregate on the page: the
 *    total, §40's three age groups, §39's two sexes and six civil statuses,
 *    §47's archive and §48's two activity windows. Both sides are read from the
 *    endpoints rather than computed here, so this fails the moment a figure
 *    grows a second reading of *which residents* for one of the two dashboards.
 * 2. **A barangay reader's figures are their barangay's, however the request is
 *    shaped.** Every endpoint, with another barangay's id and another
 *    municipality's in the query string and in the `x-mics-*` headers the
 *    middleware sets for itself (§14, §80).
 * 3. **Neither a municipality-wide aggregate nor another barangay's is
 *    reachable.** The two barangays are populated differently, so "the same
 *    answer whatever the request said" and "their own barangay's answer" are
 *    distinguishable claims rather than one.
 * 4. **Every figure's link opens the rows it counted, already narrowed.** The
 *    address is the pure mapping module's own output — the *same* address the
 *    municipality dashboard links at, carrying no barangay — handed to §50's
 *    route handler, which narrows it by the actor's scope exactly as the
 *    aggregate did.
 * 5. **The duplicates figure is gated on `duplicate_detection` here exactly as
 *    it is on the municipality dashboard**, and it is the one figure on the
 *    page that deliberately does *not* sum. `describe` below says why, because
 *    it is the interesting half of claim 1 rather than an exception to it.
 *
 * Clerk is the one thing faked, at the SDK boundary (§16.1), in the shape
 * `tests/integration/dashboard-barangays.test.ts` uses.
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
const { DUPLICATE_DETECTION_FLAG } = await import("@/modules/duplicates");
const { RESIDENT_REGISTRY_FLAG } = await import("@/modules/residents");
const { normalizeResidentName } = await import("@/modules/residents/normalization");
const {
  ageGroupHref,
  archivedResidentsHref,
  barangayResidentsHref,
  civilStatusResidentsHref,
  newRegistrationsHref,
  recentlyUpdatedHref,
  sexResidentsHref,
  totalResidentsHref,
} = await import("@/app/dashboard/metric-links");
const { GET: TOTAL_RESIDENTS } = await import(
  "@/app/api/dashboard/total-residents/route"
);
const { GET: AGE_GROUPS_FIGURE } = await import("@/app/api/dashboard/age-groups/route");
const { GET: BY_SEX } = await import("@/app/api/dashboard/residents-by-sex/route");
const { GET: BY_CIVIL_STATUS } = await import(
  "@/app/api/dashboard/residents-by-civil-status/route"
);
const { GET: NEW_REGISTRATIONS } = await import(
  "@/app/api/dashboard/new-registrations/route"
);
const { GET: RECENTLY_UPDATED } = await import(
  "@/app/api/dashboard/recently-updated/route"
);
const { GET: ARCHIVED_RESIDENTS } = await import(
  "@/app/api/dashboard/archived-residents/route"
);
const { GET: POTENTIAL_DUPLICATES } = await import(
  "@/app/api/dashboard/potential-duplicates/route"
);
const { GET: ACTIVE_BARANGAYS } = await import(
  "@/app/api/dashboard/active-barangays/route"
);
const { GET: BY_BARANGAY } = await import(
  "@/app/api/dashboard/residents-by-barangay/route"
);
const { GET: LIST_RESIDENTS } = await import("@/app/api/residents/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "9a1c5f30-2b77-4d21-9f0e-6c5d1b2e3a44";

const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";

const BARANGAY_EMPLOYEE = "org:barangay_employee";
const MUNICIPAL_EMPLOYEE = "org:municipal_employee";

const REPORT_READ = "org:report:read";
const RESIDENT_READ = "org:resident:read";
const DUPLICATE_READ = "org:duplicate:read";

/** Everything this suite reads: §48's figures, §44's candidates and §50's list. */
const READER_GRANTS = [REPORT_READ, RESIDENT_READ, DUPLICATE_READ];

/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT = "test";

const TOTAL_PATH = "/api/dashboard/total-residents";
const AGE_GROUPS_PATH = "/api/dashboard/age-groups";
const BY_SEX_PATH = "/api/dashboard/residents-by-sex";
const BY_CIVIL_STATUS_PATH = "/api/dashboard/residents-by-civil-status";
const NEW_REGISTRATIONS_PATH = "/api/dashboard/new-registrations";
const RECENTLY_UPDATED_PATH = "/api/dashboard/recently-updated";
const ARCHIVED_PATH = "/api/dashboard/archived-residents";
const DUPLICATES_PATH = "/api/dashboard/potential-duplicates";
const COVERAGE_PATH = "/api/dashboard/active-barangays";
const DISTRIBUTION_PATH = "/api/dashboard/residents-by-barangay";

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

type WindowedCountBody = ErrorBody & {
  data?: { total: number; window: { from: string; to: string } };
};

type BreakdownBody<Value extends string> = ErrorBody & {
  data?: { counts: Record<Value, number> };
};

type DistributionBody = ErrorBody & {
  data?: { entries: { barangayId: string; name: string; total: number }[] };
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
        // that spoof a scope.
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

  beginRequest(options.host, TOTAL_PATH, options.inbound);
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

/**
 * A signer for one of San Roque's barangays — the shape claim 1 sums over.
 *
 * One account per barangay rather than one account reassigned, because the
 * sum is taken across readers within a single test and reassigning a mirror
 * row mid-loop would make each figure depend on the order the loop ran in.
 */
function asBarangayEmployee(
  barangayId: () => string,
  userId: string,
): (permissions?: string[], inbound?: Record<string, string>) => Promise<void> {
  return (permissions = READER_GRANTS, inbound = {}) =>
    signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      clerkUserId: userId,
      barangayId: barangayId(),
      permissions,
      inbound,
    });
}

const asBarangayOneEmployee = asBarangayEmployee(
  () => barangayOne,
  "user_2barangay_one",
);
const asPoblacionEmployee = asBarangayEmployee(() => poblacion, "user_2poblacion");
const asSanIsidroEmployee = asBarangayEmployee(() => sanIsidro, "user_2san_isidro");
const asBagongSilangEmployee = asBarangayEmployee(
  () => bagongSilang,
  "user_2bagong_silang",
);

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

/** Every barangay of San Roque, as the readers whose figures must add up. */
const EVERY_BARANGAY_READER = [
  asBarangayOneEmployee,
  asPoblacionEmployee,
  asSanIsidroEmployee,
  asBagongSilangEmployee,
];

/** The URL a request arrives at, carrying ADR-0004's scope key. */
async function urlFor(path: string, search = ""): Promise<URL> {
  const url = new URL(`http://${request.headers.get("host")}${path}${search}`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return url;
}

async function read(
  handler: (request: Request) => Promise<Response>,
  path: string,
  search = "",
): Promise<Response> {
  return handler(new Request(await urlFor(path, search)));
}

async function body<Body extends ErrorBody>(response: Response): Promise<Body> {
  const parsed = (await response.json()) as Body;

  expect(response.status, JSON.stringify(parsed.error)).toBe(200);

  return parsed;
}

const total = async (search = ""): Promise<number> =>
  (await body<CountBody>(await read(TOTAL_RESIDENTS, TOTAL_PATH, search))).data!.total;

const ageGroups = async (search = ""): Promise<Record<AgeGroup, number>> =>
  (
    await body<BreakdownBody<AgeGroup>>(
      await read(AGE_GROUPS_FIGURE, AGE_GROUPS_PATH, search),
    )
  ).data!.counts;

const bySex = async (search = ""): Promise<Record<ResidentSex, number>> =>
  (await body<BreakdownBody<ResidentSex>>(await read(BY_SEX, BY_SEX_PATH, search))).data!
    .counts;

const byCivilStatus = async (search = ""): Promise<Record<CivilStatus, number>> =>
  (
    await body<BreakdownBody<CivilStatus>>(
      await read(BY_CIVIL_STATUS, BY_CIVIL_STATUS_PATH, search),
    )
  ).data!.counts;

const newRegistrations = async (search = "") =>
  (
    await body<WindowedCountBody>(
      await read(NEW_REGISTRATIONS, NEW_REGISTRATIONS_PATH, search),
    )
  ).data!;

const recentlyUpdated = async (search = "") =>
  (
    await body<WindowedCountBody>(
      await read(RECENTLY_UPDATED, RECENTLY_UPDATED_PATH, search),
    )
  ).data!;

const archived = async (search = ""): Promise<number> =>
  (await body<CountBody>(await read(ARCHIVED_RESIDENTS, ARCHIVED_PATH, search))).data!
    .total;

const duplicates = async (search = ""): Promise<number> =>
  (await body<CountBody>(await read(POTENTIAL_DUPLICATES, DUPLICATES_PATH, search)))
    .data!.total;

const coverage = async (search = ""): Promise<number> =>
  (await body<CountBody>(await read(ACTIVE_BARANGAYS, COVERAGE_PATH, search))).data!
    .total;

const distribution = async (search = "") =>
  (await body<DistributionBody>(await read(BY_BARANGAY, DISTRIBUTION_PATH, search)))
    .data!.entries;

/**
 * §50's list total *at the address a figure links to* — the figure's own link,
 * not a query string written here.
 *
 * The address carries no barangay and no municipality, which is the point: it
 * is the same string the municipality dashboard renders. What narrows it is the
 * actor's scope inside §50's own repository, exactly as it narrowed the
 * aggregate — so this fails if a figure and the page it opens ever stop being
 * about one set of rows for a barangay reader.
 */
async function listTotalAt(href: string): Promise<number> {
  const url = new URL(href, `http://${SAN_ROQUE_HOST}`);

  expect(url.pathname).toBe("/residents");

  const parsed = await body<CountBody>(
    await read(LIST_RESIDENTS, "/api/residents", url.search),
  );

  return parsed.data!.total;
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
  dateOfBirth: string;
  sex: ResidentSex;
  civilStatus: CivilStatus;
  status?: "ACTIVE" | "ARCHIVED" | "MERGED";
  /** §44's survivor, required exactly when the status is `MERGED` (#96). */
  mergedIntoId?: string;
  deleted?: boolean;
  /** Overridden so a row can sit outside §48's thirty-day windows. */
  registeredAt?: Date;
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
      ...(fixture.registeredAt === undefined ? {} : { createdAt: fixture.registeredAt }),
      ...(fixture.updatedAt === undefined ? {} : { updatedAt: fixture.updatedAt }),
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

/** Long enough ago to be outside §48's thirty-day windows, on any clock. */
const LONG_AGO = new Date("2025-01-05T09:00:00.000Z");

/**
 * The population every figure below is taken over.
 *
 * Written so that claim 1 is falsifiable rather than true by coincidence:
 *
 * - **The barangays are populated differently in every dimension.** Barangay 1
 *   is mostly adults and mostly single; Poblacion carries the seniors and the
 *   married; San Isidro holds one minor and nothing else. A figure that leaked
 *   a neighbour's rows into a barangay reader's answer is a different number,
 *   not the same one.
 * - **One barangay is left empty** (Bagong Silang, which the seed also
 *   deactivates), so a reader whose scope reaches nobody is in the sum too and
 *   contributes zero rather than being skipped.
 * - **Rows on both sides of both activity windows**, so the two windowed
 *   figures are neither the total nor zero and the sum has something to get
 *   wrong.
 * - **Archived, merged and soft-deleted rows in two different barangays**, so
 *   §47's exclusion has to hold per scope rather than only in aggregate.
 * - **Example City is populated too**, so a figure with no tenant predicate is
 *   a visibly larger number.
 */
async function writePopulation(): Promise<void> {
  await writeResidents([
    // Barangay 1 — four in circulation: three adults and one senior, three
    // single and one widowed, three female and one male.
    { code: "RES-000001", firstName: "Ana", lastName: "Villanueva", barangayId: barangayOne, municipalityId: sanRoqueId, dateOfBirth: "1990-03-04", sex: "FEMALE", civilStatus: "SINGLE" },
    { code: "RES-000002", firstName: "Ben", lastName: "Cruz", barangayId: barangayOne, municipalityId: sanRoqueId, dateOfBirth: "1988-11-20", sex: "MALE", civilStatus: "SINGLE" },
    { code: "RES-000003", firstName: "Cita", lastName: "Reyes", barangayId: barangayOne, municipalityId: sanRoqueId, dateOfBirth: "1995-06-15", sex: "FEMALE", civilStatus: "SINGLE", registeredAt: LONG_AGO, updatedAt: LONG_AGO },
    { code: "RES-000004", firstName: "Dina", lastName: "Aquino", barangayId: barangayOne, municipalityId: sanRoqueId, dateOfBirth: "1948-02-02", sex: "FEMALE", civilStatus: "WIDOWED", registeredAt: LONG_AGO, updatedAt: LONG_AGO },
    // Poblacion — three in circulation: two seniors and one adult, two married
    // and one separated.
    { code: "RES-000005", firstName: "Elsa", lastName: "Alonzo", barangayId: poblacion, municipalityId: sanRoqueId, dateOfBirth: "1950-08-09", sex: "FEMALE", civilStatus: "MARRIED" },
    { code: "RES-000006", firstName: "Fidel", lastName: "Mendoza", barangayId: poblacion, municipalityId: sanRoqueId, dateOfBirth: "1949-01-30", sex: "MALE", civilStatus: "MARRIED", registeredAt: LONG_AGO, updatedAt: LONG_AGO },
    { code: "RES-000007", firstName: "Gina", lastName: "Bautista", barangayId: poblacion, municipalityId: sanRoqueId, dateOfBirth: "1992-12-01", sex: "FEMALE", civilStatus: "SEPARATED", registeredAt: LONG_AGO },
    // San Isidro — one minor, and nothing else.
    { code: "RES-000008", firstName: "Hana", lastName: "Ilagan", barangayId: sanIsidro, municipalityId: sanRoqueId, dateOfBirth: "2015-05-05", sex: "FEMALE", civilStatus: "SINGLE" },
    // §47's archived records, in two different barangays — the second is also
    // soft-deleted, which is what an archived record is.
    { code: "RES-000009", firstName: "Iris", lastName: "Santos", barangayId: barangayOne, municipalityId: sanRoqueId, dateOfBirth: "1975-04-04", sex: "FEMALE", civilStatus: "MARRIED", status: "ARCHIVED", deleted: true },
    { code: "RES-000010", firstName: "Jun", lastName: "Delos Santos", barangayId: poblacion, municipalityId: sanRoqueId, dateOfBirth: "1970-07-07", sex: "MALE", civilStatus: "MARRIED", status: "ARCHIVED", deleted: true },
    // A soft-deleted row that is still `ACTIVE` — the repair state the
    // lifecycle predicate's `deleted_at is null` half exists for. In neither
    // the total nor the archive.
    { code: "RES-000011", firstName: "Kiko", lastName: "Ramos", barangayId: barangayOne, municipalityId: sanRoqueId, dateOfBirth: "1980-09-09", sex: "MALE", civilStatus: "SINGLE", deleted: true },
  ]);

  // §44's merged record, pointing at the survivor that absorbed it.
  await writeResidents([
    {
      code: "RES-000012",
      firstName: "Lita",
      lastName: "Cruz",
      barangayId: barangayOne,
      municipalityId: sanRoqueId,
      dateOfBirth: "1988-11-20",
      sex: "FEMALE",
      civilStatus: "SINGLE",
      status: "MERGED",
      mergedIntoId: await residentIdWithCode(sanRoqueId, "RES-000002"),
    },
  ]);

  // Example City, so a figure missing its tenant predicate is a larger number.
  await writeResidents([
    { code: "RES-000001", firstName: "Mara", lastName: "Trinidad", barangayId: exampleCityBarangay, municipalityId: exampleCityId, dateOfBirth: "1991-02-02", sex: "FEMALE", civilStatus: "ANNULLED" },
    { code: "RES-000002", firstName: "Noel", lastName: "Trinidad", barangayId: exampleCityBarangay, municipalityId: exampleCityId, dateOfBirth: "1962-02-02", sex: "MALE", civilStatus: "DIVORCED" },
  ]);
}

/**
 * §44's pending candidates: one pair inside Barangay 1, and one spanning
 * Barangay 1 and Poblacion.
 *
 * The spanning pair is the reason the duplicates figure is excluded from claim
 * 1's equation, and it is seeded rather than avoided so the exclusion is
 * demonstrated instead of asserted — see the `describe` that reads it.
 */
async function writeCandidates(): Promise<void> {
  const [ana, ben, elsa] = await Promise.all([
    residentIdWithCode(sanRoqueId, "RES-000001"),
    residentIdWithCode(sanRoqueId, "RES-000002"),
    residentIdWithCode(sanRoqueId, "RES-000005"),
  ]);

  await db.insert(duplicateCandidates).values(
    (
      [
        [ana!, ben!],
        [ana!, elsa!],
      ] as const
    ).map((pair) => {
      // The canonical order the table's own `CHECK` enforces.
      const [residentAId, residentBId] = pair[0] < pair[1] ? pair : [pair[1], pair[0]];

      return {
        municipalityId: sanRoqueId,
        residentAId,
        residentBId,
        score: 88,
        threshold: 70,
        status: "PENDING" as const,
        signals: [
          { signal: "NAME_EXACT", contribution: 45 },
          { signal: "DATE_OF_BIRTH_EXACT", contribution: 30 },
        ],
      };
    }),
  );
}

/** What the fixtures add up to, per scope — stated so a leak is visible. */
const SAN_ROQUE_IN_CIRCULATION = 8;
const BARANGAY_ONE_IN_CIRCULATION = 4;
const POBLACION_IN_CIRCULATION = 3;
const SAN_ISIDRO_IN_CIRCULATION = 1;
const BAGONG_SILANG_IN_CIRCULATION = 0;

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
    capability(sanRoqueId, DUPLICATE_DETECTION_FLAG, true),
    capability(sanRoqueId, RESIDENT_REGISTRY_FLAG, true),
    capability(exampleCityId, DASHBOARD_FLAG, true),
    capability(exampleCityId, DUPLICATE_DETECTION_FLAG, true),
    capability(exampleCityId, RESIDENT_REGISTRY_FLAG, true),
  ]);
  featureFlagRowCache.clear();

  await writePopulation();
  await writeCandidates();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

/**
 * A figure read once per barangay reader and added up — claim 1's arithmetic,
 * written once because it is the same arithmetic for every figure on the page.
 *
 * Each reader signs in first, because reading consumed the previous request's
 * scope.
 */
async function summedOverBarangays(
  figure: (search?: string) => Promise<number>,
): Promise<number> {
  let running = 0;

  for (const signer of EVERY_BARANGAY_READER) {
    await signer();
    running += await figure();
  }

  return running;
}

describe("the municipality's totals are the sum of the barangay figures (#122)", () => {
  it("adds up for §48's total residents", async () => {
    const summed = await summedOverBarangays(total);

    await asMunicipalEmployee();

    // Both sides read from the endpoints rather than computed here: the
    // acceptance criterion is that the two *views* agree, and a number written
    // in this file would be a third opinion that could agree with neither.
    expect(summed).toBe(await total());
    expect(summed).toBe(SAN_ROQUE_IN_CIRCULATION);
  });

  it("adds up for each of §40's three age groups", async () => {
    const summed = { MINOR: 0, ADULT: 0, SENIOR: 0 } satisfies Record<AgeGroup, number>;

    for (const signer of EVERY_BARANGAY_READER) {
      await signer();

      const counts = await ageGroups();

      for (const group of AGE_GROUPS) {
        summed[group] += counts[group];
      }
    }

    await asMunicipalEmployee();
    const municipality = await ageGroups();

    // Per group, and the groups walked from §40's own tuple — a group added to
    // the domain is a compile error here rather than a figure nobody checked.
    for (const group of AGE_GROUPS) {
      expect(summed[group], group).toBe(municipality[group]);
    }

    // And the partition still sums to the total, at both scopes, so this
    // cannot pass by all three being wrong the same way.
    expect(AGE_GROUPS.reduce((running, group) => running + summed[group], 0)).toBe(
      SAN_ROQUE_IN_CIRCULATION,
    );
  });

  it("adds up for each of §39's two sexes", async () => {
    const summed: Record<string, number> = {};

    for (const signer of EVERY_BARANGAY_READER) {
      await signer();

      const counts = await bySex();

      for (const sex of RESIDENT_SEXES) {
        summed[sex] = (summed[sex] ?? 0) + counts[sex];
      }
    }

    await asMunicipalEmployee();
    const municipality = await bySex();

    for (const sex of RESIDENT_SEXES) {
      expect(summed[sex], sex).toBe(municipality[sex]);
    }
  });

  it("adds up for each of §39's six civil statuses, including the ones at zero", async () => {
    const summed: Record<string, number> = {};

    for (const signer of EVERY_BARANGAY_READER) {
      await signer();

      const counts = await byCivilStatus();

      for (const civilStatus of CIVIL_STATUSES) {
        summed[civilStatus] = (summed[civilStatus] ?? 0) + counts[civilStatus];
      }
    }

    await asMunicipalEmployee();
    const municipality = await byCivilStatus();

    for (const civilStatus of CIVIL_STATUSES) {
      // The value nobody holds is `0` on both sides rather than absent on one
      // — which is the promise the closed-set payload makes, and one a sum over
      // present keys alone could not check (#119).
      expect(summed[civilStatus], civilStatus).toBe(municipality[civilStatus]);
    }

    expect(summed.DIVORCED).toBe(0);
  });

  it("adds up for §47's archived records", async () => {
    const summed = await summedOverBarangays(archived);

    await asMunicipalEmployee();

    expect(summed).toBe(await archived());
    // Two, in two different barangays — so a figure that had kept §47's
    // exclusion only in aggregate is visible here.
    expect(summed).toBe(2);
  });

  it("adds up for §48's two activity windows, over one window", async () => {
    let registrations = 0;
    let updates = 0;

    for (const signer of EVERY_BARANGAY_READER) {
      await signer();

      const registered = await newRegistrations();

      registrations += registered.total;

      await signer();

      const updated = await recentlyUpdated();

      updates += updated.total;
      // Every reader was answered the same span, which is what makes adding
      // these up meaningful at all: two figures over two windows are not
      // summable, whatever they are called.
      expect(updated.window).toEqual(registered.window);
    }

    await asMunicipalEmployee();
    const municipalRegistrations = await newRegistrations();

    await asMunicipalEmployee();
    const municipalUpdates = await recentlyUpdated();

    expect(registrations).toBe(municipalRegistrations.total);
    expect(updates).toBe(municipalUpdates.total);

    // Neither figure is the total and neither is zero, so the equation is
    // checking a window rather than an empty predicate: three rows were
    // registered long ago and are outside it.
    expect(registrations).toBeGreaterThan(0);
    expect(registrations).toBeLessThan(SAN_ROQUE_IN_CIRCULATION);
  });
});

describe("a barangay reader's figures are their own barangay's (§22.1, §61)", () => {
  it("answers each barangay about itself, and the barangays differ", async () => {
    await asBarangayOneEmployee();
    expect(await total()).toBe(BARANGAY_ONE_IN_CIRCULATION);

    await asPoblacionEmployee();
    expect(await total()).toBe(POBLACION_IN_CIRCULATION);

    await asSanIsidroEmployee();
    expect(await total()).toBe(SAN_ISIDRO_IN_CIRCULATION);

    // A barangay whose register is empty answers zero rather than falling back
    // to the municipality's figure (CODING_STANDARDS 1.4).
    await asBagongSilangEmployee();
    expect(await total()).toBe(BAGONG_SILANG_IN_CIRCULATION);
  });

  it("reaches no municipality-wide figure on any endpoint", async () => {
    await asMunicipalEmployee();
    const municipality = await total();

    await asBarangayOneEmployee();
    const barangay = await total();

    // Strictly smaller, which is what makes "their barangay's" a claim rather
    // than a coincidence on this population.
    expect(barangay).toBeLessThan(municipality);

    // And the distributions are not the municipality's either: Poblacion holds
    // both of the married records, so Barangay 1's `MARRIED` figure is not the
    // municipality's.
    await asBarangayOneEmployee();
    const barangayStatuses = await byCivilStatus();

    await asMunicipalEmployee();
    const municipalStatuses = await byCivilStatus();

    expect(barangayStatuses.MARRIED).toBe(0);
    expect(municipalStatuses.MARRIED).toBeGreaterThan(0);
  });

  it("reaches no other barangay's figure, on any request shape (§14, §80)", async () => {
    /*
      None of the endpoints takes a query string and none of the aggregates
      takes an id, so none of these has anywhere to land — which is the
      property being asserted rather than an implementation note
      (CODING_STANDARDS 1.1, 1.2). The spoofed values name Poblacion and
      Example City, both of which hold rows this reader must not count.
    */
    const spoofedSearch = `?barangayId=${poblacion}&municipalityId=${exampleCityId}&scope=MUNICIPALITY`;
    const spoofedHeaders = {
      "x-mics-municipality-id": exampleCityId,
      "x-mics-barangay-id": poblacion,
    };

    await asBarangayOneEmployee(READER_GRANTS, spoofedHeaders);
    expect(await total(spoofedSearch)).toBe(BARANGAY_ONE_IN_CIRCULATION);

    await asBarangayOneEmployee(READER_GRANTS, spoofedHeaders);
    // Poblacion's are the seniors and the married; Barangay 1's answer carries
    // neither, so a widened scope would be a different number here.
    expect((await byCivilStatus(spoofedSearch)).MARRIED).toBe(0);

    await asBarangayOneEmployee(READER_GRANTS, spoofedHeaders);
    expect((await ageGroups(spoofedSearch)).MINOR).toBe(0);

    await asBarangayOneEmployee(READER_GRANTS, spoofedHeaders);
    expect(await archived(spoofedSearch)).toBe(1);

    await asBarangayOneEmployee(READER_GRANTS, spoofedHeaders);
    expect((await bySex(spoofedSearch)).MALE).toBe(1);

    await asBarangayOneEmployee(READER_GRANTS, spoofedHeaders);
    expect(await duplicates(spoofedSearch)).toBe(1);

    await asBarangayOneEmployee(READER_GRANTS, spoofedHeaders);
    expect((await newRegistrations(spoofedSearch)).total).toBe(2);

    await asBarangayOneEmployee(READER_GRANTS, spoofedHeaders);
    expect((await recentlyUpdated(spoofedSearch)).total).toBe(2);
  });

  it("refuses a barangay reader of another municipality on this hostname", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: EXAMPLE_CITY_ORG,
      clerkUserId: "user_2crosstenant",
      barangayId: exampleCityBarangay,
    });

    const response = await read(TOTAL_RESIDENTS, TOTAL_PATH);

    // §15: a member of another tenant on this hostname is told what somebody
    // asking for a record that does not exist is told.
    expect(response.status).toBe(404);
    expect(((await response.json()) as CountBody).error?.code).toBe("NOT_FOUND");
  });

  it("refuses a barangay role with no barangay assigned (§56.1)", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      clerkUserId: "user_2unscoped",
      barangayId: null,
    });

    // Absent denies rather than widens (CODING_STANDARDS 1.4): this actor must
    // not silently be answered about the whole municipality.
    expect((await read(TOTAL_RESIDENTS, TOTAL_PATH)).status).toBe(403);
  });
});

describe("every figure links where its counterpart links, already narrowed (§50, §52)", () => {
  /**
   * Each figure on §49's dashboard, as the pair it is: the number the endpoint
   * answered and the address the widget renders beside it.
   *
   * The addresses are the municipality dashboard's own — not one of them
   * carries a barangay or a municipality, because a link says *which* residents
   * and never *whose* (`src/app/dashboard/metric-links.ts`). What narrows them
   * is §50's repository, under the same scope the aggregate was computed under.
   */
  async function figuresWithLinks(): Promise<{ name: string; figure: number; href: string }[]> {
    const pairs: { name: string; figure: number; href: string }[] = [];

    await asBarangayOneEmployee();
    pairs.push({ name: "total", figure: await total(), href: totalResidentsHref() });

    await asBarangayOneEmployee();
    const groups = await ageGroups();

    for (const group of AGE_GROUPS) {
      pairs.push({ name: group, figure: groups[group], href: ageGroupHref(group) });
    }

    await asBarangayOneEmployee();
    const sexes = await bySex();

    for (const sex of RESIDENT_SEXES) {
      pairs.push({ name: sex, figure: sexes[sex], href: sexResidentsHref(sex) });
    }

    await asBarangayOneEmployee();
    const statuses = await byCivilStatus();

    for (const civilStatus of CIVIL_STATUSES) {
      pairs.push({
        name: civilStatus,
        figure: statuses[civilStatus],
        href: civilStatusResidentsHref(civilStatus),
      });
    }

    await asBarangayOneEmployee();
    pairs.push({
      name: "archived",
      figure: await archived(),
      href: archivedResidentsHref(),
    });

    await asBarangayOneEmployee();
    const registered = await newRegistrations();

    pairs.push({
      name: "new registrations",
      figure: registered.total,
      href: newRegistrationsHref(registered.window),
    });

    await asBarangayOneEmployee();
    const updated = await recentlyUpdated();

    pairs.push({
      name: "recently updated",
      figure: updated.total,
      href: recentlyUpdatedHref(updated.window),
    });

    return pairs;
  }

  it("answers each figure as the total of the list it opens", async () => {
    for (const { name, figure, href } of await figuresWithLinks()) {
      await asBarangayOneEmployee();

      // The figure and the page it opens, compared — rather than each asserted
      // against a number this file wrote down.
      expect(await listTotalAt(href), name).toBe(figure);
    }
  });

  it("links at addresses that name no barangay at all", async () => {
    for (const { name, href } of await figuresWithLinks()) {
      // The same string the municipality dashboard renders. A dashboard that
      // wrote the reader's own barangay into its links would be narrowing in
      // the address — the one place §14 says a scope may never come from — and
      // would have a second implementation of every link to maintain.
      expect(href, name).not.toContain(barangayOne);
      expect(href, name).not.toContain("barangayId");
    }
  });

  it("opens this reader's own barangay from an address naming another's", async () => {
    await asBarangayOneEmployee();

    // §52's own answer for a barangay actor following a colleague's shared
    // link: their own barangay's residents rather than a blank page they would
    // read as a fault (`residentBarangayFilter`). The figure it matches is
    // their own total, which is the claim — not that the filter was applied.
    expect(await listTotalAt(barangayResidentsHref(poblacion))).toBe(
      BARANGAY_ONE_IN_CIRCULATION,
    );
  });
});

describe("§44's figure is gated here exactly as on the municipality dashboard (§33)", () => {
  it("answers a barangay reader about pairs inside their own barangay", async () => {
    await asBarangayOneEmployee();
    // Of the two pending pairs, the one whose *both* records are Barangay 1's.
    expect(await duplicates()).toBe(1);

    await asPoblacionEmployee();
    expect(await duplicates()).toBe(0);
  });

  it("is the one figure on the page that deliberately does not sum", async () => {
    const summed = await summedOverBarangays(duplicates);

    await asMunicipalEmployee();

    /*
      And that is a property of what a candidate *is* rather than a gap in
      claim 1. A pair is a fact about two records, and `pairWithinScope`
      requires both of them to be inside the reader's scope — so the pair
      spanning Barangay 1 and Poblacion belongs to neither barangay's queue and
      is counted by neither barangay's figure, while the municipal reader, who
      can act on it, sees it.

      The alternative would be worse in both directions: counting it for both
      barangays would double it in any sum, and counting it for one would put a
      pair in a reviewer's figure that their queue refuses to show them
      (`src/modules/duplicates/repository.ts`). The figure agrees with the queue
      beside it, which is the invariant that matters, and §48's resident
      aggregates are the ones the ticket's equation is about.
    */
    expect(await duplicates()).toBe(2);
    expect(summed).toBe(1);
  });

  it("is absent for a barangay reader whose municipality has no detection", async () => {
    await capability(sanRoqueId, DUPLICATE_DETECTION_FLAG, false);

    await asBarangayOneEmployee();
    const response = await read(POTENTIAL_DUPLICATES, DUPLICATES_PATH);

    // The same 404 the municipality dashboard's widget gets, from the same
    // authorizer — a capability the tenant does not have reads as one that was
    // never there (§33, CODING_STANDARDS 7.2).
    expect(response.status).toBe(404);
    expect(((await response.json()) as CountBody).error?.code).toBe("FEATURE_DISABLED");

    // One widget's capability is one widget's: every other figure still answers.
    await asBarangayOneEmployee();
    expect(await total()).toBe(BARANGAY_ONE_IN_CIRCULATION);
  });

  it("refuses a barangay reader without `org:duplicate:read` while detection is on", async () => {
    await asBarangayOneEmployee([REPORT_READ, RESIDENT_READ]);
    const response = await read(POTENTIAL_DUPLICATES, DUPLICATES_PATH);

    // 403 and not the capability's 404, which is what proves the flag granted
    // nothing (CODING_STANDARDS 1.5).
    expect(response.status).toBe(403);

    // And the permission is this widget's alone — the eight figures behind
    // `org:report:read` are unaffected.
    await asBarangayOneEmployee([REPORT_READ, RESIDENT_READ]);
    expect(await total()).toBe(BARANGAY_ONE_IN_CIRCULATION);
  });

  it("has no dashboard at all where the municipality's rollout has not reached", async () => {
    await capability(sanRoqueId, DASHBOARD_FLAG, false);

    await asBarangayOneEmployee();
    const response = await read(TOTAL_RESIDENTS, TOTAL_PATH);

    // The surface gate is the municipality's and knows nothing about scope: a
    // barangay of a tenant without the dashboard has none either.
    expect(response.status).toBe(404);
    expect(((await response.json()) as CountBody).error?.code).toBe("FEATURE_DISABLED");
  });
});

describe("the two figures the barangay dashboard omits are omitted, not withheld", () => {
  it("still answers a barangay reader, scoped to their own unit", async () => {
    await asBarangayOneEmployee();

    // The page leaves these out because their barangay-scoped answer says
    // nothing the figures beside them do not — a roster of one and a single
    // bar (`src/app/dashboard/page.tsx`). The endpoints are unchanged, which
    // is what keeps that a composition decision rather than a second
    // authorization rule for a second dashboard.
    expect(await coverage()).toBe(1);

    await asBarangayOneEmployee();
    const entries = await distribution();

    expect(entries).toHaveLength(1);
    expect(entries[0]!.barangayId).toBe(barangayOne);
    // And it is the same figure as the total above it, which is the ticket's
    // own argument for leaving the chart off.
    expect(entries[0]!.total).toBe(BARANGAY_ONE_IN_CIRCULATION);
  });
});
