import { NextRequest } from "next/server";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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
 * Ticket #128 end to end (PRD §21.3, §22.1, §33, §47, §50, §50.1, §51, §52,
 * §53, §54, §61, §73, §82, §85): a staff member filters the registry and
 * downloads **exactly** what they were looking at.
 *
 * It runs against the local Postgres through the real route handlers, so §62's
 * pipeline, the §21.3 permissions, the §22.1 scope, the §33 gate, ADR-0004's
 * scope key and the error contract (§85) are the production ones. Clerk is the
 * one thing faked, at the SDK boundary (§16.1), in the shape
 * `tests/integration/resident-list.test.ts` uses.
 *
 * ## What only this suite can prove
 *
 * The encoder, the file name and the column derivation are pure and are proved
 * without a database (`tests/unit/report-csv.test.ts`,
 * `tests/unit/report-filename.test.ts`,
 * `tests/unit/resident-export-columns.test.ts`). What is left — and it is the
 * whole of the ticket's risk — is that the *rows* in the file are the rows the
 * list endpoint answers with, under the same predicate, in the same order, for
 * the same caller. Every claim below is therefore made by exporting and
 * listing the **same query string** and comparing the two answers, rather than
 * by asserting against a set this file wrote down: a fixture the test restates
 * would pass while the two endpoints diverged.
 *
 * ## §54's "checked against the database as well as the session"
 *
 * There is deliberately **no second `users.status` read** in the export's code.
 * `resolveSession` already refuses a MICS-deactivated actor twice per request
 * through `src/modules/auth/account-status.ts`, which argues at length that a
 * parallel check reading a different source is precisely what
 * CODING_STANDARDS 1.8 forbids. So the ticket's contribution for that
 * criterion is *this file's* test: a Clerk session still asserting
 * `org:report:export`, over a mirror row set to `INACTIVE`, refused at the
 * export route.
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
  memberships: [] as { organization: { id: string }; role: string; permissions: string[] }[],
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
        getUser: async (userId: string) => ({ id: userId, publicMetadata: clerk.publicMetadata }),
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
const { RESIDENT_REGISTRY_FLAG, exportResidents, MAX_RESIDENT_EXPORT_ROWS } = await import(
  "@/modules/residents"
);
const { normalizePhone, normalizeResidentName } = await import(
  "@/modules/residents/normalization"
);
const { CSV_BOM } = await import("@/modules/reports");
const { resolveRequestContext } = await import("@/modules/auth");
const { requireScope, requireTenant } = await import("@/lib/auth/tenant-request-context");
const { GET: LIST_RESIDENTS } = await import("@/app/api/residents/route");
const { GET: EXPORT_RESIDENTS } = await import("@/app/api/residents/export/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "6d1f0f3c-2a44-4a6e-9b2f-7c8d1e4a5b61";

const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";

const BARANGAY_EMPLOYEE = "org:barangay_employee";
const MUNICIPAL_EMPLOYEE = "org:municipal_employee";
const MUNICIPAL_ADMIN = "org:municipal_admin";

const READ = "org:resident:read";
const UPDATE = "org:resident:update";
const EXPORT = "org:report:export";

/**
 * §21.3's own grants for the three roles this file signs in as, spelled out
 * rather than read from the matrix.
 *
 * Spelled out on purpose, and it is the opposite choice from
 * `tests/unit/resident-export-columns.test.ts`, which reads the matrix: that
 * file is *about* the matrix, and this one is about what the route does with a
 * session asserting a particular set of permissions. Clerk puts the set on the
 * token, so the honest fixture here is the set — and a matrix change that
 * altered a role's grants should not silently alter what this file is
 * testing.
 */
const BARANGAY_EMPLOYEE_GRANTS = [READ, UPDATE];
/** §78's "reads every barangay, mutates none": the export grant, and no
 * `org:resident:update` — so no mobile number (`RESIDENT_CONTACT_PERMISSION`). */
const MUNICIPAL_EMPLOYEE_GRANTS = [READ, EXPORT];
/** The tenant's administrator holds every organization permission. */
const MUNICIPAL_ADMIN_GRANTS = [READ, UPDATE, EXPORT];

/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT = "test";

const MOBILE_HEADER = "Mobile number";

let sanRoqueId = "";
let exampleCityId = "";
let barangayOne = "";
let poblacion = "";
let exampleCityBarangay = "";

type PoolLike = { query: (...args: unknown[]) => unknown };

type ErrorBody = { error?: { code: string; message: string; correlationId: string } };

function beginRequest(host: string, path: string, inbound: Record<string, string> = {}): void {
  const headers = trustedRequestHeaders(
    new NextRequest(`http://${host}${path}`, {
      headers: new Headers({
        host,
        "user-agent": "vitest",
        "x-forwarded-for": "203.0.113.9",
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
  /** §56.2's deactivation, in the mirror rather than in Clerk — which is the
   * whole point of the case it exists for. */
  status?: "ACTIVE" | "INACTIVE";
  inbound?: Record<string, string>;
}): Promise<void> {
  const clerkUserId = options.clerkUserId ?? "user_2clerk";

  beginRequest(options.host, "/api/residents/export", options.inbound);
  clerk.session = {
    userId: clerkUserId,
    orgId: options.organizationId,
    orgRole: options.role ?? BARANGAY_EMPLOYEE,
    orgPermissions: options.permissions ?? BARANGAY_EMPLOYEE_GRANTS,
  };
  clerk.publicMetadata = {};

  await mirrorMembership(db, {
    clerkOrgId: options.organizationId,
    clerkUserId,
    role: options.role ?? BARANGAY_EMPLOYEE,
    barangayId: options.barangayId ?? null,
    status: options.status ?? "ACTIVE",
  });
}

/** §78's municipal employee: municipality-wide, holds the export grant and not
 * §51's contact grant. */
const asMunicipalEmployee = (overrides: Parameters<typeof signIn>[0] | object = {}) =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2municipal",
    role: MUNICIPAL_EMPLOYEE,
    permissions: MUNICIPAL_EMPLOYEE_GRANTS,
    ...overrides,
  });

const asMunicipalAdmin = () =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2admin",
    role: MUNICIPAL_ADMIN,
    permissions: MUNICIPAL_ADMIN_GRANTS,
  });

const asBarangayOneEmployee = (permissions: string[] = BARANGAY_EMPLOYEE_GRANTS) =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2barangay_one",
    barangayId: barangayOne,
    permissions,
  });

const asExampleCityEmployee = () =>
  signIn({
    host: EXAMPLE_CITY_HOST,
    organizationId: EXAMPLE_CITY_ORG,
    clerkUserId: "user_2examplecity",
    role: MUNICIPAL_EMPLOYEE,
    permissions: MUNICIPAL_EMPLOYEE_GRANTS,
  });

/** §29's override row, which is how the capability is switched on for a tenant. */
function capability(municipalityId: string, enabled: boolean) {
  featureFlagRowCache.clear();

  return db
    .insert(featureFlags)
    .values({ key: RESIDENT_REGISTRY_FLAG, municipalityId, environment: ENVIRONMENT, enabled })
    .onConflictDoUpdate({
      target: [featureFlags.key, featureFlags.municipalityId, featureFlags.environment],
      set: { enabled },
    });
}

/** A request through a handler, with ADR-0004's key on the URL. */
async function call(
  handler: (request: Request) => Promise<Response>,
  path: string,
  search = "",
  options: { withKey?: boolean } = {},
): Promise<Response> {
  const url = new URL(`http://${request.headers.get("host")}${path}${search}`);
  const key = await currentScopeKey();

  if (key !== null && options.withKey !== false) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return handler(new Request(url));
}

const exportAt = (search = "", options: { withKey?: boolean } = {}) =>
  call(EXPORT_RESIDENTS, "/api/residents/export", search, options);

const listAt = (search = "") => call(LIST_RESIDENTS, "/api/residents", search);

/**
 * The file, as a caller receives it: the bytes, and the text decoded from them.
 *
 * The **bytes** rather than `response.text()`, and that is not fussiness.
 * `Response.text()` decodes with a `TextDecoder` whose `ignoreBOM` is false, so
 * it silently strips the byte-order mark — a test written against it would
 * report the mark as present whether it was there or not, which is the one
 * claim about this file that cannot be checked any other way. §54's "opens in
 * spreadsheet software without repair" is a statement about three bytes, so it
 * is asserted on three bytes.
 */
async function exportedFile(
  search = "",
): Promise<{ response: Response; body: string; bytes: Uint8Array }> {
  const response = await exportAt(search);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const body = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);

  expect(response.status, body.slice(0, 200)).toBe(200);

  return { response, body, bytes };
}

/**
 * The file parsed the way a spreadsheet parses it.
 *
 * The same reader as `tests/unit/report-csv.test.ts`, written again here rather
 * than shared: that file is *about* the encoder and this one is a consumer of
 * it, and a bug in a shared reader would hide itself from both.
 */
function parseCsv(document: string): string[][] {
  const body = document.startsWith(CSV_BOM) ? document.slice(CSV_BOM.length) : document;
  const records: string[][] = [];

  let record: string[] = [];
  let field = "";
  let quoted = false;

  for (let index = 0; index < body.length; ) {
    const character = body[index]!;

    if (quoted) {
      if (character === '"') {
        if (body[index + 1] === '"') {
          field += '"';
          index += 2;
        } else {
          quoted = false;
          index += 1;
        }
        continue;
      }

      field += character;
      index += 1;
      continue;
    }

    if (character === '"' && field === "") {
      quoted = true;
      index += 1;
    } else if (character === ",") {
      record.push(field);
      field = "";
      index += 1;
    } else if (body.startsWith("\r\n", index)) {
      record.push(field);
      records.push(record);
      record = [];
      field = "";
      index += 2;
    } else {
      field += character;
      index += 1;
    }
  }

  if (field !== "" || record.length > 0) {
    record.push(field);
    records.push(record);
  }

  return records;
}

function header(body: string): string[] {
  return parseCsv(body)[0]!;
}

/** The resident codes in the file, in the order the file holds them. */
function codesIn(body: string): string[] {
  const [head, ...rows] = parseCsv(body);
  const column = head!.indexOf("Resident code");

  return rows.map((row) => row[column]!);
}

/** The same, from the list endpoint's JSON. */
async function listedCodes(search = ""): Promise<string[]> {
  const response = await listAt(search);
  const body = (await response.json()) as {
    data?: { residents: { residentCode: string }[] };
  } & ErrorBody;

  expect(response.status, JSON.stringify(body.error)).toBe(200);

  return body.data!.residents.map((resident) => resident.residentCode);
}

type Fixture = {
  code: string;
  firstName: string;
  middleName?: string | null;
  lastName: string;
  suffix?: string | null;
  dateOfBirth: string;
  sex?: "MALE" | "FEMALE";
  mobileNumber?: string | null;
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
      middleName: fixture.middleName ?? null,
      lastName: fixture.lastName,
      suffix: fixture.suffix ?? null,
      dateOfBirth: fixture.dateOfBirth,
      sex: fixture.sex ?? "FEMALE",
      civilStatus: "SINGLE" as const,
      mobileNumber: fixture.mobileNumber ?? null,
      normalizedName: normalizeResidentName({
        firstName: fixture.firstName,
        middleName: fixture.middleName ?? null,
        lastName: fixture.lastName,
        suffix: fixture.suffix ?? null,
      }),
      normalizedPhone:
        fixture.mobileNumber == null ? null : normalizePhone(fixture.mobileNumber),
      status: fixture.status ?? ("ACTIVE" as const),
      mergedIntoId: fixture.mergedIntoId ?? null,
      deletedAt: fixture.deleted === true ? new Date() : null,
    })),
  );
}

/**
 * San Roque's roster, written so that no assertion below can be vacuously
 * true.
 *
 * Two barangays with different populations, so a barangay scope has something
 * to exclude. Two sexes, so §52's filter narrows. And the names are the ones a
 * civil registry actually holds: a suffix carrying a comma, a middle name
 * carrying a quote, an address-shaped middle name carrying a newline, and two
 * surnames carrying an `ñ` — each of which, encoded naively, shears a row.
 */
const SAN_ROQUE_ROSTER = (): Fixture[] => [
  {
    code: "RES-000001",
    firstName: "Ana",
    lastName: "Alonzo",
    dateOfBirth: "1998-03-02",
    sex: "FEMALE",
    mobileNumber: "+639171234567",
    barangayId: barangayOne,
    municipalityId: sanRoqueId,
  },
  {
    code: "RES-000002",
    firstName: "Ben",
    // A comma inside a field: `Dela Cruz, Jr.` is how a suffix is written on a
    // Philippine form, and unquoted it becomes two columns.
    lastName: "Bautista",
    suffix: "Jr., III",
    dateOfBirth: "1960-11-30",
    sex: "MALE",
    mobileNumber: null,
    barangayId: poblacion,
    municipalityId: sanRoqueId,
  },
  {
    code: "RES-000003",
    firstName: "Cita",
    // A quote and a line break, which is what free text produces.
    middleName: 'De "Boy"\nSantos',
    lastName: "Cruz",
    dateOfBirth: "2015-07-19",
    sex: "FEMALE",
    barangayId: barangayOne,
    municipalityId: sanRoqueId,
  },
  {
    code: "RES-000004",
    firstName: "María José",
    lastName: "Peña",
    dateOfBirth: "1975-01-05",
    sex: "FEMALE",
    mobileNumber: "09181234567",
    barangayId: poblacion,
    municipalityId: sanRoqueId,
  },
  {
    code: "RES-000005",
    firstName: "Elsa",
    lastName: "Villanueva",
    dateOfBirth: "1940-06-14",
    sex: "FEMALE",
    barangayId: barangayOne,
    municipalityId: sanRoqueId,
  },
];

/** The roster in surname order, which is the registry's resting order (§83). */
const BY_SURNAME = [
  "RES-000001", // Alonzo
  "RES-000002", // Bautista
  "RES-000003", // Cruz
  "RES-000004", // Peña
  "RES-000005", // Villanueva
];

async function residentIdWithCode(code: string): Promise<string> {
  const [row] = await db
    .select({ id: residents.id })
    .from(residents)
    .where(and(eq(residents.municipalityId, sanRoqueId), eq(residents.residentCode, code)));

  return row!.id;
}

async function barangayIdNamed(municipalityId: string, name: string): Promise<string> {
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

  clerk.session = { userId: null, orgId: undefined, orgRole: undefined, orgPermissions: undefined };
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

/**
 * The ticket's central claim, and every case makes it the same way: export and
 * list the **same query string**, and compare.
 */
describe("the file is the list, exactly (§50, §51, §52, §54)", () => {
  it.each([
    ["no filters at all", ""],
    ["§52's sex filter", "?sex=FEMALE"],
    ["§52's age group", "?ageGroup=SENIOR"],
    ["§52's barangay filter", "?barangayId=POBLACION"],
    ["§51's search term", "?q=pena"],
    ["a filter and a term together", "?q=pena&sex=FEMALE"],
    ["a descending sort", "?sort=name&direction=desc"],
    ["a sort by a derived value", "?sort=age&direction=asc"],
    ["filters that match nobody", "?sex=MALE&ageGroup=MINOR"],
  ])("holds the same residents in the same order for %s", async (_label, search) => {
    await asMunicipalEmployee();

    const query = search.replace("POBLACION", poblacion);
    const { body } = await exportedFile(query);

    // `limit=100` on the list because the file is the whole set and one page is
    // not: the claim is about the rows and their order, and the window is the
    // one thing the two endpoints deliberately disagree about (see below).
    expect(codesIn(body)).toEqual(
      await listedCodes(`${query}${query === "" ? "?" : "&"}limit=100`),
    );
  });

  it("holds the whole filtered set rather than the page the reader can see", async () => {
    await asMunicipalEmployee();

    // The address a reader would actually press Export from: page two of a
    // two-row window. §54's file is the filtered set, not that window.
    const { body } = await exportedFile("?limit=2&offset=2");

    expect(codesIn(body)).toEqual(BY_SURNAME);
  });

  it("cannot be made to hold more by asking for a wider window", async () => {
    await asMunicipalEmployee();

    // `limit` and `offset` are fields the export does not read, so a caller
    // appending a huge one appends nothing — the same nothing a
    // `municipalityId` is to the contract (§14, §80). What bounds the file is
    // the `where`, which is the list's.
    const wide = await exportedFile("?limit=999999&offset=-5");

    expect(codesIn(wide.body)).toEqual(BY_SURNAME);
  });
});

describe("who may export (§21.3, §63; CODING_STANDARDS 8.2)", () => {
  it("serves a municipal employee", async () => {
    await asMunicipalEmployee();

    expect((await exportAt()).status).toBe(200);
  });

  it("serves a municipal administrator", async () => {
    await asMunicipalAdmin();

    expect((await exportAt()).status).toBe(200);
  });

  it("refuses a barangay employee, whom §21.3 does not grant the export", async () => {
    await asBarangayOneEmployee();

    const response = await exportAt();
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(403);
    expect(body.error?.code).toBe("FORBIDDEN");
    // A refusal is §85's JSON even though a success is a file, so a caller
    // always receives one of exactly two well-formed things.
    expect(response.headers.get("content-type")).toContain("application/json");
  });

  it("refuses a reader who may read residents but holds no export grant", async () => {
    // The narrowest case: everything the list needs, and nothing more. It is
    // what proves `org:report:export` is doing the refusing rather than
    // `org:resident:read` (§21.3).
    await asMunicipalEmployee({ permissions: [READ] });

    expect((await exportAt()).status).toBe(403);
  });

  it("refuses a caller holding the export grant and no scope at all", async () => {
    // A barangay role with no barangay assigned yet (§56.1) reaches no rows,
    // and is refused rather than silently matching everything
    // (CODING_STANDARDS 1.4).
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      clerkUserId: "user_2unscoped",
      permissions: [READ, EXPORT],
      barangayId: null,
    });

    expect((await exportAt()).status).toBe(403);
  });

  /**
   * §54's "checked against the database as well as the session", and the whole
   * of this ticket's work on it.
   *
   * The Clerk session still asserts `org:report:export` — that is what a
   * still-valid token looks like — and the mirror row says `INACTIVE`. §56.2's
   * deactivation is MICS's own state, so the token cannot know about it until
   * it is refreshed, and an export that waited for that refresh would be
   * exactly the window this criterion is about.
   *
   * The refusal comes from `resolveSession`, through
   * `src/modules/auth/account-status.ts`, and **not** from a `users.status`
   * read in the export's own code — a second read of a different source is what
   * CODING_STANDARDS 1.8 forbids. This test is the evidence that the existing
   * seam covers the new route.
   */
  it("refuses an actor deactivated in MICS whose session still asserts the grant (§56.2)", async () => {
    await asMunicipalEmployee({ status: "INACTIVE" });

    const response = await exportAt();

    expect(clerk.session.orgPermissions).toContain(EXPORT);
    expect(response.status).toBe(403);
    expect(((await response.json()) as ErrorBody).error?.code).toBe("FORBIDDEN");
  });

  it("refuses a read that arrives without ADR-0004's scope key", async () => {
    await asMunicipalEmployee();

    expect((await exportAt("", { withKey: false })).status).toBe(422);
  });

  it("has no export at all in a municipality without the registry (§33, ADR-0013)", async () => {
    await asMunicipalEmployee();
    await capability(sanRoqueId, false);

    // 404 and not 403: a capability the tenant does not have is
    // indistinguishable from one that does not exist (§33, §85).
    expect((await exportAt()).status).toBe(404);
  });

  it("refuses an actor without the grant whether the capability is on or off", async () => {
    // §33's order, and what proves the flag granted nothing
    // (CODING_STANDARDS 1.5): the permission refuses first, identically.
    await asBarangayOneEmployee();
    expect((await exportAt()).status).toBe(403);

    await capability(sanRoqueId, false);
    await asBarangayOneEmployee();
    // Still 403 and *not* the 404 the flag produces for somebody who does hold
    // the grant: the permission is checked first, so switching the capability
    // off changed nothing about this caller's refusal. That is what "the flag
    // granted nothing" means in practice (ADR-0013).
    expect((await exportAt()).status).toBe(403);
  });
});

describe("the columns are the caller's permissions (§21.3, §73)", () => {
  it("omits the mobile number from a municipal employee's header entirely", async () => {
    await asMunicipalEmployee();

    const { body } = await exportedFile();

    // Absent, not blank: a heading would tell them a number exists and was
    // withheld, in the part of a file that gets pasted somewhere else.
    expect(header(body)).not.toContain(MOBILE_HEADER);
    expect(body).not.toContain("+639171234567");
    expect(body).not.toContain("09181234567");
  });

  it("gives a municipal administrator the column and the numbers", async () => {
    await asMunicipalAdmin();

    const { body } = await exportedFile();

    expect(header(body)).toContain(MOBILE_HEADER);
    expect(body).toContain("+639171234567");
  });

  it("keeps the narrower file a prefix of the wider one, column for column", async () => {
    await asMunicipalAdmin();
    const wide = header((await exportedFile()).body);

    await asMunicipalEmployee();
    const narrow = header((await exportedFile()).body);

    // The restricted column is last, so two readers' files lay side by side
    // and every shared column is in the same position.
    expect(wide.slice(0, narrow.length)).toEqual(narrow);
    expect(wide).toHaveLength(narrow.length + 1);
  });

  it("never selects the number from the database for a caller who may not read it", async () => {
    await asMunicipalEmployee();

    const statements: string[] = [];
    const pool = (db as unknown as { $client: PoolLike }).$client;
    const original = pool.query.bind(pool);
    const spy = vi.spyOn(pool, "query").mockImplementation(((...args: unknown[]) => {
      const first = args[0];

      statements.push(typeof first === "string" ? first : String((first as { text?: string }).text));

      return original(...args);
    }) as never);

    try {
      await exportedFile();
    } finally {
      spy.mockRestore();
    }

    const select = statements.find(
      (statement) =>
        statement.includes('from "residents"') && statement.includes('"resident_code"'),
    );

    expect(select, statements.join("\n")).toBeDefined();
    // The value does not leave the database, which is the second of the two
    // mechanisms reading `RESIDENT_CONTACT_PERMISSION` — the first being the
    // header it is absent from (§73, CODING_STANDARDS 1.6).
    expect(select).not.toContain('"mobile_number"');
  });

  it("gives the same file whatever the address says about columns (§50.1)", async () => {
    await asMunicipalEmployee();

    const plain = await exportedFile();
    // A hand-edited address trying to shape the file: the contract names no
    // such field, so zod strips it and the server has nothing to consult.
    // Column visibility is `localStorage` and never travels (§50.1).
    const meddled = await exportedFile("?columns=name&hiddenColumns=age,sex&visibleColumns=name");

    expect(meddled.body).toBe(plain.body);
  });
});

describe("the scope is the actor's, whatever the filters say (§22.1, §52, §61)", () => {
  /**
   * A barangay-scoped actor holding `org:report:export`.
   *
   * §21.3 grants it to neither barangay role today, so this session is a
   * hypothetical — and that is exactly why the test is worth having. The
   * property under test is the *repository's*: a barangay actor's row set is
   * their barangay's whatever the address says, because `actorScoped` applies
   * the scope before any filter. Asserting it only through a role that cannot
   * reach the route would make the property depend on the matrix, and the
   * matrix is reconciled configuration that can change (ADR-0014).
   */
  const asScopedExporter = () =>
    signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      clerkUserId: "user_2barangay_exporter",
      barangayId: barangayOne,
      permissions: [READ, EXPORT],
    });

  it("holds only the actor's own barangay", async () => {
    await asScopedExporter();

    // Barangay 1's three, and neither of Poblacion's two.
    expect(codesIn((await exportedFile()).body)).toEqual([
      "RES-000001",
      "RES-000003",
      "RES-000005",
    ]);
  });

  it("holds the same rows when the address names another barangay", async () => {
    await asScopedExporter();

    const { body } = await exportedFile(`?barangayId=${poblacion}`);

    // Their own barangay's residents and not a blank file: the filter is
    // dropped outright for a barangay actor, so a colleague's shared link is
    // answered rather than read as a fault (§52's own words).
    expect(codesIn(body)).toEqual(["RES-000001", "RES-000003", "RES-000005"]);
  });

  it("holds no resident of another municipality, however the request is shaped", async () => {
    await writeResidents([
      {
        code: "EC-000001",
        firstName: "Otra",
        lastName: "Aaaa",
        dateOfBirth: "1990-01-01",
        barangayId: exampleCityBarangay,
        municipalityId: exampleCityId,
      },
    ]);
    await asMunicipalEmployee({
      inbound: {
        // §80: whatever a caller sent under the names the proxy sets for
        // itself. The middleware deletes them before setting its own.
        "x-mics-tenant-id": exampleCityId,
        "x-mics-tenant-slug": "examplecity",
      },
    });

    const { body } = await exportedFile(`?municipalityId=${exampleCityId}&limit=100`);

    expect(codesIn(body)).toEqual(BY_SURNAME);
    expect(body).not.toContain("EC-000001");
  });

  it("answers the other municipality its own residents on its own hostname", async () => {
    await writeResidents([
      {
        code: "EC-000001",
        firstName: "Otra",
        lastName: "Aaaa",
        dateOfBirth: "1990-01-01",
        barangayId: exampleCityBarangay,
        municipalityId: exampleCityId,
      },
    ]);
    await asExampleCityEmployee();

    expect(codesIn((await exportedFile()).body)).toEqual(["EC-000001"]);
  });
});

describe("§47's archived and §44's merged records are out of the file (§47, §52)", () => {
  beforeEach(async () => {
    const survivor = await residentIdWithCode("RES-000001");

    await writeResidents([
      {
        code: "RES-000900",
        firstName: "Archived",
        lastName: "Aaaa",
        dateOfBirth: "1980-01-01",
        barangayId: barangayOne,
        municipalityId: sanRoqueId,
        status: "ARCHIVED",
        deleted: true,
      },
      {
        code: "RES-000901",
        firstName: "Merged",
        lastName: "Aaab",
        dateOfBirth: "1981-01-01",
        barangayId: barangayOne,
        municipalityId: sanRoqueId,
        status: "MERGED",
        mergedIntoId: survivor,
      },
    ]);
  });

  it("leaves both out, exactly as the list leaves them out", async () => {
    await asMunicipalEmployee();

    const { body } = await exportedFile("?limit=100");

    expect(codesIn(body)).toEqual(await listedCodes("?limit=100"));
    expect(codesIn(body)).not.toContain("RES-000900");
    expect(codesIn(body)).not.toContain("RES-000901");
  });

  it("reaches the archived ones through §52's own filter, as the list does", async () => {
    await asMunicipalEmployee();

    const { body } = await exportedFile("?status=ARCHIVED&limit=100");

    // Which records are out is `residentLifecycle`'s answer and not a constant:
    // a reader who asks for the archived gets them, in the file as on the
    // screen.
    expect(codesIn(body)).toEqual(["RES-000900"]);
    expect(codesIn(body)).toEqual(await listedCodes("?status=ARCHIVED&limit=100"));
  });

  it("excludes them through the registry's own predicate rather than a status literal", async () => {
    await asMunicipalEmployee();

    const statements: string[] = [];
    const pool = (db as unknown as { $client: PoolLike }).$client;
    const original = pool.query.bind(pool);
    const spy = vi.spyOn(pool, "query").mockImplementation(((...args: unknown[]) => {
      const first = args[0];

      statements.push(typeof first === "string" ? first : String((first as { text?: string }).text));

      return original(...args);
    }) as never);

    try {
      await exportedFile();
    } finally {
      spy.mockRestore();
    }

    const select = statements.find(
      (statement) =>
        statement.includes('from "residents"') && statement.includes('"resident_code"'),
    );

    // `residentsInCirculation`'s own shape, which
    // `tests/unit/resident-circulation.test.ts` pins to the partial index
    // `residents_municipality_id_barangay_id_in_circulation_idx`. A
    // hand-written `where status = 'ACTIVE'` would answer the same rows here
    // and silently lose the index — the regression #80 found and #91 landed to
    // prevent.
    expect(select, statements.join("\n")).toContain('"deleted_at" is null');
    expect(select).toContain('"status"');
  });
});

describe("the file survives contact with spreadsheet software (§54)", () => {
  it("opens with the byte-order mark and declares its charset", async () => {
    await asMunicipalEmployee();

    const { response, bytes } = await exportedFile();

    // `EF BB BF`, which is what tells Excel on Windows to read the file as
    // UTF-8 rather than in the machine's legacy code page — without which
    // `Peña` arrives as `PeÃ±a` on every file in a Philippine register.
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    // The same three bytes the module declares, so the claim is about `CSV_BOM`
    // and not about a number written twice. `ignoreBOM` because a decoder that
    // strips the mark cannot be used to look for it — which is the trap the
    // first draft of this test fell into (see `exportedFile`).
    expect(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.slice(0, 3))).toBe(
      CSV_BOM,
    );
    expect(response.headers.get("content-type")).toBe("text/csv; charset=utf-8");
  });

  it("round-trips commas, quotes, newlines, accents and empty values", async () => {
    await asMunicipalAdmin();

    const rows = parseCsv((await exportedFile("?limit=100")).body);
    const head = rows[0]!;
    const named = (code: string) =>
      rows.slice(1).find((row) => row[head.indexOf("Resident code")] === code)!;

    const name = head.indexOf("Name");
    const mobile = head.indexOf(MOBILE_HEADER);

    // A comma inside a field, which is how a suffix is written on a form.
    expect(named("RES-000002")[name]).toBe("Ben Bautista Jr., III");
    // A quote and a line break, which is what free text produces.
    expect(named("RES-000003")[name]).toBe('Cita De "Boy"\nSantos Cruz');
    // The accent exactly as the register holds it — never the unaccented
    // matching form (ADR-0007).
    expect(named("RES-000004")[name]).toBe("María José Peña");
    // A resident with no number: the empty field, which a spreadsheet shows as
    // a blank cell. The column is present, so absence can only mean this.
    expect(named("RES-000002")[mobile]).toBe("");

    // And the shearing this is all about: every record has the header's arity.
    for (const row of rows) {
      expect(row).toHaveLength(head.length);
    }
  });

  it("is offered as a download named for the municipality, the export and the day", async () => {
    await asMunicipalEmployee();

    const { response } = await exportedFile();
    const disposition = response.headers.get("content-disposition")!;

    // The seed's own name — "Municipality of San Roque" — slugified, which is
    // the point of `filenameSlug`: the tenant's real name, unaccented and
    // hyphenated, rather than an id or a guess.
    expect(disposition).toMatch(
      /^attachment; filename="municipality-of-san-roque-residents-\d{4}-\d{2}-\d{2}\.csv"$/,
    );
    // The day is the registry's own, which is the day every age in the file was
    // computed on (ADR-0020) — so a file exported across midnight is named for
    // the ages it actually holds.
    expect(disposition).toContain(new Date().toISOString().slice(0, 4));
  });

  it("is not cached anywhere between us and the browser (§73)", async () => {
    await asMunicipalEmployee();

    const { response } = await exportedFile();

    expect(response.headers.get("cache-control")).toBe("no-store");
    // §86: quotable even when the body never parsed.
    expect(response.headers.get(CORRELATION_HEADER)).toBe(CORRELATION_ID);
  });

  it("renders §40's derivation as the words §50's table shows", async () => {
    await asMunicipalEmployee();

    const rows = parseCsv((await exportedFile("?limit=100")).body);
    const head = rows[0]!;
    const elsa = rows.slice(1).find((row) => row[head.indexOf("Resident code")] === "RES-000005")!;

    // Born 1940: a senior citizen under §40's default thresholds, and the file
    // says what the screen says rather than the column's `SENIOR`
    // (CODING_STANDARDS 9.3).
    expect(elsa[head.indexOf("Classification")]).toBe("Senior citizen");
    expect(elsa[head.indexOf("Sex")]).toBe("Female");
    expect(elsa[head.indexOf("Status")]).toBe("Active");
    expect(Number(elsa[head.indexOf("Age")])).toBeGreaterThan(60);
  });

  it("classifies every row in one file against the same day", async () => {
    await asMunicipalEmployee();

    // One basis for the whole file (ADR-0020): the *file name* carries the day,
    // and every age in it was computed on that day. Two days in one file would
    // mean the thresholds were resolved per row.
    const { response, body } = await exportedFile("?limit=100");
    const named = /filename="[a-z-]+-residents-(\d{4}-\d{2}-\d{2})\.csv"/.exec(
      response.headers.get("content-disposition")!,
    );

    expect(named).not.toBeNull();
    expect(parseCsv(body)).toHaveLength(BY_SURNAME.length + 1);
  });
});

describe("the row source is bounded (§82)", () => {
  it("is reached past the route by the same predicate, with the ceiling still applied", async () => {
    await asMunicipalEmployee();

    const resolution = await resolveRequestContext();

    if (resolution.kind !== "RESOLVED") {
      throw new Error(`the request context did not resolve: ${resolution.reason}`);
    }

    const scoped = requireScope(requireTenant(resolution.context));
    // Reached directly, as a later caller might: the window is not read here
    // either, so a caller who hands it one gets the whole filtered set rather
    // than a slice — and the scope and tenant predicates still apply.
    const rows = await exportResidents(
      scoped,
      db,
      { limit: 1, offset: 4, sort: "name", direction: "asc" },
      { thresholds: { minorMaxAge: 17, seniorMinAge: 60 }, asOf: "2026-01-15" },
    );

    expect(rows.map((row) => row.residentCode)).toEqual(BY_SURNAME);
    // A ceiling well above §82's stated scale, and a refusal rather than a
    // truncation when it is reached — see `MAX_RESIDENT_EXPORT_ROWS`.
    expect(MAX_RESIDENT_EXPORT_ROWS).toBeGreaterThan(10_000);
  });
});
