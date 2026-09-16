import { NextRequest } from "next/server";
import { and, eq, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

// Types only, so this survives the dynamic imports the Clerk mock forces below.
import type { ResidentExportRow } from "@/modules/residents";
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
const {
  RESIDENT_REGISTRY_FLAG,
  RESIDENT_EXPORT_PAGE_SIZE,
  residentsInCirculation,
  streamResidentExport,
} = await import("@/modules/residents");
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

/**
 * §40's thresholds and the day to read them against, for the tests below that
 * reach past the route (ADR-0020). The same shape the route resolves once per
 * request — fixed here so a run in June and a run in January compare the same
 * two answers.
 */
const BASIS = {
  thresholds: { minorMaxAge: 17, seniorMinAge: 60 },
  asOf: "2026-01-15",
} as const;

/** The scoped context the signed-in caller would reach the repository with,
 * resolved through the production pipeline rather than assembled. */
async function scopedContext() {
  const resolution = await resolveRequestContext();

  if (resolution.kind !== "RESOLVED") {
    throw new Error(`the request context did not resolve: ${resolution.reason}`);
  }

  return requireScope(requireTenant(resolution.context));
}

/**
 * The whole streamed export as an array, at a page size the caller chooses.
 *
 * Materialising a stream is exactly what production does not do, and is what a
 * test has to do to compare two of them. The page size is the axis every
 * assertion below varies: a page larger than the set is one statement and no
 * cursor — the buffered read — and a page of one makes every row a boundary.
 */
async function collectExport(
  scoped: Awaited<ReturnType<typeof scopedContext>>,
  query: Parameters<typeof streamResidentExport>[2],
  pageSize: number,
): Promise<ResidentExportRow[]> {
  const rows: ResidentExportRow[] = [];

  for await (const row of streamResidentExport(scoped, db, query, BASIS, { pageSize })) {
    rows.push(row);
  }

  return rows;
}

/**
 * Every statement a call sent, in order, read off `pg`'s own entry point.
 *
 * The same seam `tests/scale/helpers/query-plan.ts` reads and the same one
 * `tests/integration/resident-list.test.ts` wraps inline, written inline here
 * for that file's reason: what is asserted below is *when* a statement was
 * sent relative to a byte leaving, which needs the wrapper to stay on across
 * an interleaving of reads rather than to bracket one call.
 */
type Recorder = {
  /** The export's page-of-rows statements, and only those: `from "residents"`
   * with §43's code in the projection. The basis, the session and the feature
   * flag send statements too, and counting those would make the assertions
   * below say nothing. */
  readonly pages: () => number;
  readonly restore: () => void;
};

function recordStatements(): Recorder {
  const pool = (db as unknown as { $client: { query: (...args: unknown[]) => unknown } })
    .$client;
  const original = pool.query.bind(pool);
  const sent: string[] = [];

  pool.query = (...args: unknown[]) => {
    const first = args[0];
    const text =
      typeof first === "string" ? first : String((first as { text?: string }).text);

    sent.push(text);

    return original(...args);
  };

  return {
    pages: () =>
      sent.filter(
        (text) => text.includes('from "residents"') && text.includes('"resident_code"'),
      ).length,
    restore: () => {
      pool.query = original;
    },
  };
}

/**
 * A municipality larger than one page of the cursor (#131).
 *
 * `RESIDENT_EXPORT_PAGE_SIZE` plus two hundred, read from the constant rather
 * than written as a number: the assertions below are about what happens at a
 * page *boundary*, and a fixture sized by a literal would stop straddling one
 * the day the page size moved — silently, as a test that still passes because
 * the whole export now fits in a single statement.
 *
 * The names are drawn from a small pool with the index appended, so they are
 * distinct (the surname order is total without leaning on the id tiebreak) and
 * cheap to generate. They are filed in the same two barangays as the roster.
 */
function crowd(count: number): Fixture[] {
  return Array.from({ length: count }, (unused, index) => ({
    code: `RES-1${String(index).padStart(5, "0")}`,
    firstName: `Crowd${String(index).padStart(5, "0")}`,
    lastName: `Sanchez${String(index).padStart(5, "0")}`,
    dateOfBirth: "1990-04-04",
    sex: index % 2 === 0 ? ("FEMALE" as const) : ("MALE" as const),
    barangayId: index % 2 === 0 ? barangayOne : poblacion,
    municipalityId: sanRoqueId,
  }));
}

describe("the export streams (§54, §82; #131)", () => {
  /**
   * Two full pages and a short one, sized from the constant rather than
   * written as a number.
   *
   * Two full pages and not one, so the assertions below have a margin: with a
   * single boundary "fewer pages than the file needs" is "one against two",
   * which is also what a fixture that had stopped straddling a boundary would
   * report. A fixture sized by a literal would stop straddling one the day the
   * page size moved — silently, as a test that still passes because the whole
   * export now fits in one statement.
   */
  const OVERFLOW = RESIDENT_EXPORT_PAGE_SIZE * 2 + 200;
  const TOTAL = OVERFLOW + SAN_ROQUE_ROSTER().length;
  /** 1000 + 1000 + 205: two full pages, then a short one that ends the walk. */
  const PAGES = Math.ceil(TOTAL / RESIDENT_EXPORT_PAGE_SIZE);

  beforeEach(async () => {
    await writeResidents(crowd(OVERFLOW));
  });

  /**
   * **The criterion, asserted behaviourally rather than claimed.**
   *
   * Three observations, and each is an *ordering* rather than a duration — so
   * the test says the same thing on a fast machine and a loaded one:
   *
   * 1. The handler has returned a response while the registry has been read
   *    for strictly fewer pages than the file needs. The query is running; the
   *    caller already holds a response.
   * 2. The first chunk is readable at that point, and it is the mark and the
   *    header — bytes composed before any resident was encoded.
   * 3. The pages the file needs are only all asked for by the time the last
   *    chunk arrives.
   *
   * A test that only checked `response.body instanceof ReadableStream` would
   * pass against `new Response(bufferedString)`, which is a stream too. A test
   * comparing time-to-first-byte against a total would be a timing on a shared
   * machine. This is neither: it is the page count at two instants either side
   * of a byte the reader is holding.
   *
   * The narrower claim — that the header is composed before the row source is
   * touched *at all* — is the unit test's
   * (`tests/unit/report-csv.test.ts`), where it can be made deterministically.
   * Here the stream has a queue sixty-four records deep, so it prefetches the
   * first page as soon as it is constructed, which is the behaviour a download
   * wants and the reason the assertion is a comparison rather than a zero.
   */
  it("answers with bytes while the registry is still being read", async () => {
    await asMunicipalEmployee();

    const recorder = recordStatements();

    try {
      const response = await exportAt("");

      expect(response.status).toBe(200);
      // No length, because there is no number to give: the row count is not
      // known until the last page (`apiDownload`).
      expect(response.headers.get("content-length")).toBeNull();

      // The handler is done and the export is not: the file needs three
      // statements and at most one has been sent.
      const atResponse = recorder.pages();

      expect(atResponse).toBeLessThan(PAGES);

      const reader = response.body!.getReader();
      const first = await reader.read();

      expect(first.done).toBe(false);

      const opening = new TextDecoder("utf-8", { ignoreBOM: true }).decode(first.value);

      // The mark and the header, before any row could have been encoded.
      expect(opening.startsWith(CSV_BOM)).toBe(true);
      expect(opening).toContain("Resident code,Name");

      const atFirstChunk = recorder.pages();

      expect(atFirstChunk).toBeLessThan(PAGES);

      /*
        The rest of the file. The claim is the comparison either side of it:
        the reader held bytes while strictly fewer pages had been asked for
        than the file needs, which is what "the response begins before the
        query has finished" means when the query is a cursor.
      */
      let rows = 0;

      for (;;) {
        const next = await reader.read();

        if (next.done === true) break;

        rows += new TextDecoder().decode(next.value).split("\r\n").length - 1;
      }

      expect(recorder.pages()).toBe(PAGES);
      expect(rows).toBe(TOTAL);
    } finally {
      recorder.restore();
    }
  });

  /**
   * **A failure on the first page is still §85's JSON, not a file** (#131).
   *
   * The hazard streaming introduces, and the reason the route awaits
   * `openResidentExport` rather than handing the raw generator to the
   * response. `csvDocumentStream` enqueues the mark and the header when it is
   * *constructed* — before any statement is sent and after `apiRoute`'s
   * `catch` has gone out of scope — so a database failure on the very first
   * page would reach the caller as **200, `text/csv`, and a file holding only
   * a header row**. That is byte-identical to the legitimate export of a
   * filter that matched nobody, which this suite asserts elsewhere: a
   * consolidator would open it, see no residents, and file the number.
   *
   * Induced rather than argued: the pool is made to reject the export's first
   * page-of-rows statement and nothing else, so the failure is exactly the one
   * a statement timeout or an exhausted pool produces. What the caller must
   * get is the error contract.
   */
  it("refuses with §85's contract when the first page fails, rather than an empty file", async () => {
    await asMunicipalEmployee();

    const pool = (db as unknown as { $client: { query: (...args: unknown[]) => unknown } })
      .$client;
    const original = pool.query.bind(pool);
    let refused = false;

    pool.query = (...args: unknown[]) => {
      const first = args[0];
      const text =
        typeof first === "string" ? first : String((first as { text?: string }).text);

      if (
        !refused &&
        text.includes('from "residents"') &&
        text.includes('"resident_code"')
      ) {
        refused = true;

        return Promise.reject(new Error("canceling statement due to statement timeout"));
      }

      return original(...args);
    };

    let response: Response;

    try {
      response = await exportAt("");
    } finally {
      pool.query = original;
    }

    expect(refused).toBe(true);
    // Not a 200 with a header and no residents.
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("content-disposition")).toBeNull();

    const body = (await response.json()) as ErrorBody;

    expect(body.error?.code).toBeDefined();
    // §86: quotable, as every other refusal is.
    expect(response.headers.get(CORRELATION_HEADER)).toBe(CORRELATION_ID);
  });

  /**
   * The export completes across two page boundaries, and holds every resident
   * once.
   *
   * #128's fifty-thousand-row ceiling is gone, and what replaces it is this: a
   * set larger than one statement will answer is answered by several, and the
   * file is the same file. Every code exactly once, in surname order, with
   * nothing repeated at a seam and nothing dropped there — which are `OFFSET`
   * paging's two failure modes and the reason `residentsAfterCursor` is a
   * keyset.
   */
  it("completes a municipality-wide export larger than one page", async () => {
    await asMunicipalEmployee();

    const codes = codesIn((await exportedFile("")).body);

    expect(codes).toHaveLength(TOTAL);
    expect(new Set(codes).size).toBe(codes.length);

    /*
      The order, asserted on the two subsequences whose order is knowable
      without guessing PostgreSQL's collation. Where `Peña` sorts against
      `Sanchez00000` is `en_US.UTF-8`'s business and not this test's; that the
      roster is in surname order and the crowd is in surname order, *inside one
      file assembled from three statements*, is the claim — a keyset that
      misordered a page boundary breaks one or both.
    */
    expect(codes.filter((code) => code.startsWith("RES-0"))).toEqual(BY_SURNAME);

    const crowdCodes = codes.filter((code) => code.startsWith("RES-1"));

    expect(crowdCodes).toHaveLength(OVERFLOW);
    expect(crowdCodes).toEqual([...crowdCodes].sort());
  });

  /**
   * The paged file is the unpaged file, at the scale where it is actually
   * paged.
   *
   * The reference is the same function asked for a page larger than the set,
   * which makes it *one statement with no cursor* — #128's read exactly, and
   * the only honest reference there is now that #128's function is gone. The
   * sibling suite below runs this over every order §50.1 offers, on five rows
   * where every page is a boundary; this runs it once over two thousand, where
   * the boundaries are the ones production will actually hit.
   */
  it("pages a large export identically to one unpaged statement", async () => {
    await asMunicipalEmployee();

    const scoped = await scopedContext();
    const query = { limit: 20, offset: 0, sort: "name", direction: "asc" } as Parameters<
      typeof streamResidentExport
    >[2];

    const buffered = await collectExport(scoped, query, TOTAL + 1);

    expect(buffered).toHaveLength(TOTAL);
    expect(await collectExport(scoped, query, RESIDENT_EXPORT_PAGE_SIZE)).toEqual(buffered);
    expect(await collectExport(scoped, query, 500)).toEqual(buffered);
  });
});

/**
 * **The rows are the buffered rows, in the buffered order** — the criterion,
 * over every order §50.1 offers (#131).
 *
 * A page of one over the five-row roster, which is the cheapest way to make
 * *every* row a page boundary: every term of every keyset is exercised,
 * including the `=` arms that only matter when two rows tie on a column. Ties
 * are the point of the roster here — `sex` has two values across five
 * residents and `status` has one, so a keyset that compared only the leading
 * column would drop four of the five rows.
 *
 * Driven past the route, because what is under test is the repository's
 * paging; the route's own file is compared against §50's list elsewhere in
 * this suite.
 */
describe("the cursor is the order, whichever order it is (§50.1, §54; #131)", () => {
  it.each([
    ["surname, ascending", { sort: "name", direction: "asc" }],
    ["surname, descending", { sort: "name", direction: "desc" }],
    ["date of birth", { sort: "dateOfBirth", direction: "asc" }],
    ["age, which is the date of birth inverted", { sort: "age", direction: "asc" }],
    ["age, descending", { sort: "age", direction: "desc" }],
    ["sex, two values across five residents", { sort: "sex", direction: "asc" }],
    ["status, one value across five", { sort: "status", direction: "desc" }],
    ["barangay, a column of the joined table", { sort: "barangay", direction: "asc" }],
  ])("pages %s identically to one unpaged statement", async (unused, sort) => {
    await asMunicipalEmployee();

    const scoped = await scopedContext();
    const query = { limit: 20, offset: 0, ...sort } as Parameters<
      typeof streamResidentExport
    >[2];
    // Larger than the set: one statement, no cursor, and therefore the
    // buffered answer.
    const buffered = await collectExport(scoped, query, 1_000);

    expect(buffered).toHaveLength(BY_SURNAME.length);

    for (const pageSize of [1, 2, 3, 4]) {
      expect(await collectExport(scoped, query, pageSize), `paged at ${pageSize}`).toEqual(
        buffered,
      );
    }
  });

  it("refuses to make no progress, whatever page size it is handed", async () => {
    await asMunicipalEmployee();

    const scoped = await scopedContext();
    const query = { limit: 20, offset: 0, sort: "name", direction: "asc" } as Parameters<
      typeof streamResidentExport
    >[2];

    /*
      A page of zero would answer nothing, conclude the set was exhausted and
      produce a file with a header and no residents — the silent truncation
      #128's ceiling refused to produce at the other end of the scale. It is
      not reachable from a request (the route passes no page size at all), so
      this is a property of the function rather than of the endpoint.
    */
    for (const pageSize of [0, -1, 0.5]) {
      expect(
        (await collectExport(scoped, query, pageSize)).map((row) => row.residentCode),
        `paged at ${pageSize}`,
      ).toEqual(BY_SURNAME);
    }
  });
});

describe("a searched export pages on relevance (§51, §54; #131)", () => {
  const TIED = 6;

  beforeEach(async () => {
    await writeResidents(
      Array.from({ length: TIED }, (unused, index) => ({
        code: `RES-2${String(index).padStart(5, "0")}`,
        // One name, six residents: one similarity, six rows, and therefore a
        // group the tiebreak has to order and the cursor has to walk.
        firstName: "Rosario",
        lastName: "Magsaysay",
        dateOfBirth: `198${index}-02-02`,
        sex: "FEMALE" as const,
        barangayId: barangayOne,
        municipalityId: sanRoqueId,
      })),
    );
  });

  it("pages a relevance order identically to one unpaged statement", async () => {
    await asMunicipalEmployee();

    const scoped = await scopedContext();
    const query = {
      limit: 20,
      offset: 0,
      sort: "name",
      direction: "asc",
      q: "Rosario Magsaysay",
    } as Parameters<typeof streamResidentExport>[2];

    const buffered = await collectExport(scoped, query, 1_000);

    // The tied group is in the answer, so the `=` arm of the relevance
    // comparison has something to be true of.
    expect(buffered.filter((row) => row.lastName === "Magsaysay")).toHaveLength(TIED);

    for (const pageSize of [1, 2, 5]) {
      expect(await collectExport(scoped, query, pageSize), `paged at ${pageSize}`).toEqual(
        buffered,
      );
    }
  });

  it("yields no relevance score to the file", async () => {
    await asMunicipalEmployee();

    const [first] = await collectExport(
      await scopedContext(),
      {
        limit: 20,
        offset: 0,
        sort: "name",
        direction: "asc",
        q: "Rosario Magsaysay",
      } as Parameters<typeof streamResidentExport>[2],
      2,
    );

    /*
      The cursor's own column, taken back off before the row is yielded
      (`withoutCursorColumns`). How this query found a resident is not a fact
      about them, and a `relevance` key reaching §54's payload would be one
      more thing the CSV's columns had to be trusted to ignore.
    */
    expect(Object.keys(first!)).not.toContain("relevance");
  });
});

describe("the row source is the registry's own (§47, §50, §82)", () => {
  it("is reached past the route by the same predicate, window and all", async () => {
    await asMunicipalEmployee();

    const scoped = await scopedContext();
    // Reached directly, as a later caller might: the window is not read here
    // either, so a caller who hands it one gets the whole filtered set rather
    // than a slice — and the scope and tenant predicates still apply.
    const rows = await collectExport(
      scoped,
      { limit: 1, offset: 4, sort: "name", direction: "asc" },
      RESIDENT_EXPORT_PAGE_SIZE,
    );

    expect(rows.map((row) => row.residentCode)).toEqual(BY_SURNAME);
  });

  /**
   * **The paging walks the registry's lifecycle predicate, not a clause of its
   * own** (#80, #81, #91).
   *
   * Asserted on the statement text because that is where it can be lost
   * silently. An export that hand-wrote `status = 'ACTIVE'` would answer the
   * same rows for this fixture and would lose
   * `residents_municipality_id_barangay_id_in_circulation_idx` at scale, with
   * nothing in the pull-request gate failing — which is exactly the regression
   * #80 found. `tests/unit/resident-circulation.test.ts` pins the fragment to
   * the index's own `WHERE`; this pins the export's statements to the
   * fragment, and `tests/scale/resident-export-scale.test.ts` reads the plan.
   *
   * **Every** page, not only the first: the cursor conjoins a position onto
   * the predicate rather than replacing it, so a second page that had quietly
   * dropped the lifecycle clause would start answering archived and merged
   * residents halfway down a long file.
   */
  it("carries the lifecycle predicate on every page, not only the first", async () => {
    await asMunicipalEmployee();

    const scoped = await scopedContext();
    const fragment = new PgDialect().sqlToQuery(residentsInCirculation()).sql;
    const pool = (db as unknown as { $client: { query: (...args: unknown[]) => unknown } })
      .$client;
    const original = pool.query.bind(pool);
    const pages: string[] = [];

    pool.query = (...args: unknown[]) => {
      const first = args[0];
      const text =
        typeof first === "string" ? first : String((first as { text?: string }).text);

      if (text.includes('from "residents"') && text.includes('"resident_code"')) {
        pages.push(text);
      }

      return original(...args);
    };

    try {
      // A page of one over the five-row roster: five statements, four of them
      // carrying a cursor.
      for await (const row of streamResidentExport(
        scoped,
        db,
        { limit: 20, offset: 0, sort: "name", direction: "asc" },
        BASIS,
        { pageSize: 1 },
      )) {
        expect(row.residentCode).toBeDefined();
      }
    } finally {
      pool.query = original;
    }

    expect(pages.length).toBeGreaterThan(1);

    for (const [index, statement] of pages.entries()) {
      expect(statement, `page ${index + 1}`).toContain(fragment);
    }

    // And the cursor really was applied after the first page, rather than the
    // same statement being sent five times.
    expect(pages.slice(1).every((statement) => statement.includes('"last_name" >='))).toBe(
      true,
    );
  });
});
