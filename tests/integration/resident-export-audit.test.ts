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
 * Ticket #132 end to end (PRD §21.3, §22.1, §33, §46, §54, §64, §73, §82,
 * §85): **every export is accounted for afterwards**, and the entry that
 * accounts for it is written before a byte of the file is returned.
 *
 * It runs against the local Postgres through the real route handlers, so §62's
 * pipeline, §21.3's permissions, §22.1's scope, §33's gate and §85's error
 * contract are the production ones. Clerk is the one thing faked, at the SDK
 * boundary (§16.1). The harness is `tests/integration/resident-export.test.ts`'s,
 * because the subject is the same route and a second shape of fixture would be
 * a second registry to keep in step.
 *
 * ## What only this suite can prove
 *
 * Three of the ticket's claims are about *ordering and count*, and none of
 * them can be made without running the real handler:
 *
 * 1. **The entry exists before the body is read.** Asserted by calling the
 *    handler, holding the `Response`, and reading the trail *without touching
 *    `response.body`* — the stream has produced nothing at that moment, so an
 *    entry found there was written before the file was.
 * 2. **The count equals the data rows in the file**, compared against the CSV
 *    the same request actually returned rather than against a number this file
 *    wrote down.
 * 3. **A refusal writes nothing and a failure writes no second entry** — over
 *    the real authorizer, including the MICS-deactivated actor, who is refused
 *    at the session seam before §132's code runs at all (CODING_STANDARDS 1.8;
 *    there is deliberately no second `users.status` read in the export).
 *
 * ## The count and the file cannot drift apart
 *
 * `countResidentExport` and `streamResidentExport` compose their predicate with
 * the same private `residentSelection`, and "the same function" is a claim a
 * comment cannot keep true. So the first block below exports under a spread of
 * filters and asserts the recorded count against the rows of the file each one
 * produced: a predicate that diverged would fail here rather than be noticed
 * by a reader of the trail months later.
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
const { RESIDENT_REGISTRY_FLAG } = await import("@/modules/residents");
const { normalizePhone, normalizeResidentName } = await import(
  "@/modules/residents/normalization"
);
const { CSV_BOM } = await import("@/modules/reports");
const { GET: EXPORT_RESIDENTS } = await import("@/app/api/residents/export/route");
const { GET: AUDIT_TRAIL } = await import("@/app/api/audit-logs/route");
const { REPORT_EXPORT_ENTITY_TYPE, RESIDENT_EXPORT_ACTION } = await import(
  "@/modules/reports"
);
const { auditActionLabel, auditActionSummary, auditEntityLabel } = await import(
  "@/modules/audit/contract"
);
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
/** §46's grant, so the viewer's own route can be asked what a reader is shown. */
const AUDIT_READ = "org:audit:read";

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
/** The tenant's administrator holds every organization permission — §46's
 * included, which is what lets this file read the trail back through the
 * municipality's own viewer rather than out of the table. */
const MUNICIPAL_ADMIN_GRANTS = [READ, UPDATE, EXPORT, AUDIT_READ];

/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT = "test";

let sanRoqueId = "";
let exampleCityId = "";
let barangayOne = "";
let poblacion = "";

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

  [barangayOne, poblacion] = await Promise.all([
    barangayIdNamed(sanRoqueId, "Barangay 1"),
    barangayIdNamed(sanRoqueId, "Poblacion"),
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
/* -------------------------------------------------------------------------
 * Reading the trail back
 * ---------------------------------------------------------------------- */

type StoredEntry = {
  id: string;
  entityType: string;
  entityId: string | null;
  action: string;
  actorId: string | null;
  actorRole: string | null;
  barangayId: string | null;
  municipalityId: string | null;
  correlationId: string | null;
  newValues: unknown;
  changedFields: string[] | null;
};

/**
 * Every export entry in the trail, oldest first.
 *
 * Read straight from the table rather than through the viewer, because the
 * claims in this file are about *what was written and when* — a route would
 * add §73's restriction and §46's paging between the assertion and the fact.
 * The viewer gets its own block at the end, which is where the reader-facing
 * question belongs.
 *
 * Filtered to §54's action rather than counted wholesale: the fixtures below
 * register nobody, but a suite that asserted on "the number of audit rows"
 * would start failing the day the seed writes one.
 */
async function exportEntries(): Promise<StoredEntry[]> {
  return (await db
    .select({
      id: auditLogs.id,
      entityType: auditLogs.entityType,
      entityId: auditLogs.entityId,
      action: auditLogs.action,
      actorId: auditLogs.actorId,
      actorRole: auditLogs.actorRole,
      barangayId: auditLogs.barangayId,
      municipalityId: auditLogs.municipalityId,
      correlationId: auditLogs.correlationId,
      newValues: auditLogs.newValues,
      changedFields: auditLogs.changedFields,
    })
    .from(auditLogs)
    .where(eq(auditLogs.action, RESIDENT_EXPORT_ACTION))
    .orderBy(auditLogs.createdAt)) as StoredEntry[];
}

/** The one entry §54's export just wrote, and a failure that names how many
 * there were instead if it is not exactly one. */
async function onlyExportEntry(): Promise<StoredEntry> {
  const entries = await exportEntries();

  expect(entries.map((entry) => entry.action)).toEqual([RESIDENT_EXPORT_ACTION]);

  return entries[0]!;
}

/** The recorded diff as the flat bag of keys the writer built. */
function recorded(entry: StoredEntry): Record<string, unknown> {
  return entry.newValues as Record<string, unknown>;
}

/** The data rows of the file — everything under the header. */
function dataRows(body: string): string[][] {
  return parseCsv(body).slice(1);
}

/* -------------------------------------------------------------------------
 * The count, against the file it describes
 * ---------------------------------------------------------------------- */

describe("the recorded count is the rows the file holds (§46, §54)", () => {
  it.each([
    ["no filters at all", ""],
    ["§52's sex filter", "?sex=FEMALE"],
    ["§52's age group", "?ageGroup=SENIOR"],
    ["§52's barangay filter", "?barangayId=POBLACION"],
    ["§51's search term", "?q=pena"],
    ["a filter and a term together", "?q=pena&sex=FEMALE"],
    ["filters that match nobody", "?sex=MALE&ageGroup=MINOR"],
    ["a window the export ignores", "?limit=1&offset=3"],
  ])("agrees with the file for %s", async (_label, search) => {
    await asMunicipalEmployee();

    const query = search.replace("POBLACION", poblacion);
    const { body } = await exportedFile(query);
    const entry = await onlyExportEntry();

    /*
      The count against the rows of the file this very request returned, not
      against a number written down here. `countResidentExport` and
      `streamResidentExport` build their predicate with the same private
      `residentSelection`, and this is what holds them to it: a divergence
      between the counted set and the streamed set fails here.
    */
    expect(recorded(entry).residentCount).toBe(dataRows(body).length);
  });

  it("counts nobody as zero rather than omitting the field", async () => {
    await asMunicipalEmployee();

    const { body } = await exportedFile("?sex=MALE&ageGroup=MINOR");

    expect(dataRows(body)).toEqual([]);

    const entry = await onlyExportEntry();

    // Zero is a fact about the release and has to survive into the entry:
    // `buildAuditDiff` drops a value that did not move, and a count of nobody
    // must not be read as one of those.
    expect(recorded(entry).residentCount).toBe(0);
    expect(entry.changedFields).toContain("residentCount");
  });

  it("counts the whole filtered set and not the window the caller asked for", async () => {
    await asMunicipalEmployee();

    // §54's file is the whole filtered set; `limit` and `offset` take no part.
    const { body } = await exportedFile("?limit=1&offset=3");
    const entry = await onlyExportEntry();

    expect(dataRows(body)).toHaveLength(SAN_ROQUE_ROSTER().length);
    expect(recorded(entry).residentCount).toBe(SAN_ROQUE_ROSTER().length);
    // And the window is not recorded at all — recording it would claim a bound
    // the file did not have.
    expect(entry.changedFields).not.toContain("filter.limit");
    expect(entry.changedFields).not.toContain("filter.offset");
  });
});

/* -------------------------------------------------------------------------
 * Written before the bytes
 * ---------------------------------------------------------------------- */

describe("the entry is written before the response body is returned (§46)", () => {
  it("is already in the trail while the file is still unread", async () => {
    await asMunicipalEmployee();

    const response = await exportAt();

    expect(response.status).toBe(200);

    /*
      The assertion of the ticket's second criterion, and the reason it is made
      here rather than inferred from where the call sits in the handler: at
      this moment `response.body` has not been read, so `csvDocumentStream` has
      enqueued nothing and `streamResidentExport` has yielded nothing to the
      reader. An entry found now was written before the file was produced.
    */
    const entry = await onlyExportEntry();

    expect(recorded(entry).residentCount).toBe(SAN_ROQUE_ROSTER().length);

    // And the file really was still to come: it arrives complete afterwards.
    const body = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      new Uint8Array(await response.arrayBuffer()),
    );

    expect(dataRows(body)).toHaveLength(SAN_ROQUE_ROSTER().length);
  });

  it("survives a reader who cancels the download without taking the file", async () => {
    await asMunicipalEmployee();

    const response = await exportAt();

    // The download abandoned before a byte is taken — which is exactly the
    // case §46 wants an entry for. The rows the reader did receive are none,
    // and the entry still accounts for the release that was authorised.
    await response.body!.cancel();

    const entry = await onlyExportEntry();

    expect(recorded(entry).residentCount).toBe(SAN_ROQUE_ROSTER().length);
  });

  it("writes no second entry when the stream is consumed", async () => {
    await asMunicipalEmployee();

    await exportedFile();

    // Nothing on the stream's side writes at all: the file being produced —
    // or abandoned part-way — cannot append a second row.
    expect(await exportEntries()).toHaveLength(1);
  });

  it("writes one entry per export and no more", async () => {
    await asMunicipalEmployee();

    await exportedFile();
    await asMunicipalEmployee();
    await exportedFile("?sex=FEMALE");

    const entries = await exportEntries();

    expect(entries).toHaveLength(2);
    // The second is the filtered one, so the two entries describe two
    // different releases rather than one written twice.
    expect(recorded(entries[0]!)["filter.sex"]).toBeUndefined();
    expect(recorded(entries[1]!)["filter.sex"]).toBe("FEMALE");
  });
});

/* -------------------------------------------------------------------------
 * A refused export writes nothing
 * ---------------------------------------------------------------------- */

describe("a refused export writes no entry at all (§21.3, §22.1, §33, §46)", () => {
  it("writes nothing for a role without §21.3's export grant", async () => {
    // §21.3 gives the barangay employee `org:report:read` and not
    // `org:report:export`, which is the role §54 excludes.
    await asBarangayOneEmployee();

    const response = await exportAt();

    expect(response.status).toBe(403);
    expect(await exportEntries()).toEqual([]);
  });

  it("writes nothing for an actor with no scope assigned yet (§56.1)", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      clerkUserId: "user_2unscoped",
      role: MUNICIPAL_EMPLOYEE,
      permissions: MUNICIPAL_EMPLOYEE_GRANTS,
    });
    await db.delete(users);

    const response = await exportAt();

    // 404 rather than 403: with no mirror row there is no membership to read a
    // scope from, and §85 does not distinguish "you may not" from "there is
    // nothing here" to a caller who cannot be placed in the tenant.
    expect(response.status).toBe(404);
    expect(await exportEntries()).toEqual([]);
  });

  it("writes nothing when §33's capability is off for the tenant", async () => {
    await asMunicipalEmployee();
    await capability(sanRoqueId, false);

    const response = await exportAt();

    expect(response.status).toBe(404);
    expect(await exportEntries()).toEqual([]);
  });

  it("writes nothing for a MICS-deactivated actor holding a valid session (§56.2)", async () => {
    /*
      The case CODING_STANDARDS 1.8 shapes: Clerk still asserts
      `org:report:export` on the token, and the mirror row says `INACTIVE`.
      The refusal is `resolveSession`'s, at the session seam, *before* the
      route's authorizer and long before #132's write — there is deliberately
      no second `users.status` read in the export, and this is the test that
      the existing seam covers it.
    */
    await asMunicipalEmployee({ status: "INACTIVE" });

    const response = await exportAt();

    expect(response.status).toBe(403);
    expect(await exportEntries()).toEqual([]);
  });

  it("writes nothing for a caller who cannot prove their scope (ADR-0004)", async () => {
    await asMunicipalEmployee();

    const response = await exportAt("", { withKey: false });

    // 422, which is ADR-0004's own answer to a request that cannot prove the
    // scope it was rendered under — the same code the export's own suite pins.
    expect(response.status).toBe(422);
    expect(await exportEntries()).toEqual([]);
  });
});

/* -------------------------------------------------------------------------
 * What the entry carries
 * ---------------------------------------------------------------------- */

describe("the entry names the actor, the filters and the resolved scope (§46)", () => {
  it("records who exported, on the row's own columns", async () => {
    await asMunicipalEmployee();
    await exportedFile();

    const entry = await onlyExportEntry();
    const [actor] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.clerkUserId, "user_2municipal"));

    // The mirrored application user and the role held *at the time* (§46,
    // §16.2) — a snapshot rather than a lookup, so a later promotion cannot
    // rewrite what this row says.
    expect(entry.actorId).toBe(actor!.id);
    expect(entry.actorRole).toBe(MUNICIPAL_EMPLOYEE);
    expect(entry.municipalityId).toBe(sanRoqueId);
    // §86's correlation id, so the entry and the request's logs meet.
    expect(entry.correlationId).toBe(CORRELATION_ID);
  });

  it("files the release against its own entity type, with no subject row", async () => {
    await asMunicipalEmployee();
    await exportedFile();

    const entry = await onlyExportEntry();

    expect(entry.entityType).toBe(REPORT_EXPORT_ENTITY_TYPE);
    // One of §46's legitimate nulls: a release has no single row behind it, so
    // naming one would claim the event was about that record.
    expect(entry.entityId).toBeNull();
  });

  it("records every §52 filter and §51's term, as the contract parsed them", async () => {
    await asMunicipalEmployee();
    await exportedFile(
      `?sex=FEMALE&civilStatus=SINGLE&ageGroup=SENIOR&status=ACTIVE` +
        `&registeredFrom=2020-01-01&registeredTo=2030-12-31` +
        `&updatedFrom=2020-01-01&updatedTo=2030-12-31&q=pena&barangayId=${poblacion}`,
    );

    const entry = await onlyExportEntry();

    expect(recorded(entry)).toMatchObject({
      "filter.sex": "FEMALE",
      "filter.civilStatus": "SINGLE",
      "filter.ageGroup": "SENIOR",
      "filter.status": "ACTIVE",
      "filter.registeredFrom": "2020-01-01",
      "filter.registeredTo": "2030-12-31",
      "filter.updatedFrom": "2020-01-01",
      "filter.updatedTo": "2030-12-31",
      "filter.q": "pena",
      "filter.barangayId": poblacion,
    });
  });

  it("names only the filters that were used, not the ones that exist", async () => {
    await asMunicipalEmployee();
    await exportedFile("?sex=FEMALE");

    const entry = await onlyExportEntry();

    expect(entry.changedFields).toContain("filter.sex");
    // A filter nobody set is absent rather than recorded as null, so
    // `changed_fields` reads as the filters the export was taken under.
    for (const absent of ["filter.ageGroup", "filter.q", "filter.civilStatus"]) {
      expect(entry.changedFields).not.toContain(absent);
      expect(recorded(entry)[absent]).toBeUndefined();
    }
  });

  it("records a municipality-wide export as bounded to the municipality", async () => {
    await asMunicipalEmployee();
    await exportedFile();

    const entry = await onlyExportEntry();

    expect(recorded(entry).scope).toBe("MUNICIPALITY");
    // No barangay on the row, because none bounded the rows.
    expect(entry.barangayId).toBeNull();
  });

  it("records a barangay-scoped export as bounded to that barangay", async () => {
    // The grant a barangay employee lacks, given to a barangay-scoped actor —
    // so the scope is a barangay and the export is permitted.
    await asBarangayOneEmployee([READ, UPDATE, EXPORT]);

    const { body } = await exportedFile();
    const entry = await onlyExportEntry();

    expect(recorded(entry).scope).toBe("BARANGAY");
    // §46's scope column, which is what the viewer's barangay filter reads.
    expect(entry.barangayId).toBe(barangayOne);
    // And the count is the scoped set, not the municipality's: §22.1 narrowed
    // the count exactly as it narrowed the file.
    expect(recorded(entry).residentCount).toBe(dataRows(body).length);
    expect(recorded(entry).residentCount).toBeLessThan(SAN_ROQUE_ROSTER().length);
  });

  it("records the barangay a scoped actor asked for, and the scope that overrode it", async () => {
    /*
      A barangay-scoped actor filtering to *another* barangay. The repository
      applies the scope first and drops the filter, so the file is their own
      barangay — and the entry says both: `filter.barangayId` is what they
      asked for, `scope` and the row's `barangay_id` are what bounded it.
      Recorded rather than quietly dropped, because what an actor asked for is
      the fact an auditor is most likely to want and nothing else records it.
    */
    await asBarangayOneEmployee([READ, UPDATE, EXPORT]);

    const { body } = await exportedFile(`?barangayId=${poblacion}`);
    const entry = await onlyExportEntry();

    expect(recorded(entry)["filter.barangayId"]).toBe(poblacion);
    expect(recorded(entry).scope).toBe("BARANGAY");
    expect(entry.barangayId).toBe(barangayOne);
    expect(recorded(entry).residentCount).toBe(dataRows(body).length);
  });

  it("keeps one tenant's export out of another's trail (§22.1)", async () => {
    await asExampleCityEmployee();
    await exportedFile();

    const entry = await onlyExportEntry();

    expect(entry.municipalityId).toBe(exampleCityId);
  });
});

/* -------------------------------------------------------------------------
 * As the municipality's audit viewer shows it
 * ---------------------------------------------------------------------- */

type ViewerEntry = {
  id: string;
  action: string;
  entityType: string;
  changes: {
    hasPrevious: boolean;
    fields: { field: string; label: string; next: { kind: string; text?: string } }[];
  };
};

/** §46's viewer, asked the way the screen asks it. */
async function viewerEntries(search = ""): Promise<ViewerEntry[]> {
  const response = await call(AUDIT_TRAIL, "/api/audit-logs", search);
  const body = (await response.json()) as {
    data?: { entries: ViewerEntry[] };
  } & ErrorBody;

  expect(response.status, JSON.stringify(body.error)).toBe(200);

  return body.data!.entries;
}

describe("the entry is legible in the municipality's audit viewer (§46; #104)", () => {
  it("is served by the viewer's own route, filterable by its entity type", async () => {
    await asMunicipalAdmin();
    await exportedFile("?sex=FEMALE");

    beginRequest(SAN_ROQUE_HOST, "/api/audit-logs");

    const entries = await viewerEntries(`?entityType=${REPORT_EXPORT_ENTITY_TYPE}`);

    expect(entries.map((entry) => entry.action)).toEqual([RESIDENT_EXPORT_ACTION]);
  });

  it("shows a reader a phrase and never the raw action key", async () => {
    // The labels are the contract's, which is what the viewer renders through.
    expect(auditActionLabel(RESIDENT_EXPORT_ACTION)).toBe("Exported");
    expect(auditActionLabel(RESIDENT_EXPORT_ACTION)).not.toBe(RESIDENT_EXPORT_ACTION);
    expect(auditEntityLabel(REPORT_EXPORT_ENTITY_TYPE)).toBe("Report export");
    expect(auditActionSummary(RESIDENT_EXPORT_ACTION)).toMatch(/file of the register/i);
  });

  it("renders the count and the filters as words, with no before side", async () => {
    await asMunicipalAdmin();
    await exportedFile("?sex=FEMALE&ageGroup=SENIOR");

    beginRequest(SAN_ROQUE_HOST, "/api/audit-logs");

    const [entry] = await viewerEntries(`?entityType=${REPORT_EXPORT_ENTITY_TYPE}`);
    const fields = new Map(entry!.changes.fields.map((field) => [field.field, field]));

    // A release has no before, so the entry renders one column of facts rather
    // than a column of "None" against a state that never existed.
    expect(entry!.changes.hasPrevious).toBe(false);

    // Every field a reader is shown is a phrase, never the stored key.
    for (const field of entry!.changes.fields) {
      expect(field.label).not.toBe(field.field);
      expect(field.label.length).toBeGreaterThan(0);
    }

    expect(fields.get("residentCount")?.label).toBe("Residents in this export");
    expect(fields.get("residentCount")?.next).toEqual({ kind: "TEXT", text: "1" });

    // §52's vocabularies rendered in the reader's words, not the column's.
    expect(fields.get("filter.sex")).toMatchObject({
      label: "Filtered to sex",
      next: { kind: "TEXT", text: "Female" },
    });
    expect(fields.get("filter.ageGroup")).toMatchObject({
      label: "Filtered to classification",
      next: { kind: "TEXT", text: "Senior citizen" },
    });
    expect(fields.get("scope")).toMatchObject({
      label: "Rows bounded to",
      next: { kind: "TEXT", text: "Every barangay in the municipality" },
    });
  });

  it("renders a date filter as a day and a barangay as an identifier", async () => {
    await asMunicipalAdmin();
    await exportedFile(`?registeredFrom=2020-01-01&barangayId=${poblacion}`);

    beginRequest(SAN_ROQUE_HOST, "/api/audit-logs");

    const [entry] = await viewerEntries(`?entityType=${REPORT_EXPORT_ENTITY_TYPE}`);
    const fields = new Map(entry!.changes.fields.map((field) => [field.field, field]));

    expect(fields.get("filter.registeredFrom")).toMatchObject({
      label: "Registered on or after",
      next: { kind: "TEXT", text: "January 1, 2020" },
    });
    // An id is rendered verbatim and never resolved to a name — that would be
    // a query per entry per page, which #103 refused for the actor.
    expect(fields.get("filter.barangayId")).toMatchObject({
      label: "Filtered to barangay",
      next: { kind: "IDENTIFIER", text: poblacion },
    });
  });

  it("withholds §51's term from a reader who may not see contact details (§73)", async () => {
    /*
      The disclosure this field would otherwise open, and the reason it is the
      one restricted key in the map. §51's search matches `normalized_phone`,
      so a term can be a mobile number — and `RESIDENT_CONTACT_PERMISSION` says
      seeing a number and confirming one by search are one disclosure.

      The administrator holds that grant and searches by number. The municipal
      employee holds `org:audit:read` and not the contact grant, which is
      exactly §21.3's shape (`role-matrix.ts`), and must not be handed the
      number out of the trail — the side door closed on the resident's page, on
      §51's results, and by `WITHHELD` on every other entry here.
    */
    await asMunicipalAdmin();
    await exportedFile("?q=09171234567&sex=FEMALE");

    beginRequest(SAN_ROQUE_HOST, "/api/audit-logs");

    const [asAdmin] = await viewerEntries(`?entityType=${REPORT_EXPORT_ENTITY_TYPE}`);

    expect(
      asAdmin!.changes.fields.find((field) => field.field === "filter.q")?.next,
    ).toEqual({ kind: "TEXT", text: "09171234567" });

    // The same entry, read by somebody §21.3 refuses contact details.
    await asMunicipalEmployee({ permissions: [READ, EXPORT, AUDIT_READ] });
    beginRequest(SAN_ROQUE_HOST, "/api/audit-logs");

    const [asEmployee] = await viewerEntries(`?entityType=${REPORT_EXPORT_ENTITY_TYPE}`);

    // Absent from the payload entirely rather than blanked: a reader who may
    // not see it is not told there is something not to see (§73).
    expect(asEmployee!.changes.fields.map((field) => field.field)).not.toContain("filter.q");
    // And the rest of the entry still reaches them — the restriction is one
    // field, not the entry.
    expect(asEmployee!.changes.fields.map((field) => field.field)).toEqual(
      expect.arrayContaining(["scope", "residentCount", "filter.sex"]),
    );
  });

  it("offers no subject link, because a release is an event and not a record", async () => {
    await asMunicipalAdmin();
    await exportedFile();

    beginRequest(SAN_ROQUE_HOST, "/api/audit-logs");

    const response = await call(
      AUDIT_TRAIL,
      "/api/audit-logs",
      `?entityType=${REPORT_EXPORT_ENTITY_TYPE}`,
    );
    const body = (await response.json()) as {
      data: { entries: { subject: { href?: string | null } }[] };
    };

    expect(body.data.entries[0]!.subject.href ?? null).toBeNull();
  });
});
