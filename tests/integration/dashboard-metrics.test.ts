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

/**
 * Tickets #116 and #121 end to end (PRD §21.3, §22.1, §33, §44, §47, §48, §61,
 * §62, §80): §48's counting figures, through the real route handlers over real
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
 * #121 adds two figures and makes all four claims about each of them, because
 * none of the four is inherited: an aggregate is its own predicate, its own
 * scope and its own authorizer, and a widget that got one of them wrong would
 * be wrong quietly. Two of its claims are new here and are its own:
 *
 * 5. **The two widgets are gated differently, and that is a property of the
 *    endpoints rather than of the page.** `duplicate_detection` off is a 404
 *    from the potential-duplicates endpoint and *no change at all* to the
 *    archived one — which is what "the archived widget carries no flag" means
 *    where it can be settled.
 * 6. **`duplicate_detection` grants nothing.** With it on, the same endpoint
 *    still refuses a caller who lacks `org:duplicate:read`, and refuses them
 *    identically whether it is on or off. That refusal is the proof, and it is
 *    made here without the page's involvement (CODING_STANDARDS 1.6).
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
const { DUPLICATE_DETECTION_FLAG } = await import("@/modules/duplicates");
const { RESIDENT_REGISTRY_FLAG } = await import("@/modules/residents");
const { normalizeResidentName } = await import("@/modules/residents/normalization");
const { GET: TOTAL_RESIDENTS } = await import(
  "@/app/api/dashboard/total-residents/route"
);
const { GET: ARCHIVED_RESIDENTS } = await import(
  "@/app/api/dashboard/archived-residents/route"
);
const { GET: POTENTIAL_DUPLICATES } = await import(
  "@/app/api/dashboard/potential-duplicates/route"
);
const { GET: LIST_RESIDENTS } = await import("@/app/api/residents/route");
const { GET: REVIEW_QUEUE } = await import("@/app/api/duplicates/route");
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
const DUPLICATE_READ = "org:duplicate:read";

/**
 * Every grant this suite reads with: §48's figures, §50's list and §44's queue
 * — the three screens the figures are asserted against.
 *
 * All three are held by every role §21.3 gives any of them to
 * (`src/lib/authorization/role-matrix.ts`), so this is an ordinary reader
 * rather than a specially privileged one. The tests that are *about* a missing
 * permission pass their own narrower list.
 */
const READER_GRANTS = [REPORT_READ, RESIDENT_READ, DUPLICATE_READ];

/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT = "test";

const TOTAL_RESIDENTS_PATH = "/api/dashboard/total-residents";
const ARCHIVED_RESIDENTS_PATH = "/api/dashboard/archived-residents";
const POTENTIAL_DUPLICATES_PATH = "/api/dashboard/potential-duplicates";

/**
 * The path a sign-in's first request is shaped for. Every read below builds its
 * own URL from the request's host, so this only has to be a path on the tenant.
 */
const PATH = TOTAL_RESIDENTS_PATH;

let sanRoqueId = "";
let exampleCityId = "";
let barangayOne = "";
let poblacion = "";
let exampleCityBarangay = "";

type ErrorBody = {
  error?: { code: string; message: string; correlationId: string };
};

type CountBody = ErrorBody & { data?: { total: number } };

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

/**
 * The three counting figures, each as its own handler and its own path.
 *
 * A table rather than three helpers, because almost every claim below is made
 * about *a figure* — its scope, its tenant, the gate over it — and a claim made
 * about one of them by hand is a claim the next widget's author has to remember
 * to copy. What differs per figure is its handler, its path and what it counts,
 * so those are the columns.
 */
const FIGURES = {
  total: { handler: TOTAL_RESIDENTS, path: TOTAL_RESIDENTS_PATH },
  archived: { handler: ARCHIVED_RESIDENTS, path: ARCHIVED_RESIDENTS_PATH },
  duplicates: { handler: POTENTIAL_DUPLICATES, path: POTENTIAL_DUPLICATES_PATH },
} as const;

type FigureName = keyof typeof FIGURES;

/** §48's figure, as a caller receives it. */
async function readFigure(name: FigureName = "total", search = ""): Promise<Response> {
  const { handler, path } = FIGURES[name];

  return handler(new Request(await urlFor(path, search)));
}

async function figure(name: FigureName = "total", search = ""): Promise<number> {
  const response = await readFigure(name, search);
  const body = (await response.json()) as CountBody;

  expect(response.status, JSON.stringify(body.error)).toBe(200);

  return body.data!.total;
}

/** §50's list total for the same caller — the number a figure must match. */
async function listTotal(search = ""): Promise<number> {
  const response = await LIST_RESIDENTS(
    new Request(await urlFor("/api/residents", search)),
  );
  const body = (await response.json()) as ListBody;

  expect(response.status, JSON.stringify(body.error)).toBe(200);

  return body.data!.total;
}

/**
 * §44's queue total for the same caller — the number the potential-duplicates
 * figure must match.
 *
 * The *queue's* total and not its page length: the two differ the moment the
 * backlog is longer than a page, and what the figure claims to be is how many
 * pairs are waiting rather than how many fit on one screen.
 */
async function queueTotal(): Promise<number> {
  const response = await REVIEW_QUEUE(new Request(await urlFor("/api/duplicates")));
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
 * Written so that no two of the answers under test are the same number: for
 * every figure, San Roque's total, Barangay 1's share of it and Example City's
 * are three different figures, so "the right count for the wrong scope" fails
 * rather than passing by coincidence. That is why Example City is populated at
 * all — it is the other tenant *and* the third distinct number.
 *
 * The lifecycles are seeded so a count that forgot one is visibly wrong rather
 * than subtly: §47's archived records (which are the soft-deleted ones), §44's
 * merged record, and a soft-deleted row that is still `ACTIVE` — the repair
 * state the in-circulation predicate's `deleted_at is null` half exists for.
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
    // §47's archived records, which *are* the soft-deleted ones: two in
    // Barangay 1 and one in Poblacion, so the archived figure differs by scope
    // exactly as the population one does.
    { code: "RES-000006", firstName: "Fidel", lastName: "Mendoza", barangayId: barangayOne, municipalityId: sanRoqueId, status: "ARCHIVED", deleted: true },
    { code: "RES-000009", firstName: "Iggy", lastName: "Del Rosario", barangayId: barangayOne, municipalityId: sanRoqueId, status: "ARCHIVED", deleted: true },
    { code: "RES-000010", firstName: "Jun", lastName: "Padilla", barangayId: poblacion, municipalityId: sanRoqueId, status: "ARCHIVED", deleted: true },
    // A soft-deleted row that is still `ACTIVE` — the repair state the
    // lifecycle predicate's `deleted_at is null` half exists for. Out of the
    // population figure and out of the archived one, because it is neither.
    { code: "RES-000007", firstName: "Gina", lastName: "Bautista", barangayId: poblacion, municipalityId: sanRoqueId, deleted: true },
  ]);

  // §44's merged record, pointing at the survivor that absorbed it —
  // `residents_merged_into_id_status` makes the pointer and the status one
  // fact, so it cannot be written without one. Out of circulation and *not*
  // archived, which is why the two figures are not complements of each other.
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

  // Example City, so every figure has a different answer on the other tenant.
  await writeResidents([
    { code: "RES-000001", firstName: "Iris", lastName: "Santos", barangayId: exampleCityBarangay, municipalityId: exampleCityId },
    { code: "RES-000002", firstName: "Jose", lastName: "Santos", barangayId: exampleCityBarangay, municipalityId: exampleCityId },
    { code: "RES-000003", firstName: "Kara", lastName: "Lim", barangayId: exampleCityBarangay, municipalityId: exampleCityId },
    { code: "RES-000004", firstName: "Lito", lastName: "Lim", barangayId: exampleCityBarangay, municipalityId: exampleCityId },
    { code: "RES-000005", firstName: "Mina", lastName: "Ocampo", barangayId: exampleCityBarangay, municipalityId: exampleCityId, status: "ARCHIVED", deleted: true },
  ]);
}

/**
 * §42's candidate rows the two municipalities' queues are made of (§44; #121).
 *
 * Seeded so the potential-duplicates figure has every kind of row it must
 * *not* count sitting beside the rows it must:
 *
 * - A pair wholly inside Barangay 1, which both scopes reach.
 * - A pair reaching across two barangays — §7's story 18's duplicate — which
 *   only a municipality-wide reader reaches.
 * - A pair wholly inside Poblacion, which Barangay 1's employee must not.
 * - A pair somebody has already **decided**, which has left the queue and must
 *   have left the figure with it.
 * - A pending pair naming an **archived** record, which `pairInCirculation`
 *   withdraws from the queue (§47) and must withdraw from the figure — a
 *   reviewer cannot act on it, so counting it would be counting work nobody
 *   can do.
 *
 * Every pair is over residents of one municipality, because the table cannot
 * hold any other kind: the composite foreign keys tie both references to the
 * candidate's own tenant.
 */
async function writeDuplicateCandidates(): Promise<void> {
  const sanRoque = async (one: string, other: string) =>
    [
      await residentIdWithCode(sanRoqueId, one),
      await residentIdWithCode(sanRoqueId, other),
    ] as const;

  const exampleCity = async (one: string, other: string) =>
    [
      await residentIdWithCode(exampleCityId, one),
      await residentIdWithCode(exampleCityId, other),
    ] as const;

  await writeCandidates([
    // Barangay 1, wholly: on both readings of the queue.
    { municipalityId: sanRoqueId, pair: await sanRoque("RES-000001", "RES-000002"), score: 92 },
    // Across two barangays: the municipality's, and nobody's barangay.
    { municipalityId: sanRoqueId, pair: await sanRoque("RES-000001", "RES-000004"), score: 88 },
    // Poblacion, wholly.
    { municipalityId: sanRoqueId, pair: await sanRoque("RES-000004", "RES-000005"), score: 81 },
    // Settled: the reviewer said these are one person, and the pair left the
    // queue. #96's merge is a separate act and has not happened.
    {
      municipalityId: sanRoqueId,
      pair: await sanRoque("RES-000002", "RES-000003"),
      score: 95,
      status: "CONFIRMED_DUPLICATE",
    },
    // Still `PENDING`, but one of its records has been archived since, so the
    // pair is off the queue until somebody restores it.
    { municipalityId: sanRoqueId, pair: await sanRoque("RES-000003", "RES-000006"), score: 77 },
    // Example City's two.
    { municipalityId: exampleCityId, pair: await exampleCity("RES-000001", "RES-000002"), score: 90 },
    { municipalityId: exampleCityId, pair: await exampleCity("RES-000003", "RES-000004"), score: 84 },
  ]);
}

type CandidateFixture = {
  municipalityId: string;
  pair: readonly [string, string];
  score: number;
  status?: "PENDING" | "CONFIRMED_DUPLICATE" | "NOT_DUPLICATE";
};

async function writeCandidates(fixtures: readonly CandidateFixture[]): Promise<void> {
  await db.insert(duplicateCandidates).values(
    fixtures.map(({ municipalityId, pair, score, status }) => {
      // The canonical order the table's own `CHECK` enforces; a row written the
      // other way round is rejected by the database rather than stored twice.
      const [residentAId, residentBId] = pair[0] < pair[1] ? pair : [pair[1], pair[0]];

      return {
        municipalityId,
        residentAId,
        residentBId,
        score,
        threshold: 70,
        status: status ?? ("PENDING" as const),
        signals: [
          { signal: "NAME_EXACT", contribution: 45 },
          { signal: "DATE_OF_BIRTH_EXACT", contribution: 30 },
        ],
      };
    }),
  );
}

/** What the fixtures above add up to, per scope. */
const SAN_ROQUE_IN_CIRCULATION = 5;
const BARANGAY_ONE_IN_CIRCULATION = 3;
const EXAMPLE_CITY_IN_CIRCULATION = 4;

const SAN_ROQUE_ARCHIVED = 3;
const BARANGAY_ONE_ARCHIVED = 2;
const EXAMPLE_CITY_ARCHIVED = 1;

const SAN_ROQUE_PENDING_PAIRS = 3;
const BARANGAY_ONE_PENDING_PAIRS = 1;
const EXAMPLE_CITY_PENDING_PAIRS = 2;

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
});

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings}, ${featureFlags}, ${barangays}, ${residents}, ${residentCodeCounters}, ${duplicateCandidates} cascade`,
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

  // Every capability on for both tenants: §48's figures, §50's list and §44's
  // queue, so all three can be compared. The gate's own tests below switch one
  // off again for the municipality they are about.
  await Promise.all(
    ([DASHBOARD_FLAG, RESIDENT_REGISTRY_FLAG, DUPLICATE_DETECTION_FLAG] as const).flatMap((key) => [
      capability(sanRoqueId, key, true),
      capability(exampleCityId, key, true),
    ]),
  );
  featureFlagRowCache.clear();

  await writePopulation();
  await writeDuplicateCandidates();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

/**
 * Every figure's answer under every scope — the table the claims that are true
 * of *a figure* are checked against.
 *
 * Nine numbers, and no two within a row are equal: a figure answered for the
 * wrong scope, or about the wrong tenant, is a failure rather than a
 * coincidence. They are written here rather than derived from the fixtures,
 * deliberately — a count derived by the same reasoning the code uses would
 * agree with a wrong implementation.
 */
const EXPECTED = {
  total: {
    sanRoque: SAN_ROQUE_IN_CIRCULATION,
    barangayOne: BARANGAY_ONE_IN_CIRCULATION,
    exampleCity: EXAMPLE_CITY_IN_CIRCULATION,
  },
  archived: {
    sanRoque: SAN_ROQUE_ARCHIVED,
    barangayOne: BARANGAY_ONE_ARCHIVED,
    exampleCity: EXAMPLE_CITY_ARCHIVED,
  },
  duplicates: {
    sanRoque: SAN_ROQUE_PENDING_PAIRS,
    barangayOne: BARANGAY_ONE_PENDING_PAIRS,
    exampleCity: EXAMPLE_CITY_PENDING_PAIRS,
  },
} satisfies Record<FigureName, { sanRoque: number; barangayOne: number; exampleCity: number }>;

/**
 * The figures, as `describe.each` rows: what to read, and what each scope must
 * be answered with.
 *
 * The claims below are made once per figure rather than once for the first one
 * and by assumption for the rest. An aggregate is its own predicate and its own
 * authorizer, so a widget added later that forgot `actorScoped` would be a
 * municipality-wide count handed to a barangay clerk with nothing failing
 * (`src/modules/dashboard/repository.ts` argues why a count is worse than a
 * list here).
 */
const EVERY_FIGURE = [
  { name: "total" as const, figureName: "total residents", ...EXPECTED.total },
  { name: "archived" as const, figureName: "archived records", ...EXPECTED.archived },
  {
    name: "duplicates" as const,
    figureName: "potential duplicates",
    ...EXPECTED.duplicates,
  },
];

describe("each figure counts what its own screen shows (§44, §47, §48)", () => {
  it("the population figure excludes archived, merged and soft-deleted residents", async () => {
    await asMunicipalEmployee();

    // Nine rows in San Roque; four of them out of circulation or soft-deleted.
    // A count that composed only the tenant predicate would answer nine.
    expect(await figure("total")).toBe(SAN_ROQUE_IN_CIRCULATION);
  });

  it("the population figure agrees with §50's own total for the same caller", async () => {
    // The acceptance criterion stated as the equation it actually is: both
    // sides are `actorScoped` over `residentsInCirculation()`, reached from
    // two files, so this fails the moment either grows its own copy of §47's
    // exclusion.
    await asMunicipalEmployee();
    expect(await figure("total")).toBe(await listTotal());

    await asBarangayOneEmployee();
    expect(await figure("total")).toBe(await listTotal());
  });

  it("the archived figure agrees with §50's list filtered to archived", async () => {
    /*
      The same equation for #121's ungated figure, against the address the card
      actually links at (`archivedResidentsHref`). Both sides are `actorScoped`
      over `residentsArchived()`, so this fails the moment either grows its own
      copy — including a copy that "helpfully" excluded the soft-deleted, which
      would answer zero here because §47's archived record *is* the
      soft-deleted one.
    */
    await asMunicipalEmployee();
    expect(await figure("archived")).toBe(await listTotal("?status=ARCHIVED"));

    await asBarangayOneEmployee();
    expect(await figure("archived")).toBe(await listTotal("?status=ARCHIVED"));
  });

  it("the archived figure is not what is left over from the population one", async () => {
    await asMunicipalEmployee();

    // §44's merged record and the `ACTIVE`-but-soft-deleted one are in neither
    // figure, so the two do not add up to the table. A figure written as "the
    // rest" would report a consolidated record as one somebody filed away, and
    // would pass every other assertion in this file.
    const stored = await db
      .select({ id: residents.id })
      .from(residents)
      .where(eq(residents.municipalityId, sanRoqueId));

    expect((await figure("total")) + (await figure("archived"))).toBeLessThan(
      stored.length,
    );
  });

  it("the duplicates figure agrees with §44's queue for the same caller", async () => {
    /*
      The third equation, and the reason `countPendingDuplicateCandidates` lives
      in the duplicates module beside the list rather than with the registry's
      figures: "still awaiting a decision" is `PENDING` *and* both records in
      circulation *and* the pair inside this actor's scope, and a second reading
      of any of the three would put a number on the card the queue disagrees
      with.
    */
    await asMunicipalEmployee();
    expect(await figure("duplicates")).toBe(await queueTotal());

    await asBarangayOneEmployee();
    expect(await figure("duplicates")).toBe(await queueTotal());
  });

  it("the duplicates figure counts no pair anybody has settled", async () => {
    await asMunicipalEmployee();

    // Five candidate rows in San Roque: one confirmed, one whose record has
    // been archived since, three waiting. A count of the table would answer
    // five, and a count that forgot `pairInCirculation` would answer four —
    // work a reviewer cannot do, because the merge behind a confirmation can
    // never run against an archived record (§47, §53).
    expect(await figure("duplicates")).toBe(SAN_ROQUE_PENDING_PAIRS);
  });
});

describe.each(EVERY_FIGURE)(
  "the $figureName aggregate is computed under the caller's scope (§22.1, §61)",
  ({ name, sanRoque, barangayOne: barangayOneTotal }) => {
    it("answers a barangay employee about their own barangay", async () => {
      await asBarangayOneEmployee();

      expect(await figure(name)).toBe(barangayOneTotal);
    });

    it("answers a municipality-wide reader about the municipality", async () => {
      await asMunicipalEmployee();

      expect(await figure(name)).toBe(sanRoque);
    });

    it("cannot be widened by anything in the request", async () => {
      // Every shape the request has. The endpoints take no query string at all
      // and the repositories take no id, so none of these has anywhere to land
      // — which is the claim: the figure is the caller's whatever they send
      // (§14, §80, CODING_STANDARDS 1.1, 1.2).
      await asBarangayOneEmployee();
      expect(await figure(name, `?barangayId=${poblacion}`)).toBe(barangayOneTotal);
      expect(await figure(name, `?municipalityId=${exampleCityId}`)).toBe(
        barangayOneTotal,
      );
      expect(await figure(name, "?scope=MUNICIPALITY")).toBe(barangayOneTotal);

      // The headers the middleware sets for itself, sent by the caller instead
      // (§80). `trustedRequestHeaders` deletes inbound copies, so the resolved
      // tenant and scope are unchanged.
      await asBarangayOneEmployee(READER_GRANTS, {
        "x-mics-municipality-id": exampleCityId,
        "x-mics-barangay-id": poblacion,
      });
      expect(await figure(name)).toBe(barangayOneTotal);

      // And both together.
      await asBarangayOneEmployee(READER_GRANTS, {
        "x-mics-municipality-id": exampleCityId,
        "x-mics-barangay-id": poblacion,
      });
      expect(
        await figure(name, `?barangayId=${poblacion}&municipalityId=${exampleCityId}`),
      ).toBe(barangayOneTotal);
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

      expect((await readFigure(name)).status).toBe(403);
    });
  },
);

describe.each(EVERY_FIGURE)(
  "another municipality's $figureName aggregate is unreachable (§15, §79)",
  ({ name, sanRoque, exampleCity }) => {
    it("answers about the hostname's tenant and never about the other", async () => {
      await asMunicipalEmployee();
      expect(await figure(name)).toBe(sanRoque);

      await asExampleCityEmployee();
      expect(await figure(name)).toBe(exampleCity);
    });

    it("refuses a member of another municipality on this hostname (§20.1)", async () => {
      await signIn({
        host: SAN_ROQUE_HOST,
        organizationId: EXAMPLE_CITY_ORG,
        clerkUserId: "user_2crosstenant",
        role: MUNICIPAL_EMPLOYEE,
      });

      const response = await readFigure(name);
      const body = (await response.json()) as CountBody;

      expect(response.status).toBe(404);
      expect(body.error?.code).toBe("NOT_FOUND");
    });
  },
);

describe.each(EVERY_FIGURE)(
  "the dashboard's own gate decides whether the $figureName endpoint is there (§33)",
  ({ name, exampleCity }) => {
    it("is unavailable for a municipality the rollout has not reached", async () => {
      await capability(sanRoqueId, DASHBOARD_FLAG, false);

      await asMunicipalEmployee();

      const response = await readFigure(name);
      const body = (await response.json()) as CountBody;

      // A 404, whose message is word for word what a record that does not
      // exist is answered with: a capability a tenant does not have reads as
      // one that was never there (§33, CODING_STANDARDS 7.2).
      expect(response.status).toBe(404);
      expect(body.error?.code).toBe("FEATURE_DISABLED");
    });

    it("leaves the other municipality untouched", async () => {
      await capability(sanRoqueId, DASHBOARD_FLAG, false);

      await asMunicipalEmployee();
      expect((await readFigure(name)).status).toBe(404);

      await asExampleCityEmployee();
      expect(await figure(name)).toBe(exampleCity);
    });

    it("refuses without a session, whatever the flag says (§63)", async () => {
      const { handler, path } = FIGURES[name];

      beginRequest(SAN_ROQUE_HOST, path);

      expect(
        (await handler(new Request(`http://${SAN_ROQUE_HOST}${path}`))).status,
      ).toBe(401);
    });
  },
);

describe("the two widgets are gated differently (§33, §63; #121)", () => {
  it("withdraws the duplicates figure from a municipality without detection", async () => {
    await capability(sanRoqueId, DUPLICATE_DETECTION_FLAG, false);

    await asMunicipalEmployee();

    const response = await readFigure("duplicates");
    const body = (await response.json()) as CountBody;

    // Absent, and absent in the same words as a municipality without the
    // dashboard: a tenant that has not adopted detection has no such endpoint,
    // rather than one answering zero — which would read as "no duplicates"
    // when the truth is "not looking".
    expect(response.status).toBe(404);
    expect(body.error?.code).toBe("FEATURE_DISABLED");
  });

  it("leaves the archived figure untouched, because it carries no flag", async () => {
    await capability(sanRoqueId, DUPLICATE_DETECTION_FLAG, false);

    await asMunicipalEmployee();

    // The acceptance criterion where it can be settled: every tenant archives,
    // so nothing about §44's rollout may change what §47's figure answers.
    expect(await figure("archived")).toBe(SAN_ROQUE_ARCHIVED);
    expect(await figure("total")).toBe(SAN_ROQUE_IN_CIRCULATION);
  });

  it("leaves the other municipality's duplicates figure alone", async () => {
    await capability(sanRoqueId, DUPLICATE_DETECTION_FLAG, false);

    await asMunicipalEmployee();
    expect((await readFigure("duplicates")).status).toBe(404);

    await asExampleCityEmployee();
    expect(await figure("duplicates")).toBe(EXAMPLE_CITY_PENDING_PAIRS);
  });
});

describe("the flags grant nothing (§33, CODING_STANDARDS 1.5)", () => {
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

  it.each(EVERY_FIGURE)(
    "refuses a $figureName reader holding a neighbouring permission",
    async ({ name }) => {
      await asMunicipalEmployee(["org:feature_flag:read", "org:audit:read"]);

      expect((await readFigure(name)).status).toBe(403);
    },
  );

  it.each(EVERY_FIGURE)(
    "denies the unauthorized $figureName reader identically whether the capability is on or off",
    async ({ name }) => {
      // What an actor without the permission is told must not depend on the
      // rollout: otherwise the refusal is a probe for which municipalities
      // have the dashboard.
      await asMunicipalEmployee([RESIDENT_READ]);
      const whileOn = await readFigure(name);

      await capability(sanRoqueId, DASHBOARD_FLAG, false);
      await asMunicipalEmployee([RESIDENT_READ]);
      const whileOff = await readFigure(name);

      expect(whileOn.status).toBe(whileOff.status);
      expect(((await whileOn.json()) as CountBody).error?.code).toBe(
        ((await whileOff.json()) as CountBody).error?.code,
      );
    },
  );

  it("refuses the duplicates figure to a reader without org:duplicate:read", async () => {
    /*
      #121's acceptance criterion, and the proof `duplicate_detection` granted
      nothing: the capability is fully on for this municipality and the actor
      holds §48's own `org:report:read` — enough for every other figure on the
      page — and is still refused this one, because §21.3 put the candidates
      behind their own key (`requireDashboardDuplicateReader`).
    */
    await asMunicipalEmployee([REPORT_READ, RESIDENT_READ]);

    const response = await readFigure("duplicates");
    const body = (await response.json()) as CountBody;

    expect(response.status).toBe(403);
    expect(body.error?.code).toBe("FORBIDDEN");

    // The same session reads both other figures, which is what makes this a
    // statement about the permission rather than about the actor.
    expect(await figure("total")).toBe(SAN_ROQUE_IN_CIRCULATION);
    expect(await figure("archived")).toBe(SAN_ROQUE_ARCHIVED);
  });

  it("refuses that reader identically whether detection is on or off", async () => {
    // The other half of "grants nothing": turning the capability on must leave
    // every refusal above it exactly as it was, or the refusal is a probe for
    // which municipalities have detection.
    await asMunicipalEmployee([REPORT_READ, RESIDENT_READ]);
    const whileOn = await readFigure("duplicates");

    await capability(sanRoqueId, DUPLICATE_DETECTION_FLAG, false);
    await asMunicipalEmployee([REPORT_READ, RESIDENT_READ]);
    const whileOff = await readFigure("duplicates");

    expect(whileOn.status).toBe(403);
    expect(whileOn.status).toBe(whileOff.status);
    expect(((await whileOn.json()) as CountBody).error?.code).toBe(
      ((await whileOff.json()) as CountBody).error?.code,
    );
  });
});
