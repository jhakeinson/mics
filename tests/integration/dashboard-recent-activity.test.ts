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
 * Ticket #120 end to end (PRD §21.3, §22.1, §33, §47, §48, §52, §61, §62, §78,
 * §80): §48's two activity figures, through the real route handlers over real
 * rows.
 *
 * It runs against the local Postgres, so §62's pipeline, the §21.3 permission,
 * the §22.1 scope, the §33 gate and the error contract (§85) are the
 * production ones. Clerk is the one thing faked, at the SDK boundary (§16.1),
 * in the shape `tests/integration/resident-list.test.ts` uses.
 *
 * Four claims, and each is one of the ticket's acceptance criteria stated where
 * only a database can settle it:
 *
 * 1. **The figure counts the population the registry counts.** Asserted
 *    against `GET /api/residents`'s own total over the same rows, for the same
 *    caller, rather than against a number written here — a figure and the list
 *    it links to agreeing is the criterion, and a hand-computed expectation
 *    would be a third opinion that could agree with neither. §47's archived
 *    records, §44's merged ones and the soft-deleted are seeded so the two have
 *    something to disagree about.
 * 2. **The aggregate is computed under the caller's scope.** A barangay
 *    employee's figure is their barangay's, however the request is shaped — a
 *    query parameter, a spoofed `x-mics-*` header, both together.
 * 3. **Another municipality's aggregate is unreachable.** The same signed-in
 *    reader on the other hostname is answered about that tenant or refused, and
 *    never about this one.
 * 4. **The flag decides whether the endpoint is there, and grants nothing.**
 *    Off is a 404 that reads as a page that never existed; on leaves the §21.3
 *    refusal exactly as it was.
 *
 * #120 adds two more figures behind the same authorizer and the same flag, and
 * the same four claims are made of them — over a *window* rather than over the
 * whole register. Two more are theirs alone: that each figure matches the total
 * of the list its own link opens, which is what "the number and the records
 * behind it describe the same span" means; and that a resident registered and
 * then corrected inside the window is counted by both, because the two figures
 * are two questions and not a partition of one.
 *
 * What is deliberately *not* here is a cache-freshness test. Every cached read
 * of a tenant carries the tenant-wide tag and `revalidateTenantCache` always
 * revalidates it, so "write a resident, read the figure, see the new number"
 * passes whether or not the write names the `dashboard` section — it would
 * prove nothing about #113's invalidation. The sections named at the widget's
 * call site are asserted in `tests/unit/dashboard-widget.test.tsx`, and the
 * sections named at the write's are asserted in
 * `tests/unit/dashboard-invalidation.test.ts`.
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
const { normalizeResidentName } = await import("@/modules/residents/normalization");
const { GET: TOTAL_RESIDENTS } = await import(
  "@/app/api/dashboard/total-residents/route"
);
const { GET: NEW_REGISTRATIONS } = await import(
  "@/app/api/dashboard/new-registrations/route"
);
const { GET: RECENTLY_UPDATED } = await import(
  "@/app/api/dashboard/recently-updated/route"
);
const { recentActivityWindow } = await import("@/modules/dashboard");
const { calendarDayStart } = await import("@/modules/residents/calendar");
const { newRegistrationsHref, recentlyUpdatedHref } = await import(
  "@/app/dashboard/metric-links"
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

/** Both halves of what this suite reads: §48's figure and §50's list. */
const READER_GRANTS = [REPORT_READ, RESIDENT_READ];

/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT = "test";

const PATH = "/api/dashboard/total-residents";

/** §48's two activity figures (#120), and the column each is about. */
const NEW_REGISTRATIONS_PATH = "/api/dashboard/new-registrations";
const RECENTLY_UPDATED_PATH = "/api/dashboard/recently-updated";

let sanRoqueId = "";
let exampleCityId = "";
let barangayOne = "";
let poblacion = "";
let exampleCityBarangay = "";

type ErrorBody = {
  error?: { code: string; message: string; correlationId: string };
};

type CountBody = ErrorBody & {
  data?: { total: number; window?: { from: string; to: string } };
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

  beginRequest(options.host, PATH, options.inbound);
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

/** §48's figure, as a caller receives it. */
const readFigure = async (search = "") =>
  TOTAL_RESIDENTS(new Request(await urlFor(PATH, search)));

async function figure(search = ""): Promise<number> {
  const response = await readFigure(search);
  const body = (await response.json()) as CountBody;

  expect(response.status, JSON.stringify(body.error)).toBe(200);

  return body.data!.total;
}

/** The resident codes §50's list answers with, in its own order — what tells an
 * overlap from a partition where a pair of totals cannot. */
async function listCodes(search = ""): Promise<string[]> {
  const response = await LIST_RESIDENTS(
    new Request(await urlFor("/api/residents", search)),
  );
  const body = (await response.json()) as ListBody & {
    data?: { residents?: { residentCode: string }[] };
  };

  expect(response.status, JSON.stringify(body.error)).toBe(200);

  return (body.data!.residents ?? []).map((row) => row.residentCode);
}

/** §50's list total for the same caller — the number the figure must match. */
async function listTotal(search = ""): Promise<number> {
  const response = await LIST_RESIDENTS(
    new Request(await urlFor("/api/residents", search)),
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
  /** When the row was written — §48's "registered", and §52's `registeredFrom`. */
  createdAt?: Date;
  /** When it was last changed — §48's "updated", and §52's `updatedFrom`. */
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
      // Written explicitly rather than left to `defaultNow()`, because #120's
      // figures are about *when*: a register in which every row was created a
      // moment ago has nothing outside the window to exclude.
      createdAt: fixture.createdAt ?? NOW,
      updatedAt: fixture.updatedAt ?? NOW,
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
 * The instants the fixtures are written at, relative to §48's own window.
 *
 * The window is read once here and the rows are placed against it, rather than
 * a fixed calendar being written down and the window trusted to fall over it:
 * `recentActivityWindow()` is the function the route handlers call, so a change
 * to its span moves the fixtures with it and this suite keeps asserting the
 * same claims about the same boundary.
 */
const WINDOW = recentActivityWindow();

/** The first instant inside the window — midnight, where the residents are. */
const WINDOW_OPENS = calendarDayStart(WINDOW.from);

/** Inside, and not on the boundary: midday on the window's first day. */
const INSIDE = new Date(WINDOW_OPENS.getTime() + 12 * 60 * 60 * 1000);

/** One millisecond outside, which is the edge the `>=` bound decides. */
const JUST_OUTSIDE = new Date(WINDOW_OPENS.getTime() - 1);

/** Well outside — the dormant records a consolidator is asking about. */
const LONG_AGO = new Date(WINDOW_OPENS.getTime() - 90 * 24 * 60 * 60 * 1000);

/** Now, which is inside the window at its closing end. */
const NOW = new Date();

/**
 * The population the figures are taken over.
 *
 * Written so that no two of the answers under test are the same number: San
 * Roque's in-circulation total, Barangay 1's share of it, and Example City's
 * are three different figures, so "the right count for the wrong scope" fails
 * rather than passing by coincidence. #120's four activity figures are four
 * more distinct numbers, for the same reason.
 *
 * Three of San Roque's rows are out of circulation and one is soft-deleted, so
 * a count that forgot §47 or §44 would be visibly larger than the list's — and
 * all three of those are *inside* the window, so a figure that forgot the
 * lifecycle would be visibly larger than the activity figures too.
 */
async function writePopulation(): Promise<void> {
  await writeResidents([
    // Barangay 1: three in circulation.
    // Registered inside the window and corrected inside it — the resident who
    // is in *both* activity figures, which is the criterion that says they are
    // two questions rather than a partition of one.
    { code: "RES-000001", firstName: "Ana", lastName: "Villanueva", barangayId: barangayOne, municipalityId: sanRoqueId, createdAt: INSIDE, updatedAt: NOW },
    // An old record corrected recently: updated but not new.
    { code: "RES-000002", firstName: "Ben", lastName: "Cruz", barangayId: barangayOne, municipalityId: sanRoqueId, createdAt: LONG_AGO, updatedAt: INSIDE },
    // Dormant: in the register, in neither figure.
    { code: "RES-000003", firstName: "Cita", lastName: "Reyes", barangayId: barangayOne, municipalityId: sanRoqueId, createdAt: LONG_AGO, updatedAt: LONG_AGO },
    // Poblacion: four in circulation, two of them on the window's edge.
    { code: "RES-000004", firstName: "Dino", lastName: "Reyes", barangayId: poblacion, municipalityId: sanRoqueId, createdAt: INSIDE, updatedAt: INSIDE },
    { code: "RES-000005", firstName: "Elsa", lastName: "Alonzo", barangayId: poblacion, municipalityId: sanRoqueId, createdAt: NOW, updatedAt: NOW },
    // §47's archived record, which *is* the soft-deleted one, in Barangay 1 —
    // and inside the window, so it is out of the activity figures by the
    // lifecycle rather than by its dates.
    { code: "RES-000006", firstName: "Fidel", lastName: "Mendoza", barangayId: barangayOne, municipalityId: sanRoqueId, status: "ARCHIVED", deleted: true, createdAt: INSIDE, updatedAt: INSIDE },
    // A soft-deleted row that is still `ACTIVE` — the repair state the
    // lifecycle predicate's `deleted_at is null` half exists for.
    { code: "RES-000007", firstName: "Gina", lastName: "Bautista", barangayId: poblacion, municipalityId: sanRoqueId, deleted: true, createdAt: INSIDE, updatedAt: INSIDE },
    // The window's own boundary, a millisecond either side of its opening
    // midnight: one in, one out. Both in circulation, so only the dates decide.
    { code: "RES-000009", firstName: "Julia", lastName: "Ocampo", barangayId: poblacion, municipalityId: sanRoqueId, createdAt: WINDOW_OPENS, updatedAt: WINDOW_OPENS },
    { code: "RES-000010", firstName: "Karl", lastName: "Ynares", barangayId: poblacion, municipalityId: sanRoqueId, createdAt: JUST_OUTSIDE, updatedAt: JUST_OUTSIDE },
  ]);

  // §44's merged record, pointing at the survivor that absorbed it —
  // `residents_merged_into_id_status` makes the pointer and the status one
  // fact, so it cannot be written without one.
  await writeResidents([
    {
      code: "RES-000008",
      firstName: "Hana",
      lastName: "Cruz",
      barangayId: barangayOne,
      municipalityId: sanRoqueId,
      status: "MERGED",
      mergedIntoId: await residentIdWithCode(sanRoqueId, "RES-000002"),
      // Inside the window too, for the same reason the archived row is.
      createdAt: INSIDE,
      updatedAt: INSIDE,
    },
  ]);

  // Example City, so the other tenant's figure is a different number.
  await writeResidents([
    { code: "RES-000001", firstName: "Iris", lastName: "Santos", barangayId: exampleCityBarangay, municipalityId: exampleCityId },
  ]);
}

/** What the fixtures above add up to, per scope. */
const SAN_ROQUE_IN_CIRCULATION = 7;
const BARANGAY_ONE_IN_CIRCULATION = 3;
const EXAMPLE_CITY_IN_CIRCULATION = 1;

/**
 * §48's activity figures over the same fixtures — four numbers, all different
 * from each other and from the three above.
 *
 * San Roque registered RES-1, RES-4, RES-5 and RES-9 inside the window, and
 * changed those four plus RES-2. Barangay 1 registered RES-1 and changed RES-1
 * and RES-2. Everything archived, merged or soft-deleted is inside the window
 * and in none of them.
 */
const SAN_ROQUE_REGISTERED = 4;
const SAN_ROQUE_UPDATED = 5;
const BARANGAY_ONE_REGISTERED = 1;
const BARANGAY_ONE_UPDATED = 2;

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

  // Both capabilities on for both tenants: §48's figure and §50's list, so the
  // two can be compared. The gate's own tests below switch `dashboard` off
  // again for the municipality they are about.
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

describe("the figure counts the population the registry counts (§47, §48)", () => {
  it("excludes archived, merged and soft-deleted residents", async () => {
    await asMunicipalEmployee();

    // Eight rows in San Roque; three of them out of circulation or
    // soft-deleted. A count that composed only the tenant predicate would
    // answer eight.
    expect(await figure()).toBe(SAN_ROQUE_IN_CIRCULATION);
  });

  it("agrees with §50's own total for the same caller", async () => {
    // The acceptance criterion stated as the equation it actually is: both
    // sides are `actorScoped` over `residentsInCirculation()`, reached from
    // two files, so this fails the moment either grows its own copy of §47's
    // exclusion.
    await asMunicipalEmployee();
    expect(await figure()).toBe(await listTotal());

    await asBarangayOneEmployee();
    expect(await figure()).toBe(await listTotal());
  });
});

describe("the aggregate is computed under the caller's scope (§22.1, §61)", () => {
  it("answers a barangay employee about their own barangay", async () => {
    await asBarangayOneEmployee();

    expect(await figure()).toBe(BARANGAY_ONE_IN_CIRCULATION);
  });

  it("answers a municipality-wide reader about the municipality", async () => {
    await asMunicipalEmployee();

    expect(await figure()).toBe(SAN_ROQUE_IN_CIRCULATION);
  });

  it("cannot be widened by anything in the request", async () => {
    // Every shape the request has. The endpoint takes no query string at all
    // and the repository takes no id, so none of these has anywhere to land —
    // which is the claim: the figure is the caller's whatever they send (§14,
    // §80, CODING_STANDARDS 1.1, 1.2).
    await asBarangayOneEmployee();
    expect(await figure(`?barangayId=${poblacion}`)).toBe(BARANGAY_ONE_IN_CIRCULATION);
    expect(await figure(`?municipalityId=${exampleCityId}`)).toBe(
      BARANGAY_ONE_IN_CIRCULATION,
    );
    expect(await figure("?scope=MUNICIPALITY")).toBe(BARANGAY_ONE_IN_CIRCULATION);

    // The headers the middleware sets for itself, sent by the caller instead
    // (§80). `trustedRequestHeaders` deletes inbound copies, so the resolved
    // tenant and scope are unchanged.
    await asBarangayOneEmployee(READER_GRANTS, {
      "x-mics-municipality-id": exampleCityId,
      "x-mics-barangay-id": poblacion,
    });
    expect(await figure()).toBe(BARANGAY_ONE_IN_CIRCULATION);

    // And both together.
    await asBarangayOneEmployee(READER_GRANTS, {
      "x-mics-municipality-id": exampleCityId,
      "x-mics-barangay-id": poblacion,
    });
    expect(await figure(`?barangayId=${poblacion}&municipalityId=${exampleCityId}`)).toBe(
      BARANGAY_ONE_IN_CIRCULATION,
    );
  });

  it("refuses a reader whose role reaches no rows (CODING_STANDARDS 1.4)", async () => {
    // A barangay role with no barangay assigned yet (§56.1) has an absent
    // scope. Absent denies — it must not silently count the municipality.
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      clerkUserId: "user_2unscoped",
      barangayId: null,
    });

    expect((await readFigure()).status).toBe(403);
  });
});

describe("another municipality's aggregate is unreachable (§15, §79)", () => {
  it("answers about the hostname's tenant and never about the other", async () => {
    await asMunicipalEmployee();
    expect(await figure()).toBe(SAN_ROQUE_IN_CIRCULATION);

    await asExampleCityEmployee();
    expect(await figure()).toBe(EXAMPLE_CITY_IN_CIRCULATION);
  });

  it("refuses a member of another municipality on this hostname (§20.1)", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: EXAMPLE_CITY_ORG,
      clerkUserId: "user_2crosstenant",
      role: MUNICIPAL_EMPLOYEE,
    });

    const response = await readFigure();
    const body = (await response.json()) as CountBody;

    expect(response.status).toBe(404);
    expect(body.error?.code).toBe("NOT_FOUND");
  });
});

describe("the flag decides whether the endpoint is there (§33)", () => {
  it("is unavailable for a municipality the rollout has not reached", async () => {
    await capability(sanRoqueId, DASHBOARD_FLAG, false);

    await asMunicipalEmployee();

    const response = await readFigure();
    const body = (await response.json()) as CountBody;

    // A 404, whose message is word for word what a record that does not exist
    // is answered with: a capability a tenant does not have reads as one that
    // was never there (§33, CODING_STANDARDS 7.2).
    expect(response.status).toBe(404);
    expect(body.error?.code).toBe("FEATURE_DISABLED");
  });

  it("leaves the other municipality untouched", async () => {
    await capability(sanRoqueId, DASHBOARD_FLAG, false);

    await asMunicipalEmployee();
    expect((await readFigure()).status).toBe(404);

    await asExampleCityEmployee();
    expect(await figure()).toBe(EXAMPLE_CITY_IN_CIRCULATION);
  });

  it("refuses without a session, whatever the flag says (§63)", async () => {
    beginRequest(SAN_ROQUE_HOST, PATH);

    expect(
      (await TOTAL_RESIDENTS(new Request(`http://${SAN_ROQUE_HOST}${PATH}`))).status,
    ).toBe(401);
  });
});

describe("the flag grants nothing (§33, CODING_STANDARDS 1.5)", () => {
  it("still refuses a caller without org:report:read while the flag is on", async () => {
    // The capability fully on for this municipality, and the actor holds the
    // registry's own read grant — just not the one §48's figures are behind.
    await asMunicipalEmployee([RESIDENT_READ]);

    const response = await readFigure();
    const body = (await response.json()) as CountBody;

    // `FORBIDDEN`, not the capability's 404: the actor is a member of this
    // municipality and already knows it exists, so telling them they may not
    // do this discloses nothing (CODING_STANDARDS 7.2).
    expect(response.status).toBe(403);
    expect(body.error?.code).toBe("FORBIDDEN");

    // And the same actor still reads the list, which is what makes this a
    // statement about the permission rather than about the session.
    expect(await listTotal()).toBe(SAN_ROQUE_IN_CIRCULATION);
  });

  it("refuses a caller holding a neighbouring permission", async () => {
    await asMunicipalEmployee(["org:feature_flag:read", "org:audit:read"]);

    expect((await readFigure()).status).toBe(403);
  });

  it("denies the unauthorized actor identically whether the capability is on or off", async () => {
    // What an actor without the permission is told must not depend on the
    // rollout: otherwise the refusal is a probe for which municipalities have
    // the dashboard.
    await asMunicipalEmployee([RESIDENT_READ]);
    const whileOn = await readFigure();

    await capability(sanRoqueId, DASHBOARD_FLAG, false);
    await asMunicipalEmployee([RESIDENT_READ]);
    const whileOff = await readFigure();

    expect(whileOn.status).toBe(whileOff.status);
    expect(((await whileOn.json()) as CountBody).error?.code).toBe(
      ((await whileOff.json()) as CountBody).error?.code,
    );
  });
});

/**
 * §48's two activity figures, as a caller receives them (#120).
 *
 * A tuple rather than two copies of every claim below, because the two
 * endpoints differ only in the column they count over and the filter their link
 * carries — a claim made of one and forgotten for the other is exactly the
 * asymmetry this shape prevents.
 */
const ACTIVITY = [
  {
    name: "new registrations",
    path: NEW_REGISTRATIONS_PATH,
    handler: NEW_REGISTRATIONS,
    href: newRegistrationsHref,
    municipality: SAN_ROQUE_REGISTERED,
    barangay: BARANGAY_ONE_REGISTERED,
  },
  {
    name: "recently updated",
    path: RECENTLY_UPDATED_PATH,
    handler: RECENTLY_UPDATED,
    href: recentlyUpdatedHref,
    municipality: SAN_ROQUE_UPDATED,
    barangay: BARANGAY_ONE_UPDATED,
  },
] as const;

type Activity = (typeof ACTIVITY)[number];

/** One activity figure's response, for the caller the request was begun as. */
const readActivity = async (widget: Activity, search = "") =>
  widget.handler(new Request(await urlFor(widget.path, search)));

async function activityBody(widget: Activity, search = ""): Promise<CountBody> {
  const response = await readActivity(widget, search);
  const body = (await response.json()) as CountBody;

  expect(response.status, JSON.stringify(body.error)).toBe(200);

  return body;
}

async function activityFigure(widget: Activity, search = ""): Promise<number> {
  return (await activityBody(widget, search)).data!.total;
}

describe.each(ACTIVITY)("§48's $name figure (§48, §52; #120)", (widget) => {
  it("counts only the records inside the window, and states it", async () => {
    await asMunicipalEmployee();

    const body = await activityBody(widget);

    expect(body.data!.total).toBe(widget.municipality);
    // The window is answered back, so the widget can state it and link at it
    // rather than reading the clock a second time.
    expect(body.data!.window).toEqual({ from: WINDOW.from, to: WINDOW.to });
  });

  it("includes the window's opening midnight and excludes the instant before it", async () => {
    // The `>=`/`<` pair `residentDayRange` writes, over real rows: RES-000009
    // was written at the window's first instant and RES-000010 a millisecond
    // earlier, and both are otherwise identical residents of Poblacion.
    await asMunicipalEmployee();

    const inside = await db
      .select({ code: residents.residentCode })
      .from(residents)
      .where(
        and(
          eq(residents.municipalityId, sanRoqueId),
          eq(residents.residentCode, "RES-000009"),
        ),
      );

    expect(inside).toHaveLength(1);

    // The count is what settles it: the figure includes one of the pair and not
    // the other, which is the whole of the boundary rule.
    expect(await activityFigure(widget)).toBe(widget.municipality);
  });

  it("excludes archived, merged and soft-deleted residents", async () => {
    // All three are inside the window, so a figure composing only the tenant
    // predicate and the dates would be three larger than this.
    await asMunicipalEmployee();

    expect(await activityFigure(widget)).toBeLessThan(SAN_ROQUE_IN_CIRCULATION);
    expect(await activityFigure(widget)).toBe(widget.municipality);
  });

  it("matches the total of the list its own link opens", async () => {
    /*
      "The link carries the same window, so the number and the records behind it
      describe the same span", stated as the equation it is. The address is the
      one the widget renders — built by the pure mapping out of the window the
      endpoint answered with — and it is handed to §50's real route handler for
      the same caller. Both sides are `actorScoped` over
      `residentsInCirculation()` narrowed by `residentDayRange`, reached from
      two files, so this fails the moment either grows its own copy of the rule.
    */
    for (const signIn of [asMunicipalEmployee, asBarangayOneEmployee]) {
      await signIn();

      const body = await activityBody(widget);
      const link = new URL(widget.href(body.data!.window!), `http://${SAN_ROQUE_HOST}`);

      expect(await listTotal(link.search)).toBe(body.data!.total);
    }
  });

  it("is computed under the caller's scope", async () => {
    await asBarangayOneEmployee();
    expect(await activityFigure(widget)).toBe(widget.barangay);

    await asMunicipalEmployee();
    expect(await activityFigure(widget)).toBe(widget.municipality);
  });

  it("cannot be widened by anything in the request", async () => {
    // The window is the server's and the scope is the context's, so neither a
    // query parameter nor a spoofed header has anywhere to land (§14, §80).
    await asBarangayOneEmployee(READER_GRANTS, {
      "x-mics-municipality-id": exampleCityId,
      "x-mics-barangay-id": poblacion,
    });

    expect(
      await activityFigure(
        widget,
        `?barangayId=${poblacion}&municipalityId=${exampleCityId}&days=3650`,
      ),
    ).toBe(widget.barangay);
  });

  it("refuses a reader whose role reaches no rows (CODING_STANDARDS 1.4)", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      clerkUserId: "user_2unscoped",
      barangayId: null,
    });

    expect((await readActivity(widget)).status).toBe(403);
  });

  it("answers about the hostname's tenant and never about the other", async () => {
    await asMunicipalEmployee();
    expect(await activityFigure(widget)).toBe(widget.municipality);

    // Example City has one resident, written now, so both of its figures are
    // one — and neither is San Roque's.
    await asExampleCityEmployee();
    expect(await activityFigure(widget)).toBe(EXAMPLE_CITY_IN_CIRCULATION);
  });

  it("refuses a member of another municipality on this hostname (§20.1)", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: EXAMPLE_CITY_ORG,
      clerkUserId: "user_2crosstenant",
      role: MUNICIPAL_EMPLOYEE,
    });

    expect((await readActivity(widget)).status).toBe(404);
  });

  it("is behind the same capability, which still grants nothing", async () => {
    // The flag decides whether the endpoint is there …
    await capability(sanRoqueId, DASHBOARD_FLAG, false);
    await asMunicipalEmployee();

    const gated = await readActivity(widget);

    expect(gated.status).toBe(404);
    expect(((await gated.json()) as CountBody).error?.code).toBe("FEATURE_DISABLED");

    // … and with it fully on, §21.3's refusal is exactly as it was.
    await capability(sanRoqueId, DASHBOARD_FLAG, true);
    await asMunicipalEmployee([RESIDENT_READ]);

    const refused = await readActivity(widget);

    expect(refused.status).toBe(403);
    expect(((await refused.json()) as CountBody).error?.code).toBe("FORBIDDEN");
  });

  it("refuses without a session, whatever the flag says (§63)", async () => {
    beginRequest(SAN_ROQUE_HOST, widget.path);

    expect(
      (await widget.handler(new Request(`http://${SAN_ROQUE_HOST}${widget.path}`)))
        .status,
    ).toBe(401);
  });
});

describe("the two activity figures are not a partition of one (#120)", () => {
  it("counts a resident registered and then corrected in the window in both", async () => {
    /*
      RES-000001 was registered inside the window and corrected inside it. She
      is in the new-registrations figure and in the recently-updated one, and
      that is the specification rather than double counting: the two answer how
      much the register grew and how much of it was touched.
    */
    await asBarangayOneEmployee();

    const registrations = new URL(
      newRegistrationsHref(WINDOW),
      `http://${SAN_ROQUE_HOST}`,
    );
    const updates = new URL(recentlyUpdatedHref(WINDOW), `http://${SAN_ROQUE_HOST}`);

    // Barangay 1 registered exactly one resident in the window and changed two,
    // and the one is among the two — so the figures overlap rather than sum to
    // the number of records touched.
    expect(await listTotal(registrations.search)).toBe(BARANGAY_ONE_REGISTERED);
    expect(await listTotal(updates.search)).toBe(BARANGAY_ONE_UPDATED);

    // And the overlap itself, as rows rather than as arithmetic: the resident
    // the registrations list holds is one the updates list holds too. A
    // partition would have them disjoint.
    const [registered, updated] = await Promise.all([
      listCodes(registrations.search),
      listCodes(updates.search),
    ]);

    expect(registered).toEqual(["RES-000001"]);
    expect(updated).toContain("RES-000001");
  });

  it("is not a share of the total, and neither figure is bounded by the other", async () => {
    await asMunicipalEmployee();

    const [total, registered, updated] = await Promise.all([
      figure(),
      activityFigure(ACTIVITY[0]),
      activityFigure(ACTIVITY[1]),
    ]);

    /*
      Each is a count in its own right. Every record registered in the window
      also has an `updated_at` inside it, so the registrations are contained in
      the updates and the updates in the register — which is a fact about the
      columns rather than a partition, and is why nothing divides one by
      another. The overlap is asserted as rows above; this is the containment
      that makes a percentage meaningless.
    */
    expect(registered).toBeLessThanOrEqual(updated);
    expect(updated).toBeLessThanOrEqual(total);
  });
});
