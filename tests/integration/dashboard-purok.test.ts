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
 * Ticket #123 end to end (PRD §21.3, §22.1, §33, §39, §47, §49, §61, §62, §80,
 * §85): §49's population by purok, through the real route handler over real
 * rows.
 *
 * **A database suite and not a unit one, because every claim here is a claim
 * about SQL.** The grouping rule is `lower(trim(...))` applied by Postgres, the
 * unrecorded group is `nullif` applied by Postgres, and the sum is an equation
 * between two statements over one row set — none of which a stubbed repository
 * can be wrong about. It runs against the local Postgres, so §62's pipeline,
 * the §21.3 permission, the §22.1 scope, the §33 gate and the error contract
 * (§85) are the production ones; Clerk is the one thing faked, at the SDK
 * boundary (§16.1), in the shape `tests/integration/dashboard-barangays.test.ts`
 * uses.
 *
 * Six claims, each an acceptance criterion stated where only a database can
 * settle it:
 *
 * 1. **Values are grouped trimmed and case-folded.** `Purok 3`, `purok 3` and
 *    ` Purok 3 ` are one entry and one figure.
 * 2. **And by nothing else.** `Purok 3` and `Purok Tres` are two entries, which
 *    is what states that neither ADR-0007's normalization nor §42's trigram
 *    similarity was reached for — this is a grouping, not duplicate detection.
 * 3. **Residents with no purok recorded are their own stated group** — both the
 *    `NULL` §39's optional field leaves and the whitespace a clerk typed, in one
 *    entry rather than two, and present rather than dropped.
 * 4. **The purok figures plus that group are the barangay's total**, asserted
 *    against `GET /api/dashboard/total-residents`'s own answer for the same
 *    caller rather than against a number written here — which would be a third
 *    opinion that could agree with neither.
 * 5. **The aggregate is computed under the caller's scope**, so a purok that
 *    exists only in the barangay next door is absent however the URL and the
 *    `x-mics-*` headers are shaped (§80).
 * 6. **A municipality-wide caller is refused**, because a purok name is unique
 *    only inside a barangay — and the capability decides whether the endpoint
 *    exists while granting nothing (§33, CODING_STANDARDS 1.5).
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
const { GET: BY_PUROK } = await import("@/app/api/dashboard/residents-by-purok/route");
const { GET: TOTAL_RESIDENTS } = await import(
  "@/app/api/dashboard/total-residents/route"
);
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

const READER_GRANTS = [REPORT_READ, RESIDENT_READ];

/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT = "test";

const PUROK_PATH = "/api/dashboard/residents-by-purok";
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

type PurokEntry = { purok: string | null; name: string | null; total: number };

type PurokBody = ErrorBody & { data?: { entries: PurokEntry[] } };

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

  beginRequest(options.host, PUROK_PATH, options.inbound);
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

/** The employee of the barangay next door, whose puroks are different places. */
const asPoblacionEmployee = () =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2poblacion",
    barangayId: poblacion,
  });

/** §78's municipal employee: municipality-wide scope, and no purok figure. */
const asMunicipalEmployee = (permissions: string[] = READER_GRANTS) =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2municipal",
    role: MUNICIPAL_EMPLOYEE,
    permissions,
  });

const asExampleCityBarangayEmployee = () =>
  signIn({
    host: EXAMPLE_CITY_HOST,
    organizationId: EXAMPLE_CITY_ORG,
    clerkUserId: "user_2examplecity",
    barangayId: exampleCityBarangay,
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

const readPuroks = async (search = "") =>
  BY_PUROK(new Request(await urlFor(PUROK_PATH, search)));

async function puroks(search = ""): Promise<PurokEntry[]> {
  const response = await readPuroks(search);
  const body = (await response.json()) as PurokBody;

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

/** The entry for one folded key, by the key rather than by the label. */
function entryFor(entries: PurokEntry[], purok: string | null): PurokEntry | undefined {
  return entries.find((entry) => entry.purok === purok);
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
  /** §39's optional purok, exactly as a clerk left it — untrimmed. */
  purokSitio?: string | null;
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
      purokSitio: fixture.purokSitio ?? null,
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
 * Every distinction the ticket draws has a row that turns on it, and no two of
 * the answers under test are the same number:
 *
 * - **`Purok 3` is written three ways** — as itself, lower-cased, and with
 *   surrounding spaces — so a grouping that folded neither case nor whitespace
 *   answers with three entries of one instead of one entry of three.
 * - **`Purok Tres` is beside it**, which ADR-0007's normalization and §42's
 *   trigram similarity would have some opinion about and this aggregate must
 *   not: two puroks, two bars.
 * - **Two residents have no purok recorded and they got there differently** —
 *   one `NULL`, one a string of spaces — so a fold that stopped at `trim`
 *   answers with two groups where a reader sees one thing.
 * - **Barangay 1's out-of-circulation rows carry puroks too**, so an entry that
 *   forgot §47 or §44 is visibly larger than the barangay's own total.
 * - **Poblacion holds a `Purok 3` of its own**, which is the collision that
 *   makes a municipality-wide fold a false figure — and the row a scope
 *   predicate applied after the grouping would leak.
 */
async function writePopulation(): Promise<void> {
  await writeResidents([
    // Barangay 1, `Purok 3` spelled three ways: one purok, three residents.
    { code: "RES-000001", firstName: "Ana", lastName: "Villanueva", barangayId: barangayOne, municipalityId: sanRoqueId, purokSitio: "Purok 3" },
    { code: "RES-000002", firstName: "Ben", lastName: "Cruz", barangayId: barangayOne, municipalityId: sanRoqueId, purokSitio: "purok 3" },
    { code: "RES-000003", firstName: "Cita", lastName: "Reyes", barangayId: barangayOne, municipalityId: sanRoqueId, purokSitio: "  Purok 3  " },
    // A second purok whose name a fuzzy matcher would want to merge with the
    // first. Two bars, deliberately.
    { code: "RES-000004", firstName: "Dino", lastName: "Reyes", barangayId: barangayOne, municipalityId: sanRoqueId, purokSitio: "Purok Tres" },
    { code: "RES-000005", firstName: "Elsa", lastName: "Alonzo", barangayId: barangayOne, municipalityId: sanRoqueId, purokSitio: "Purok Tres" },
    // §39's optional field left empty, two ways: absent, and typed as spaces.
    { code: "RES-000006", firstName: "Fidel", lastName: "Mendoza", barangayId: barangayOne, municipalityId: sanRoqueId, purokSitio: null },
    { code: "RES-000007", firstName: "Gina", lastName: "Bautista", barangayId: barangayOne, municipalityId: sanRoqueId, purokSitio: "   " },
    // §47's archived record, which *is* the soft-deleted one — with a purok, so
    // it would land in a bar if the lifecycle predicate were dropped.
    { code: "RES-000010", firstName: "Karl", lastName: "Uy", barangayId: barangayOne, municipalityId: sanRoqueId, purokSitio: "Purok 3", status: "ARCHIVED", deleted: true },
    // A soft-deleted row that is still `ACTIVE` — the repair state the
    // lifecycle predicate's `deleted_at is null` half exists for.
    { code: "RES-000011", firstName: "Lita", lastName: "Ong", barangayId: barangayOne, municipalityId: sanRoqueId, purokSitio: "Purok Tres", deleted: true },
    // The barangay next door, holding a `Purok 3` that is a different place.
    { code: "RES-000008", firstName: "Hana", lastName: "Lim", barangayId: poblacion, municipalityId: sanRoqueId, purokSitio: "Purok 3" },
    { code: "RES-000009", firstName: "Iggy", lastName: "Tan", barangayId: poblacion, municipalityId: sanRoqueId, purokSitio: "Sitio Ilaya" },
  ]);

  // §44's merged record, pointing at the survivor that absorbed it.
  await writeResidents([
    {
      code: "RES-000012",
      firstName: "Mina",
      lastName: "Cruz",
      barangayId: barangayOne,
      municipalityId: sanRoqueId,
      purokSitio: "Purok 3",
      status: "MERGED",
      mergedIntoId: await residentIdWithCode(sanRoqueId, "RES-000002"),
    },
  ]);

  // Example City, so the other tenant's answer is a different set of names.
  await writeResidents([
    { code: "RES-000001", firstName: "Iris", lastName: "Santos", barangayId: exampleCityBarangay, municipalityId: exampleCityId, purokSitio: "Purok Uno" },
  ]);
}

/** What the fixtures above add up to, for Barangay 1. */
const PUROK_3 = 3;
const PUROK_TRES = 2;
const UNRECORDED = 2;
const BARANGAY_ONE_IN_CIRCULATION = PUROK_3 + PUROK_TRES + UNRECORDED;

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

describe("values are grouped trimmed and case-folded, in SQL (§39; #123)", () => {
  it("reads three spellings of one purok as one entry", async () => {
    await asBarangayOneEmployee();

    const entries = await puroks();
    const purok3 = entryFor(entries, "purok 3");

    // The acceptance criterion as the number it is: `Purok 3`, `purok 3` and
    // `  Purok 3  ` are one bar of three, not three bars of one.
    expect(purok3).toBeDefined();
    expect(purok3!.total).toBe(PUROK_3);
    expect(entries.filter((entry) => entry.purok === "purok 3")).toHaveLength(1);
  });

  it("labels the bar with a spelling the register actually holds", async () => {
    await asBarangayOneEmployee();

    const purok3 = entryFor(await puroks(), "purok 3")!;

    /*
      The key is the fold and the label is a person's word for it — a bar
      reading `purok 3` because that is how the fold came out would be the
      grouping rule on screen.

      *Which* spelling is the database's collation's business and is
      deliberately not pinned: what the aggregate promises is a spelling this
      barangay's register holds, stable between two loads of the same page. So
      this asserts it is one of the three that were written, and that it needed
      no trimming.
    */
    expect(["Purok 3", "purok 3"]).toContain(purok3.name);
    expect(purok3.name).toBe(purok3.name!.trim());
    expect(purok3.name!.toLowerCase()).toBe(purok3.purok);
  });

  it("applies no normalization beyond that, and no similarity matching", async () => {
    await asBarangayOneEmployee();

    const entries = await puroks();

    /*
      `Purok 3` and `Purok Tres` are the same place to a person and two
      different values to this aggregate — which is the decision rather than a
      shortfall. ADR-0007's normalization and §42's trigram similarity are both
      in this codebase and both would have an opinion here; neither is reached
      for, because they exist to *propose* that two records are one person for a
      human to decide, and a grouping nobody reviews has to be one a reader can
      predict (`src/modules/dashboard/repository.ts`).
    */
    expect(entryFor(entries, "purok 3")!.total).toBe(PUROK_3);
    expect(entryFor(entries, "purok tres")!.total).toBe(PUROK_TRES);
  });

  it("excludes archived, merged and soft-deleted residents from every entry", async () => {
    await asBarangayOneEmployee();

    const entries = await puroks();

    // `Purok 3` holds an archived-and-soft-deleted row and a merged one on top
    // of its three; `Purok Tres` holds a soft-deleted row on top of its two. An
    // aggregate composing only the tenant predicate answers five and three.
    expect(entryFor(entries, "purok 3")!.total).toBe(PUROK_3);
    expect(entryFor(entries, "purok tres")!.total).toBe(PUROK_TRES);
  });

  it("reads largest first, with a total order behind it", async () => {
    await asBarangayOneEmployee();

    const totals = (await puroks()).map((entry) => entry.total);

    // Largest first, so the group a captain should look at hardest is at the
    // top — including the unrecorded one, which is ordered by its size like any
    // other rather than pinned to the bottom.
    expect(totals).toEqual([...totals].sort((a, b) => b - a));
  });
});

describe("residents with no purok recorded are a stated group (§39; #123)", () => {
  it("keeps them, in one entry, rather than dropping them", async () => {
    await asBarangayOneEmployee();

    const unrecorded = entryFor(await puroks(), null);

    /*
      Both halves in one group: §39's optional field left absent is a `NULL`,
      and a clerk who typed a space left `'   '`, which trims to the empty
      string and is not null. They mean the same thing to a reader, so they are
      one entry — which is what `nullif(..., '')` buys and a bare `trim` would
      not.
    */
    expect(unrecorded).toBeDefined();
    expect(unrecorded!.total).toBe(UNRECORDED);
  });

  it("names the group nothing, and leaves the words to the widget", async () => {
    await asBarangayOneEmployee();

    const unrecorded = entryFor(await puroks(), null)!;

    // `null` and not a sentinel string: the payload states a fact about the
    // column, and the sentence a reader sees is
    // `src/app/dashboard/purok-population.tsx`'s. A sentinel on the wire is a
    // value a clerk could conceivably type, and then a real purok would merge
    // into the unrecorded pile.
    expect(unrecorded.purok).toBeNull();
    expect(unrecorded.name).toBeNull();

    // And exactly one such entry, so `null` is a group and not a row shape.
    expect(
      (await puroks()).filter((entry) => entry.purok === null),
    ).toHaveLength(1);
  });

  it("states the group even when it is the only one", async () => {
    // A barangay that has recorded no purok at all is the data-quality case
    // this widget exists for, and it must read as a figure rather than as an
    // empty card.
    await db
      .update(residents)
      .set({ purokSitio: null })
      .where(eq(residents.barangayId, barangayOne));

    await asBarangayOneEmployee();

    const entries = await puroks();

    expect(entries).toHaveLength(1);
    expect(entries[0]!.purok).toBeNull();
    expect(entries[0]!.total).toBe(BARANGAY_ONE_IN_CIRCULATION);
  });
});

describe("the entries sum to the barangay's total (§48, §49; #123)", () => {
  it("adds up, the unrecorded group included", async () => {
    await asBarangayOneEmployee();

    const entries = await puroks();
    const summed = entries.reduce((running, entry) => running + entry.total, 0);

    /*
      The acceptance criterion stated as the equation it is, against
      `/api/dashboard/total-residents`'s own answer for this caller rather than
      against a number written here. Both sides are `actorScoped` over
      `residentsInCirculation()`, reached from two files, so this fails the
      moment either grows its own copy of §47's exclusion — and it fails
      immediately if the unrecorded group is ever dropped.
    */
    await asBarangayOneEmployee();
    expect(summed).toBe(await totalResidents());
    expect(summed).toBe(BARANGAY_ONE_IN_CIRCULATION);
  });

  it("still adds up once every purok is recorded", async () => {
    // The equation is not an artefact of the unrecorded group being there: fill
    // it in, and the puroks alone are the total.
    await db
      .update(residents)
      .set({ purokSitio: "Purok 9" })
      .where(
        and(
          eq(residents.barangayId, barangayOne),
          sql`coalesce(trim(${residents.purokSitio}), '') = ''`,
        ),
      );

    await asBarangayOneEmployee();

    const entries = await puroks();
    const summed = entries.reduce((running, entry) => running + entry.total, 0);

    expect(entries.some((entry) => entry.purok === null)).toBe(false);

    await asBarangayOneEmployee();
    expect(summed).toBe(await totalResidents());
  });
});

describe("the aggregate is computed under the caller's scope (§22.1, §61)", () => {
  it("returns only the caller's own barangay's puroks", async () => {
    await asBarangayOneEmployee();

    const entries = await puroks();

    // `Sitio Ilaya` is Poblacion's alone, so a grouping computed municipality-
    // wide and narrowed afterwards would leak it here.
    expect(entries.map((entry) => entry.purok).sort()).toEqual(
      [null, "purok 3", "purok tres"].sort(),
    );
  });

  it("counts the barangay next door's identically-named purok separately", async () => {
    await asBarangayOneEmployee();
    expect(entryFor(await puroks(), "purok 3")!.total).toBe(PUROK_3);

    await asPoblacionEmployee();
    const poblacionEntries = await puroks();

    // The same name, a different place, a different figure — which is the whole
    // reason a municipality-wide fold is refused rather than offered.
    expect(entryFor(poblacionEntries, "purok 3")!.total).toBe(1);
    expect(entryFor(poblacionEntries, "sitio ilaya")!.total).toBe(1);
  });

  it("cannot be widened by anything in the request", async () => {
    // The endpoint takes no query string and the repository takes no id, so
    // none of these has anywhere to land (§14, §80, CODING_STANDARDS 1.1, 1.2).
    await asBarangayOneEmployee();
    expect(await puroks(`?barangayId=${poblacion}`)).toHaveLength(3);

    await asBarangayOneEmployee();
    expect(await puroks(`?municipalityId=${exampleCityId}&scope=MUNICIPALITY`)).toHaveLength(3);

    // The headers the middleware sets for itself, sent by the caller instead
    // (§80). `trustedRequestHeaders` deletes inbound copies.
    await asBarangayOneEmployee(READER_GRANTS, {
      "x-mics-municipality-id": exampleCityId,
      "x-mics-barangay-id": poblacion,
    });

    const entries = await puroks();

    expect(entries.map((entry) => entry.purok).sort()).toEqual(
      [null, "purok 3", "purok tres"].sort(),
    );
  });

  it("reaches no other municipality's register", async () => {
    // Both tenants name their barangays the same way (§60), so an aggregate
    // without a tenant predicate would answer with both registers' puroks.
    await asExampleCityBarangayEmployee();

    expect((await puroks()).map((entry) => entry.purok)).toEqual(["purok uno"]);
  });
});

describe("a municipality-wide caller is refused (§22.1, §78; #123)", () => {
  it("refuses a municipal employee holding every grant", async () => {
    await asMunicipalEmployee();

    const response = await readPuroks();
    const body = (await response.json()) as PurokBody;

    /*
      A refusal about the *question*, not about the reader: this actor may read
      every figure on the dashboard and may read every resident of every
      barangay. What they may not have is a purok fold across thirty barangays
      that each have a `Purok 1`, because that is one bar over thirty different
      places — a false figure rather than a coarse one.

      `FORBIDDEN` and not the capability's 404: they are a member of this
      municipality and already know it exists, so refusing them discloses
      nothing (§85, CODING_STANDARDS 7.2).
    */
    expect(response.status).toBe(403);
    expect(body.error?.code).toBe("FORBIDDEN");
  });

  it("answers the barangay employee beside them", async () => {
    // The refusal is the scope's and nothing else's: same tenant, same
    // permission, same capability, different answer.
    await asBarangayOneEmployee();
    expect((await readPuroks()).status).toBe(200);
  });
});

describe("the capability decides whether the endpoint exists (§33)", () => {
  it("answers 404 where the municipality has no dashboard", async () => {
    await capability(sanRoqueId, DASHBOARD_FLAG, false);

    await asBarangayOneEmployee();

    const response = await readPuroks();
    const body = (await response.json()) as PurokBody;

    // A 404 carrying §33's own code: the capability the platform has not rolled
    // out to this tenant reads as a page that was never there, and the code
    // says which kind of absence it is (§85).
    expect(response.status).toBe(404);
    expect(body.error?.code).toBe("FEATURE_DISABLED");
  });

  it("grants nothing, which is what the order proves", async () => {
    // With the flag on, an actor without §21.3's key is still refused — so
    // turning it on hands nobody the figure (CODING_STANDARDS 1.5).
    await asBarangayOneEmployee([RESIDENT_READ]);
    expect((await readPuroks()).status).toBe(403);

    // And with it off, the same actor meets the same 403 rather than the 404:
    // the permission is asked first, deliberately (§62, ADR-0013).
    await capability(sanRoqueId, DASHBOARD_FLAG, false);
    await asBarangayOneEmployee([RESIDENT_READ]);
    expect((await readPuroks()).status).toBe(403);
  });
});
