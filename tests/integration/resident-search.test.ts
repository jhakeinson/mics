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
 * Ticket #78 end to end (PRD §51, §50, §50.1, §52, §61, §79, §82, §21.3): a
 * staff member types whatever the resident in front of them said, and the
 * registry narrows to the matching residents with the closest name matches
 * first.
 *
 * It runs against the local Postgres through the real route handler, so §62's
 * pipeline, the §21.3 permission, the §22.1 scope and the §33 gate are the
 * production ones, and — the reason this suite cannot be a unit test —
 * **`pg_trgm` is the real extension**. That "Peña" and "Pena" are the same
 * person, and that "Dela Cruz" and "De la Cruz" are, is a claim about
 * trigram similarity over ADR-0007's stored normalization; a fake would be
 * asserting our own guess about PostgreSQL rather than PostgreSQL.
 * `tests/unit/resident-search.test.ts` covers the classification of the term,
 * which is pure and needs none of this.
 *
 * Five claims here are worth naming:
 *
 * 1. **A term narrows and never widens.** Asserted from both sides: the
 *    searched total is never above the unsearched one, and a barangay user
 *    searching a name held by another barangay's resident is answered with
 *    nothing.
 * 2. **The search is in the query.** Asserted on the SQL the driver was
 *    actually given, and on the *count* statement as well as the row one —
 *    a total that ignored the term would make paging over a search lie.
 * 3. **Relevance is a total order.** Proved by paging one row at a time
 *    through a result whose top two rows are exactly as similar as each
 *    other.
 * 4. **Clearing the term restores the URL's sort**, which is only possible
 *    because the sort stayed in the address while the search was running.
 * 5. **The mobile number is a permission**, and a term that looks like one
 *    matches nothing rather than quietly reaching a column.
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
const { RESIDENT_REGISTRY_FLAG } = await import("@/modules/residents");
const { RESIDENT_NAME_SIMILARITY_THRESHOLD } =
  await import("@/modules/residents/search");
const { normalizePhone, normalizeResidentName } =
  await import("@/modules/residents/normalization");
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
/** §78's "reads every barangay, mutates none" — and therefore no contact detail. */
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
  error?: { code: string; message: string; correlationId: string };
};

type ListBody = ErrorBody & {
  data?: {
    residents: { residentCode: string; barangayId: string; lastName: string }[];
    total: number;
    limit: number;
    offset: number;
  };
};

function beginRequest(host: string, path: string): void {
  const headers = trustedRequestHeaders(
    new NextRequest(`http://${host}${path}`, {
      headers: new Headers({
        host,
        "user-agent": "vitest",
        "x-forwarded-for": "203.0.113.9",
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

  beginRequest(options.host, "/api/residents");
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
const asBarangayOneEmployee = (permissions: string[] = BARANGAY_GRANTS) =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2barangay_one",
    barangayId: barangayOne,
    permissions,
  });

/**
 * §78's municipal employee: municipality-wide scope, and no
 * `org:resident:update` — so they read every barangay and may not search by a
 * mobile number.
 */
const asMunicipalEmployee = () =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2municipal",
    role: MUNICIPAL_EMPLOYEE,
    permissions: MUNICIPAL_EMPLOYEE_GRANTS,
  });

/** A municipality-wide reader who *does* hold the contact grant (§21.3). */
const asMunicipalAdministrator = () =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2admin",
    role: "org:municipal_admin",
    permissions: BARANGAY_GRANTS,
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
      target: [
        featureFlags.key,
        featureFlags.municipalityId,
        featureFlags.environment,
      ],
      set: { enabled },
    });
}

/**
 * A page as a caller receives it: through the handler, with ADR-0004's scope
 * key on the URL, because a read without one is refused by the wrapper.
 */
async function listResidentsAt(search = ""): Promise<Response> {
  const url = new URL(
    `http://${request.headers.get("host")}/api/residents${search}`,
  );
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

/** One page's resident codes, in the order the page holds them. */
async function codesOn(search = ""): Promise<string[]> {
  const page = await listedPage(search);

  return page.residents.map((resident) => resident.residentCode);
}

/** A search, as an address: `q` plus whatever else is being varied. */
function searching(term: string, rest = ""): string {
  return `?limit=100&q=${encodeURIComponent(term)}${rest}`;
}

/**
 * A resident written straight to the table, with the normalized columns
 * computed exactly as `insertResident` computes them.
 *
 * Direct rather than through `POST /api/residents`, deliberately: this suite
 * is about the read, and registering through the write route would make every
 * fixture depend on the barangay the actor happens to be scoped to — which is
 * the thing being varied here. The normalization goes through the production
 * functions rather than being written by hand, because a fixture normalized by
 * a second rule would make this suite agree with itself and not with ADR-0007.
 */
type Fixture = {
  code: string;
  firstName: string;
  middleName?: string | null;
  lastName: string;
  suffix?: string | null;
  dateOfBirth: string;
  sex?: "MALE" | "FEMALE";
  barangayId: string;
  municipalityId: string;
  mobileNumber?: string | null;
  purokSitio?: string | null;
  houseNumber?: string | null;
  street?: string | null;
  deleted?: boolean;
};

async function writeResidents(fixtures: readonly Fixture[]): Promise<void> {
  await db.insert(residents).values(
    fixtures.map((fixture) => ({
      municipalityId: fixture.municipalityId,
      barangayId: fixture.barangayId,
      residentCode: fixture.code,
      firstName: fixture.firstName,
      middleName: fixture.middleName ?? null,
      lastName: fixture.lastName,
      suffix: fixture.suffix ?? null,
      dateOfBirth: fixture.dateOfBirth,
      sex: fixture.sex ?? "FEMALE",
      civilStatus: "SINGLE" as const,
      purokSitio: fixture.purokSitio ?? null,
      houseNumber: fixture.houseNumber ?? null,
      street: fixture.street ?? null,
      mobileNumber: fixture.mobileNumber ?? null,
      normalizedName: normalizeResidentName({
        firstName: fixture.firstName,
        middleName: fixture.middleName ?? null,
        lastName: fixture.lastName,
        suffix: fixture.suffix ?? null,
      }),
      normalizedPhone: normalizePhone(fixture.mobileNumber),
      status:
        fixture.deleted === true ? ("ARCHIVED" as const) : ("ACTIVE" as const),
      deletedAt: fixture.deleted === true ? new Date() : null,
    })),
  );
}

/**
 * San Roque's roster, written so that every §51 field has exactly one right
 * answer and the fuzzy ones have a *ranked* answer.
 *
 * The four Dela Cruz spellings are the point of it. `Ana` and `Ben` are
 * equally similar to "Dela Cruz" — same tokens, different given name — which
 * is what gives the tiebreak something to break; `Juan` is a little less
 * similar and `Cita`'s "De la Cruz" less again, so "closest first" is a claim
 * a test can fail rather than a property of any order at all. `Maria Peña` is
 * the accent case, and `Rosa Villanueva` matches none of it, which is what
 * makes "a term narrows" observable.
 */
const SAN_ROQUE_ROSTER = (): Fixture[] => [
  {
    code: "RES-000101",
    firstName: "Juan",
    lastName: "Dela Cruz",
    dateOfBirth: "1990-01-15",
    sex: "MALE",
    barangayId: barangayOne,
    municipalityId: sanRoqueId,
    mobileNumber: "0917-123-4567",
    houseNumber: "12",
    street: "Rizal Street",
  },
  {
    code: "RES-000102",
    firstName: "Ana",
    lastName: "Dela Cruz",
    dateOfBirth: "1985-05-05",
    barangayId: barangayOne,
    municipalityId: sanRoqueId,
  },
  {
    code: "RES-000103",
    firstName: "Ben",
    lastName: "Dela Cruz",
    dateOfBirth: "1970-07-07",
    sex: "MALE",
    barangayId: poblacion,
    municipalityId: sanRoqueId,
  },
  {
    code: "RES-000104",
    firstName: "Maria",
    lastName: "Peña",
    dateOfBirth: "1980-02-20",
    barangayId: barangayOne,
    municipalityId: sanRoqueId,
    street: "Mabini Street",
  },
  {
    code: "RES-000105",
    firstName: "Rosa",
    lastName: "Villanueva",
    dateOfBirth: "1995-09-09",
    barangayId: poblacion,
    municipalityId: sanRoqueId,
    mobileNumber: "0918-777-1111",
    purokSitio: "Purok 3",
    houseNumber: "123",
    street: "Bonifacio Street",
  },
  {
    code: "RES-000106",
    firstName: "Cita",
    lastName: "De la Cruz",
    // The same day of birth as Rosa, so the exact date path has two rows to
    // put in an order.
    dateOfBirth: "1995-09-09",
    barangayId: poblacion,
    municipalityId: sanRoqueId,
  },
];

/** Every Dela Cruz spelling, closest first, for the term "Dela Cruz". */
const BY_RELEVANCE_TO_DELA_CRUZ = [
  "RES-000102", // Ana Dela Cruz — 0.714, tied with Ben, ahead of him by name
  "RES-000103", // Ben Dela Cruz  — 0.714
  "RES-000101", // Juan Dela Cruz — 0.667
  "RES-000106", // Cita De la Cruz — 0.471
];

async function barangayIdNamed(
  municipalityId: string,
  name: string,
): Promise<string> {
  const [row] = await db
    .select({ id: barangays.id })
    .from(barangays)
    .where(
      and(
        eq(barangays.municipalityId, municipalityId),
        eq(barangays.name, name),
      ),
    );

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

  await Promise.all([
    capability(sanRoqueId, true),
    capability(exampleCityId, true),
  ]);
  await writeResidents(SAN_ROQUE_ROSTER());
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

describe("accents, punctuation and token order (§51, ADR-0007)", () => {
  it("finds Peña by Pena, and Pena by Peña", async () => {
    await asMunicipalEmployee();

    // The same person from either spelling, because both sides of the
    // comparison went through the one normalization the column was written by.
    expect(await codesOn(searching("Pena"))).toEqual(["RES-000104"]);
    expect(await codesOn(searching("Peña"))).toEqual(["RES-000104"]);
    expect(await codesOn(searching("PEÑA"))).toEqual(["RES-000104"]);
  });

  it("finds the same residents from Dela Cruz and De la Cruz", async () => {
    await asMunicipalEmployee();

    const spaced = await codesOn(searching("De la Cruz"));

    // Both spellings reach all four households; the punctuation and the space
    // change the *order* and not the set.
    expect([...spaced].sort()).toEqual([...BY_RELEVANCE_TO_DELA_CRUZ].sort());
    expect(await codesOn(searching("Dela Cruz"))).toEqual(
      BY_RELEVANCE_TO_DELA_CRUZ,
    );
    // And each spelling puts its own closest match first: "De la Cruz" is
    // Cita's own spelling.
    expect(spaced[0]).toBe("RES-000106");
    // Punctuation is a token boundary rather than nothing, which is what keeps
    // a hyphenated surname matching the spaced one (ADR-0007).
    expect(await codesOn(searching("Dela-Cruz"))).toEqual(
      BY_RELEVANCE_TO_DELA_CRUZ,
    );
  });

  it("finds a name given surname-first", async () => {
    await asMunicipalEmployee();

    // "Dela Cruz, Juan" and "Juan Dela Cruz" are the two orders a Philippine
    // form asks for; the stored tokens are sorted, so they are one term.
    expect((await codesOn(searching("Dela Cruz, Juan")))[0]).toBe("RES-000101");
    expect((await codesOn(searching("Juan Dela Cruz")))[0]).toBe("RES-000101");
    expect(await codesOn(searching("Dela Cruz, Juan"))).toEqual(
      await codesOn(searching("Juan Dela Cruz")),
    );
  });
});

describe("the exact paths (§51, §43, §39)", () => {
  it("finds one resident by §43's code, however it was written down", async () => {
    await asMunicipalEmployee();

    for (const term of ["RES-000101", "res-000101", "RES101", "res 101"]) {
      expect(await codesOn(searching(term)), term).toEqual(["RES-000101"]);
    }
  });

  it("finds a resident by date of birth, in either shape a form uses", async () => {
    await asMunicipalEmployee();

    expect(await codesOn(searching("1990-01-15"))).toEqual(["RES-000101"]);
    // Month first, which is how a PSA form prints it.
    expect(await codesOn(searching("01/15/1990"))).toEqual(["RES-000101"]);
  });

  it("orders an exact match by the register's own alphabetical order", async () => {
    await asMunicipalEmployee();

    // Two residents born the same day. There is nothing to be more or less
    // similar to — both matched completely — so what is left is the surname,
    // which is how the register reads on paper (§83).
    expect(await codesOn(searching("1995-09-09"))).toEqual([
      "RES-000106", // De la Cruz
      "RES-000105", // Villanueva
    ]);
  });

  it("finds a resident by their address, on the address columns", async () => {
    await asMunicipalEmployee();

    // A street nobody is named after: the only way this row comes back is the
    // address columns.
    expect(await codesOn(searching("Rizal"))).toEqual(["RES-000101"]);
    expect(await codesOn(searching("Mabini Street"))).toEqual(["RES-000104"]);
    // A house number, which is the other half of what a person says out loud.
    expect(await codesOn(searching("123"))).toEqual(["RES-000105"]);
    expect(await codesOn(searching("Purok 3"))).toEqual(["RES-000105"]);
  });

  it("does not unaccent the address, which the name path does (ADR-0007)", async () => {
    await writeResidents([
      {
        code: "RES-000108",
        firstName: "Nena",
        lastName: "Ocampo",
        dateOfBirth: "1972-08-08",
        barangayId: poblacion,
        municipalityId: sanRoqueId,
        street: "Peña Street",
      },
    ]);
    await asMunicipalEmployee();

    // The accented spelling finds the street.
    expect(await codesOn(searching("Peña Street"))).toEqual(["RES-000108"]);

    // The unaccented one does **not**, and that is the boundary of ADR-0007
    // rather than a bug: the name path compares a *stored* normalization, so
    // it can be unaccented, while the address is matched by containment
    // against an index expression — and `unaccent` is `STABLE` rather than
    // `IMMUTABLE`, which PostgreSQL refuses in an index. Pinned so the limit
    // is a decision on record rather than a surprise
    // (CODING_STANDARDS 8.5); giving the address its own stored normalized
    // column is the fix, and a ticket of its own.
    //
    // "Pena" still finds Maria Peña, whose *name* carries it, so the term is
    // not answered with nothing — only her street is unreachable that way.
    expect(await codesOn(searching("Pena Street"))).toEqual([]);
    expect(await codesOn(searching("Pena"))).toEqual(["RES-000104"]);
  });

  it("leaves the address out of a term the index cannot narrow by", async () => {
    await asMunicipalEmployee();

    // "12" is Juan's house number, and two digits determine no trigram — so
    // `ILIKE '%12%'` would read the whole index and recheck every row it
    // names, which at §82's scale is the registry scanned for two keystrokes
    // (§83; #80). The term searches names instead, and matches nobody.
    expect(await codesOn(searching("12"))).toEqual([]);
    // Three characters is enough, and Rosa's house number comes back.
    expect(await codesOn(searching("123"))).toEqual(["RES-000105"]);
    // The run does not have to be the whole term: "12 Rizal" is an address
    // search because "Rizal" is one.
    expect(await codesOn(searching("12 Rizal"))).toEqual(["RES-000101"]);
  });

  it("puts a resident matched by name above one matched by address", async () => {
    await writeResidents([
      {
        code: "RES-000107",
        firstName: "Tess",
        lastName: "Rizal",
        dateOfBirth: "1975-04-04",
        barangayId: poblacion,
        municipalityId: sanRoqueId,
      },
    ]);
    await asMunicipalEmployee();

    // The person *named* Rizal comes before the person living on Rizal Street,
    // whose name is not similar to the term at all (similarity zero).
    expect(await codesOn(searching("Rizal"))).toEqual([
      "RES-000107",
      "RES-000101",
    ]);
  });
});

describe("§51's mobile number, where permitted (§21.3, §73)", () => {
  it("finds a resident by their number for a caller who may read one", async () => {
    await asBarangayOneEmployee();

    for (const term of [
      "09171234567",
      "0917-123-4567",
      "+63 917 123 4567",
      "(0917) 1234567",
    ]) {
      expect(await codesOn(searching(term)), term).toEqual(["RES-000101"]);
    }
  });

  it("matches nothing for a caller who may not, rather than matching a column", async () => {
    // §78's municipal employee holds `org:resident:read` and none of the four
    // resident writes, so they hold no contact grant.
    await asMunicipalEmployee();

    const page = await listedPage(searching("0917-123-4567"));

    expect(page.residents).toEqual([]);
    // Nothing, and a total of nothing: a count of one beside no rows would
    // confirm the number exists, which is the disclosure the refusal is for
    // (CODING_STANDARDS 7.2).
    expect(page.total).toBe(0);
  });

  it("is the grant and not the scope: a municipality-wide administrator searches by number", async () => {
    // The refusal above is about the permission rather than about being
    // municipality-wide, and this is what separates the two.
    await asMunicipalAdministrator();

    expect(await codesOn(searching("09171234567"))).toEqual(["RES-000101"]);
  });

  it("refuses the number without refusing the reader", async () => {
    await asMunicipalEmployee();

    // The same caller, the same request but a name: a term they may not use
    // costs them nothing else.
    expect(await codesOn(searching("Pena"))).toEqual(["RES-000104"]);
  });
});

describe("a term narrows within the caller's scope, and never widens (§52, §61, §79)", () => {
  it("gives a barangay user only their own barangay's matches", async () => {
    await asBarangayOneEmployee();

    const page = await listedPage(searching("Dela Cruz"));

    // Ana and Juan are in Barangay 1; Ben and Cita are not, and no term
    // reaches them.
    expect(page.residents.map((resident) => resident.residentCode)).toEqual([
      "RES-000102",
      "RES-000101",
    ]);
    // The total is the total *they* matched, not the municipality's four.
    expect(page.total).toBe(2);
    for (const resident of page.residents) {
      expect(resident.barangayId).toBe(barangayOne);
    }
  });

  it("finds nothing when the name is held by another barangay's resident", async () => {
    await asBarangayOneEmployee();

    // Rosa Villanueva is in Poblacion. A barangay user searching her by name
    // is answered as if she did not exist (§79).
    const page = await listedPage(searching("Villanueva"));

    expect(page.residents).toEqual([]);
    expect(page.total).toBe(0);

    // And the municipality-wide reader finds her, which is what proves the
    // row was there to be found.
    await asMunicipalEmployee();
    expect(await codesOn(searching("Villanueva"))).toEqual(["RES-000105"]);
  });

  it("never returns more rows with a term than without one", async () => {
    await asMunicipalEmployee();

    const whole = await listedPage("?limit=100");

    expect(whole.total).toBe(6);

    for (const term of [
      "Dela Cruz",
      "Pena",
      "RES-000101",
      "1990-01-15",
      "Rizal",
      "%",
      "_",
      "!!!",
      "0917-123-4567",
    ]) {
      const searched = await listedPage(searching(term));

      // Including the two LIKE metacharacters, which unescaped would match
      // every resident with an address — a term widening the row set.
      expect(searched.total, term).toBeLessThanOrEqual(whole.total);
    }

    expect((await listedPage(searching("%"))).total).toBe(0);
    expect((await listedPage(searching("_"))).total).toBe(0);
  });

  it("does not reach another municipality's resident, however similar the name", async () => {
    await writeResidents([
      {
        code: "RES-000101",
        firstName: "Maria",
        lastName: "Peña",
        dateOfBirth: "1980-02-20",
        barangayId: exampleCityBarangay,
        municipalityId: exampleCityId,
      },
    ]);
    await asMunicipalEmployee();

    // One row, ours. The other tenant holds a resident of the same name and
    // the same code, and the term reaches neither (§14, §79).
    const page = await listedPage(searching("Pena"));

    expect(page.total).toBe(1);
    expect(page.residents[0]!.residentCode).toBe("RES-000104");

    await asExampleCityEmployee();

    const theirs = await listedPage(searching("Pena"));

    expect(theirs.total).toBe(1);
    expect(theirs.residents[0]!.residentCode).toBe("RES-000101");
  });

  it("does not reach §47's archived rows either", async () => {
    await writeResidents([
      {
        code: "RES-000900",
        firstName: "Zeny",
        lastName: "Dela Cruz",
        dateOfBirth: "1966-06-06",
        barangayId: barangayOne,
        municipalityId: sanRoqueId,
        deleted: true,
      },
    ]);
    await asMunicipalEmployee();

    // A term cannot reach past the soft-delete exclusion any more than it can
    // reach past the tenant predicate: both were applied before it.
    const page = await listedPage(searching("Dela Cruz"));

    expect(page.total).toBe(4);
    expect(
      page.residents.map((resident) => resident.residentCode),
    ).not.toContain("RES-000900");
  });
});

describe("relevance is a total order (§50.1, §82)", () => {
  it("puts the closest matches first", async () => {
    await asMunicipalEmployee();

    expect(await codesOn(searching("Dela Cruz"))).toEqual(
      BY_RELEVANCE_TO_DELA_CRUZ,
    );
  });

  it("puts the same rows on the same pages, one page at a time", async () => {
    await asMunicipalEmployee();

    // The identity claim, over a result whose top two rows are *exactly* as
    // similar as each other: without the tiebreak behind the similarity, a
    // page boundary between them would repeat one and drop the other, because
    // `LIMIT`/`OFFSET` over an unstable order is not a partition.
    for (const [index, code] of BY_RELEVANCE_TO_DELA_CRUZ.entries()) {
      expect(
        await codesOn(
          `?limit=1&offset=${index}&q=${encodeURIComponent("Dela Cruz")}`,
        ),
        `row ${index}`,
      ).toEqual([code]);
    }

    const paged = [
      ...(await codesOn(
        `?limit=2&offset=0&q=${encodeURIComponent("Dela Cruz")}`,
      )),
      ...(await codesOn(
        `?limit=2&offset=2&q=${encodeURIComponent("Dela Cruz")}`,
      )),
    ];

    expect(paged).toEqual(BY_RELEVANCE_TO_DELA_CRUZ);
  });

  it("reports the search's own total, so paging over a search behaves", async () => {
    await asMunicipalEmployee();

    const page = await listedPage(
      `?limit=2&offset=2&q=${encodeURIComponent("Dela Cruz")}`,
    );

    // Four matched, two served, and the window echoed back — which is what
    // the screen builds "showing 3–4 of 4" from.
    expect(page).toMatchObject({ total: 4, limit: 2, offset: 2 });
    expect(page.residents).toHaveLength(2);
  });
});

describe("the term and the sort share the address (§50.1, CODING_STANDARDS 6.5)", () => {
  it("ignores the column sort while a term is present", async () => {
    await asMunicipalEmployee();

    const byRelevance = await codesOn(searching("Dela Cruz"));

    // Every sort the address can carry, and none of them changes the order:
    // a search is ordered by relevance.
    for (const rest of [
      "&sort=dateOfBirth&direction=desc",
      "&sort=age&direction=asc",
      "&sort=barangay&direction=desc",
      "&sort=status&direction=desc",
    ]) {
      expect(await codesOn(searching("Dela Cruz", rest)), rest).toEqual(
        byRelevance,
      );
    }
  });

  it("restores the URL's sort the moment the term is gone", async () => {
    await asMunicipalEmployee();

    // The same address, with and without the term. The sort was carried
    // through the search rather than dropped, which is the only reason
    // clearing can land on it rather than on the registry's default.
    const searched = await codesOn(searching("Dela Cruz", "&sort=dateOfBirth"));
    const cleared = await codesOn("?limit=100&sort=dateOfBirth&direction=asc");

    expect(searched).toEqual(BY_RELEVANCE_TO_DELA_CRUZ);
    expect(cleared).toEqual([
      "RES-000103", // 1970
      "RES-000104", // 1980
      "RES-000102", // 1985
      "RES-000101", // 1990
      "RES-000105", // 1995-09-09, Villanueva
      "RES-000106", // 1995-09-09, De la Cruz — the id tiebreak, not the name
    ]);
  });

  it("answers a shared address with the same rows in the same order", async () => {
    await asMunicipalEmployee();

    // What the sender saw and what the recipient sees, from one URL carrying
    // both a term and a sort. Asserted twice over rather than once, because
    // "stable" is the claim: two identical requests must not disagree about
    // two equally similar rows.
    const address = searching("Dela Cruz", "&sort=age&direction=desc&offset=1");
    const first = await codesOn(address);

    expect(await codesOn(address)).toEqual(first);
    expect(first).toEqual(BY_RELEVANCE_TO_DELA_CRUZ.slice(1));
  });

  it("answers an unusable term with the unsearched page rather than an error", async () => {
    await asMunicipalEmployee();

    // A hand-edited address: an empty term and one past the contract's
    // ceiling are both "no search" (CODING_STANDARDS 2.1).
    expect((await listedPage("?limit=100&q=")).total).toBe(6);
    expect((await listedPage("?limit=100&q=%20%20")).total).toBe(6);
    expect((await listedPage(searching("x".repeat(200)))).total).toBe(6);
  });
});

describe("the search is in the query (§82, CODING_STANDARDS 4.7)", () => {
  it("matches and orders in SQL, on the rows and on the count alike", async () => {
    await asMunicipalEmployee();

    const statements: string[] = [];
    /*
      The driver's own entry point, which is where the SQL actually is. Read
      here rather than through a drizzle logger so that nothing about the
      production client has to change to make this observable.
    */
    const pool = (db as unknown as { $client: PoolLike }).$client;
    const original = pool.query.bind(pool);
    const spy = vi.spyOn(pool, "query").mockImplementation(((
      ...args: unknown[]
    ) => {
      const first = args[0];

      statements.push(
        typeof first === "string"
          ? first
          : String((first as { text?: string }).text),
      );

      return original(...args);
    }) as never);

    try {
      await listedPage(searching("Dela Cruz"));
    } finally {
      spy.mockRestore();
    }

    const rows = statements.find(
      (statement) =>
        statement.includes('from "residents"') &&
        statement.includes('"resident_code"'),
    );
    const counted = statements.find(
      (statement) =>
        statement.includes("count(") && statement.includes('from "residents"'),
    );

    expect(rows, statements.join("\n")).toBeDefined();
    // The similarity operator and not only the function: `%` is the form the
    // `pg_trgm` GIN index can serve, and writing the predicate any other way
    // is a sequential scan of the municipality at §82's scale (§83; #80).
    expect(rows).toContain('"normalized_name" %');
    expect(rows).toContain("similarity(");
    // The address branch, on the expression its own index is on.
    expect(rows).toContain("ilike");
    expect(rows).toContain("coalesce(");
    // Relevance is computed by the database, not scored in the page.
    expect(rows).toContain("order by");
    expect(rows).toContain("limit");
    expect(rows).toContain('"municipality_id"');

    // And the count carries the term too — a total over the unsearched set
    // would make every page range on a search wrong.
    expect(counted, statements.join("\n")).toBeDefined();
    expect(counted).toContain('"normalized_name" %');
    expect(counted).toContain('"municipality_id"');
  });

  it("uses the cutoff the code names, which is the one the server applies", async () => {
    // `%` reads `pg_trgm.similarity_threshold` and the predicate beside it
    // reads `RESIDENT_NAME_SIMILARITY_THRESHOLD`. They agree on an
    // unconfigured PostgreSQL, and this is the tripwire for a deployment
    // where they stop agreeing: a server setting above the constant would
    // silently overrule an edit to it (CODING_STANDARDS 8.5).
    const [row] = (
      await db.execute<{ setting: string }>(
        sql`select current_setting('pg_trgm.similarity_threshold') as setting`,
      )
    ).rows;

    expect(
      Number(row!.setting),
      `pg_trgm.similarity_threshold is ${row!.setting} and ` +
        `RESIDENT_NAME_SIMILARITY_THRESHOLD is ${RESIDENT_NAME_SIMILARITY_THRESHOLD}. ` +
        "`%` applies the server's and the predicate beside it applies the " +
        "constant, so the stricter of the two is what searches: raising the " +
        "constant works on its own, lowering it needs " +
        "`ALTER DATABASE … SET pg_trgm.similarity_threshold` as well. Change " +
        "both, then this assertion.",
    ).toBe(RESIDENT_NAME_SIMILARITY_THRESHOLD);
  });

  it("leaves out a name too distant to be the same name", async () => {
    await asMunicipalEmployee();

    // Below the cutoff there is no match at all, which is what makes the
    // cutoff a cutoff rather than a ranking: "Villanueva" and "Dela Cruz"
    // share almost no trigrams.
    expect(await codesOn(searching("Dela Cruz"))).not.toContain("RES-000105");
    expect((await listedPage(searching("Xyz"))).total).toBe(0);
  });
});

describe("who may search the registry (§21.3, §33)", () => {
  it("refuses a caller without org:resident:read, term or no term", async () => {
    await asBarangayOneEmployee([CREATE, UPDATE]);

    const response = await listResidentsAt(searching("Dela Cruz"));
    const body = (await response.json()) as ErrorBody;

    // Refused on the permission, before the term is looked at — so a refusal
    // cannot be used to probe which residents exist (CODING_STANDARDS 7.2).
    expect(response.status).toBe(403);
    expect(body.error?.code).toBe("FORBIDDEN");
  });

  it("refuses a search when the capability is off (§33, ADR-0013)", async () => {
    await capability(sanRoqueId, false);
    await asMunicipalEmployee();

    const response = await listResidentsAt(searching("Dela Cruz"));
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(404);
    expect(body.error?.code).toBe("FEATURE_DISABLED");
  });
});
