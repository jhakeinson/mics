import { NextRequest } from "next/server";
import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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

/**
 * Ticket #96 end to end (PRD §21.3, §22.1, §33, §44, §46, §47, §50, §53, §61,
 * §79, §84; ADR-0006): two confirmed records consolidated into one, with both
 * still traceable afterwards.
 *
 * It runs against the local Postgres through the real route handlers, so §62's
 * pipeline, the permission and scope pairing (CODING_STANDARDS 1.3), §33's
 * gate, the composite foreign key and the check constraints on
 * `merged_into_id`, and the transaction the merge shares with its audit row
 * (§84) are the production ones. Clerk is the one thing faked, at the SDK
 * boundary (§16.1), in the shape `tests/integration/duplicate-review-queue.test.ts`
 * uses.
 *
 * The candidates are written directly and confirmed directly, for that suite's
 * reason: #92 proves detection raises a pair and #95 proves a reviewer settles
 * one, and building this suite's fixtures through either would make a merge
 * test break when a weight moves.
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

/**
 * ADR-0004's invalidation, captured rather than discarded: #113 makes a merge
 * declare `dashboard` alongside the two sections it already named, and a no-op
 * mock would leave that the one thing nothing asserts.
 */
const revalidated = vi.hoisted(() => [] as string[]);

vi.mock("next/cache", () => ({
  revalidateTag: (tag: string) => {
    revalidated.push(tag);
  },
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();

  return {
    ...actual,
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
const { featureFlagRowCache } = await import("@/modules/feature-flags/source");
const { RESIDENT_REGISTRY_FLAG } = await import("@/modules/residents");
const { DUPLICATE_DETECTION_FLAG } = await import("@/modules/duplicates");
const { normalizeResidentName, normalizePhone } = await import(
  "@/modules/residents/normalization"
);
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { GET: OUTSTANDING } = await import("@/app/api/duplicates/merges/route");
const { GET: COMPARISON, POST: MERGE } = await import(
  "@/app/api/duplicates/[id]/merge/route"
);
const { GET: RESIDENT, PATCH: PATCH_RESIDENT } = await import(
  "@/app/api/residents/[id]/route"
);
const { POST: ARCHIVE_RESIDENT } = await import(
  "@/app/api/residents/[id]/archive/route"
);
const { GET: REGISTRY } = await import("@/app/api/residents/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "6d1f0f3c-2a44-4a6e-9b2f-7c8d1e4a5b62";

const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";

/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT = "test";

/**
 * §21.3's grants for the roles this suite signs in as, spelled out rather than
 * read from `role-matrix.ts`: several cases here are about what happens when a
 * session carries one key and not the other, and reading the matrix would make
 * them assert that the matrix equals itself.
 */
const BARANGAY_EMPLOYEE_GRANTS = [
  "org:resident:read",
  "org:resident:create",
  "org:resident:update",
  "org:duplicate:read",
  "org:duplicate:review",
];
const BARANGAY_ADMIN_GRANTS = [
  ...BARANGAY_EMPLOYEE_GRANTS,
  "org:duplicate:merge",
  "org:resident:archive",
  "org:resident:restore",
];
const MUNICIPAL_ADMIN_GRANTS = [...BARANGAY_ADMIN_GRANTS];
/**
 * `org:duplicate:merge` without §51's contact grant — a combination §21.3 does
 * not declare, asserted because the route's requirement must hold on its own
 * rather than on the matrix happening to pair them (#96, §73).
 */
const MERGE_WITHOUT_CONTACT_GRANTS = BARANGAY_ADMIN_GRANTS.filter(
  (grant) => grant !== "org:resident:update",
);

let sanRoqueId = "";
let exampleCityId = "";
let barangayOne = "";
let poblacion = "";
let exampleCityBarangay = "";

type ErrorBody = { error?: { code: string; message: string; fieldErrors?: Record<string, string> } };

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
  clerkUserId: string;
  role: string;
  permissions: string[];
  barangayId?: string | null;
}): Promise<string> {
  beginRequest(options.host, "/api/duplicates/merges");
  clerk.session = {
    userId: options.clerkUserId,
    orgId: options.organizationId,
    orgRole: options.role,
    orgPermissions: options.permissions,
  };
  clerk.publicMetadata = {};

  return mirrorMembership(db, {
    clerkOrgId: options.organizationId,
    clerkUserId: options.clerkUserId,
    role: options.role,
    barangayId: options.barangayId ?? null,
  });
}

/** Holds `org:duplicate:review` and not `org:duplicate:merge` (§21.3). */
const asBarangayOneEmployee = () =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2barangay_one_employee",
    role: "org:barangay_employee",
    permissions: BARANGAY_EMPLOYEE_GRANTS,
    barangayId: barangayOne,
  });

/** Holds both, and reaches only pairs wholly inside Barangay 1. */
const asBarangayOneAdmin = () =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2barangay_one_admin",
    role: "org:barangay_admin",
    permissions: BARANGAY_ADMIN_GRANTS,
    barangayId: barangayOne,
  });

const asMergerWithoutContactGrant = () =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2merger_no_contact",
    role: "org:barangay_admin",
    permissions: MERGE_WITHOUT_CONTACT_GRANTS,
    barangayId: barangayOne,
  });

/** The only actor who can merge a pair reaching across two barangays. */
const asMunicipalAdmin = () =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2municipal_admin",
    role: "org:municipal_admin",
    permissions: MUNICIPAL_ADMIN_GRANTS,
  });

const asExampleCityAdmin = () =>
  signIn({
    host: EXAMPLE_CITY_HOST,
    organizationId: EXAMPLE_CITY_ORG,
    clerkUserId: "user_2examplecity_admin",
    role: "org:municipal_admin",
    permissions: MUNICIPAL_ADMIN_GRANTS,
  });

/** §29's override row, which is how a capability is switched on for a tenant. */
function capability(municipalityId: string, key: string, enabled: boolean) {
  featureFlagRowCache.clear();

  return db
    .insert(featureFlags)
    .values({ key, municipalityId, environment: ENVIRONMENT, enabled })
    .onConflictDoUpdate({
      target: [featureFlags.key, featureFlags.municipalityId, featureFlags.environment],
      set: { enabled },
    });
}

let residentSequence = 0;

/**
 * A resident, written directly — the registration route is #73's and #92's
 * subject. The normalized columns go through ADR-0007's own functions, so the
 * survivor's re-normalization can be checked against the values production
 * would hold.
 */
async function resident(options: {
  municipalityId: string;
  barangayId: string;
  firstName: string;
  lastName: string;
  middleName?: string | null;
  dateOfBirth?: string;
  street?: string | null;
  mobileNumber?: string | null;
}): Promise<string> {
  residentSequence += 1;

  const name = {
    firstName: options.firstName,
    middleName: options.middleName ?? null,
    lastName: options.lastName,
    suffix: null,
  };

  const [row] = await db
    .insert(residents)
    .values({
      municipalityId: options.municipalityId,
      barangayId: options.barangayId,
      residentCode: `R-${String(residentSequence).padStart(4, "0")}`,
      ...name,
      dateOfBirth: options.dateOfBirth ?? "1990-01-15",
      sex: "MALE",
      civilStatus: "SINGLE",
      street: options.street ?? null,
      mobileNumber: options.mobileNumber ?? null,
      normalizedName: normalizeResidentName(name),
      normalizedPhone: normalizePhone(options.mobileNumber ?? null),
    })
    .returning();

  return row!.id;
}

/** A candidate over two residents, in the canonical order the `CHECK` enforces. */
async function candidate(options: {
  municipalityId: string;
  one: string;
  other: string;
  status?: "PENDING" | "CONFIRMED_DUPLICATE" | "NOT_DUPLICATE" | "MERGED";
  score?: number;
}): Promise<string> {
  const [residentAId, residentBId] =
    options.one < options.other ? [options.one, options.other] : [options.other, options.one];

  const [row] = await db
    .insert(duplicateCandidates)
    .values({
      municipalityId: options.municipalityId,
      residentAId,
      residentBId,
      score: options.score ?? 85,
      threshold: 70,
      status: options.status ?? "CONFIRMED_DUPLICATE",
      signals: [
        { signal: "NAME_EXACT", contribution: 45 },
        { signal: "DATE_OF_BIRTH_EXACT", contribution: 30 },
      ],
    })
    .returning();

  return row!.id;
}

/** A read through a handler, with ADR-0004's scope key the wrapper requires. */
async function scopedUrl(host: string, path: string): Promise<URL> {
  beginRequest(host, path);

  const url = new URL(`http://${host}${path}`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return url;
}

async function outstanding(host = SAN_ROQUE_HOST) {
  const url = await scopedUrl(host, "/api/duplicates/merges");
  const response = await OUTSTANDING(new Request(url));

  return {
    status: response.status,
    body: (await response.json()) as ErrorBody & {
      data?: { candidates: { id: string }[]; total: number };
    },
  };
}

async function comparison(id: string, host = SAN_ROQUE_HOST) {
  const url = await scopedUrl(host, `/api/duplicates/${id}/merge`);
  const response = await COMPARISON(new Request(url), {
    params: Promise.resolve({ id }),
  });

  return {
    status: response.status,
    body: (await response.json()) as ErrorBody & {
      data?: {
        id: string;
        residentA: { id: string; residentCode: string; values: Record<string, string | null> };
        residentB: { id: string; residentCode: string; values: Record<string, string | null> };
      };
    },
  };
}

async function merge(
  id: string,
  body: unknown,
  host = SAN_ROQUE_HOST,
): Promise<{
  status: number;
  body: ErrorBody & {
    data?: {
      candidateId: string;
      survivorId: string;
      mergedResidentId: string;
      mergedResidentCode: string;
      resolvedCandidateIds: string[];
    };
  };
}> {
  beginRequest(host, `/api/duplicates/${id}/merge`);

  const response = await MERGE(
    new Request(`http://${host}/api/duplicates/${id}/merge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );

  return { status: response.status, body: await response.json() };
}

async function readResident(id: string, host = SAN_ROQUE_HOST) {
  const url = await scopedUrl(host, `/api/residents/${id}`);
  const response = await RESIDENT(new Request(url), {
    params: Promise.resolve({ id }),
  });

  return {
    status: response.status,
    body: (await response.json()) as ErrorBody & {
      data?: { id: string; residentCode: string; lastName: string; status: string };
    },
  };
}

async function registry(search = "", host = SAN_ROQUE_HOST) {
  const url = await scopedUrl(host, `/api/residents${search}`);
  const response = await REGISTRY(new Request(url));

  return (await response.json()) as {
    data?: { residents: { id: string }[]; total: number };
  };
}

const residentRow = async (id: string) => {
  const [row] = await db.select().from(residents).where(eq(residents.id, id));

  return row!;
};

const candidateRow = async (id: string) => {
  const [row] = await db
    .select()
    .from(duplicateCandidates)
    .where(eq(duplicateCandidates.id, id));

  return row!;
};

const mergeAuditRows = () =>
  db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.action, "resident.merged"))
    .orderBy(asc(auditLogs.createdAt));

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
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings}, ${featureFlags}, ${barangays}, ${residents}, ${residentCodeCounters}, ${duplicateCandidates} cascade`,
  );
  await seed(db);
  featureFlagRowCache.clear();
  residentSequence = 0;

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

  await capability(sanRoqueId, RESIDENT_REGISTRY_FLAG, true);
  await capability(sanRoqueId, DUPLICATE_DETECTION_FLAG, true);
  await capability(exampleCityId, RESIDENT_REGISTRY_FLAG, true);
  await capability(exampleCityId, DUPLICATE_DETECTION_FLAG, true);

  revalidated.length = 0;
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

/**
 * Two records of one person in Barangay 1, disagreeing about the surname's
 * spelling and about the street — which is the case §53 is written for.
 */
async function confirmedPair(): Promise<{ candidateId: string; one: string; other: string }> {
  const one = await resident({
    municipalityId: sanRoqueId,
    barangayId: barangayOne,
    firstName: "Ana",
    lastName: "Dela Cruz",
    street: null,
  });
  const other = await resident({
    municipalityId: sanRoqueId,
    barangayId: barangayOne,
    firstName: "Ana",
    lastName: "dela Cruz",
    street: "Rizal Street",
  });

  return {
    candidateId: await candidate({ municipalityId: sanRoqueId, one, other }),
    one,
    other,
  };
}

describe("who may merge two confirmed duplicates (§21.3, §33)", () => {
  it("refuses a reviewer who does not hold org:duplicate:merge", async () => {
    const { candidateId, one } = await confirmedPair();

    await asBarangayOneEmployee();
    const refused = await merge(candidateId, { survivorId: one, choices: {} });

    expect(refused.status).toBe(403);
    expect(refused.body.error?.code).toBe("FORBIDDEN");
    // Nothing was written: the permission is checked before the id is parsed.
    expect((await residentRow(one)).status).toBe("ACTIVE");
  });

  it("refuses the same reviewer the comparison as well as the act", async () => {
    const { candidateId } = await confirmedPair();

    await asBarangayOneEmployee();

    expect((await comparison(candidateId)).status).toBe(403);
  });

  it("refuses the outstanding merges list to somebody who may only review", async () => {
    await confirmedPair();
    await asBarangayOneEmployee();

    expect((await outstanding()).status).toBe(403);
  });

  it("refuses a merger who may not see §51's mobile number", async () => {
    const { candidateId, one } = await confirmedPair();

    await asMergerWithoutContactGrant();

    /*
      §73, structurally: the comparison shows every §39 field including the
      mobile number, and a merger who may not see one cannot choose between
      two of them. Refused on both halves of the resource, because the screen
      and the act are one authorizer.
    */
    expect((await comparison(candidateId)).status).toBe(403);
    expect((await merge(candidateId, { survivorId: one, choices: {} })).status).toBe(403);
    expect((await outstanding()).status).toBe(403);
  });

  it("refuses everybody when duplicate_detection is off, permission or not", async () => {
    const { candidateId, one } = await confirmedPair();

    await capability(sanRoqueId, DUPLICATE_DETECTION_FLAG, false);
    await asBarangayOneAdmin();

    const refused = await merge(candidateId, { survivorId: one, choices: {} });

    expect(refused.status).toBe(404);
    expect(refused.body.error?.code).toBe("FEATURE_DISABLED");
  });

  it("refuses the permission before the flag, so the flag grants nothing", async () => {
    const { candidateId, one } = await confirmedPair();

    await capability(sanRoqueId, DUPLICATE_DETECTION_FLAG, false);
    await asBarangayOneEmployee();

    // The same 403 the reviewer gets with the capability on: an actor without
    // the permission is refused identically either way (CODING_STANDARDS 1.5).
    expect((await merge(candidateId, { survivorId: one, choices: {} })).status).toBe(403);
  });

  it("refuses another municipality's candidate as if it did not exist (§79)", async () => {
    const { candidateId, one } = await confirmedPair();

    await asExampleCityAdmin();
    const refused = await merge(candidateId, { survivorId: one, choices: {} }, EXAMPLE_CITY_HOST);

    expect(refused.status).toBe(404);
    expect(refused.body.error?.code).toBe("NOT_FOUND");
    expect((await candidateRow(candidateId)).status).toBe("CONFIRMED_DUPLICATE");
  });

  it("refuses a barangay administrator a pair reaching outside their barangay", async () => {
    const one = await resident({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
      firstName: "Ben",
      lastName: "Cruz",
    });
    const other = await resident({
      municipalityId: sanRoqueId,
      barangayId: poblacion,
      firstName: "Ben",
      lastName: "Cruz",
    });
    const candidateId = await candidate({ municipalityId: sanRoqueId, one, other });

    await asBarangayOneAdmin();
    expect((await merge(candidateId, { survivorId: one, choices: {} })).status).toBe(404);

    // The municipal administrator is the actor who can: their scope reaches
    // both records (§22.1).
    await asMunicipalAdmin();
    expect((await merge(candidateId, { survivorId: one, choices: {} })).status).toBe(200);
  });
});

describe("which candidates can be merged (§44, §53)", () => {
  it("refuses a pending candidate: nobody has judged it", async () => {
    const one = await resident({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
      firstName: "Cely",
      lastName: "Ramos",
    });
    const other = await resident({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
      firstName: "Cely",
      lastName: "Ramos",
    });
    const candidateId = await candidate({
      municipalityId: sanRoqueId,
      one,
      other,
      status: "PENDING",
    });

    await asBarangayOneAdmin();
    const refused = await merge(candidateId, { survivorId: one, choices: {} });

    expect(refused.status).toBe(409);
    expect(refused.body.error?.code).toBe("CONFLICT");
    expect((await residentRow(other)).status).toBe("ACTIVE");
  });

  it("refuses a pair a reviewer judged not a duplicate", async () => {
    const one = await resident({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
      firstName: "Dina",
      lastName: "Lim",
    });
    const other = await resident({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
      firstName: "Dina",
      lastName: "Lim",
    });
    const candidateId = await candidate({
      municipalityId: sanRoqueId,
      one,
      other,
      status: "NOT_DUPLICATE",
    });

    await asBarangayOneAdmin();

    expect((await merge(candidateId, { survivorId: one, choices: {} })).status).toBe(409);
  });

  it("refuses a second merge of the same pair, as a pair that is no longer work", async () => {
    const { candidateId, one, other } = await confirmedPair();

    await asBarangayOneAdmin();
    const first = await merge(candidateId, {
      survivorId: one,
      choices: { lastName: one, street: other },
    });

    expect(first.status).toBe(200);

    const second = await merge(candidateId, { survivorId: one, choices: {} });

    /*
      `NOT_FOUND` and not the `CONFLICT` an unconfirmed pair gets, and the
      difference is which predicate refuses it: one of the two records is now
      `MERGED`, so `pairInCirculation` withholds the candidate from the lock
      before its status is ever read. That is the same answer every list the
      administrator can open gives about this pair — it is gone from the
      outstanding merges and it has no comparison page — so the refusal agrees
      with what they can see rather than telling them about a row no screen
      shows (§79, CODING_STANDARDS 7.2). It is what pressing Back after a merge
      reaches.
    */
    expect(second.status).toBe(404);
    expect((await comparison(candidateId)).status).toBe(404);
    expect((await outstanding()).body.data?.total).toBe(0);
    // And nothing moved a second time: the merge is not repeatable, and the
    // trail holds one entry rather than two claiming the same consolidation.
    expect(await mergeAuditRows()).toHaveLength(1);
  });

  it("lists only the confirmed pairs on the outstanding merges route", async () => {
    const { candidateId } = await confirmedPair();
    const pendingOne = await resident({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
      firstName: "Elsa",
      lastName: "Tan",
    });
    const pendingOther = await resident({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
      firstName: "Elsa",
      lastName: "Tan",
    });
    await candidate({
      municipalityId: sanRoqueId,
      one: pendingOne,
      other: pendingOther,
      status: "PENDING",
    });

    await asBarangayOneAdmin();
    const list = await outstanding();

    expect(list.status).toBe(200);
    expect(list.body.data?.total).toBe(1);
    expect(list.body.data?.candidates.map((row) => row.id)).toEqual([candidateId]);
  });

  it("has no comparison for a candidate that has not been confirmed", async () => {
    const one = await resident({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
      firstName: "Fe",
      lastName: "Uy",
    });
    const other = await resident({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
      firstName: "Fe",
      lastName: "Uy",
    });
    const candidateId = await candidate({
      municipalityId: sanRoqueId,
      one,
      other,
      status: "PENDING",
    });

    await asBarangayOneAdmin();

    expect((await comparison(candidateId)).status).toBe(404);
  });
});

describe("the choice the administrator makes (§53, ADR-0006)", () => {
  it("shows both records field by field", async () => {
    const { candidateId, one, other } = await confirmedPair();

    await asBarangayOneAdmin();
    const shown = await comparison(candidateId);

    expect(shown.status).toBe(200);

    const [a, b] = [shown.body.data!.residentA, shown.body.data!.residentB];
    const byId = new Map([a, b].map((record) => [record.id, record]));

    expect(byId.get(one)?.values.lastName).toBe("Dela Cruz");
    expect(byId.get(other)?.values.lastName).toBe("dela Cruz");
    expect(byId.get(one)?.values.street).toBeNull();
    expect(byId.get(other)?.values.street).toBe("Rizal Street");
    // Every §39 field travels, which is what makes a field-by-field choice
    // possible at all (§73's decision is argued in `merge-payload.ts`).
    expect(byId.get(one)?.values.civilStatus).toBe("SINGLE");
  });

  it("refuses a merge that left a contested field unanswered", async () => {
    const { candidateId, one, other } = await confirmedPair();

    await asBarangayOneAdmin();
    const refused = await merge(candidateId, {
      survivorId: one,
      // `street` is contested and unanswered.
      choices: { lastName: one },
    });

    expect(refused.status).toBe(422);
    expect(refused.body.error?.code).toBe("VALIDATION_FAILED");
    expect(refused.body.error?.fieldErrors?.street).toBeDefined();
    expect((await residentRow(other)).status).toBe("ACTIVE");
  });

  it("refuses a survivor that is not one of the two records", async () => {
    const { candidateId } = await confirmedPair();
    const stranger = await resident({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
      firstName: "Gil",
      lastName: "Ong",
    });

    await asBarangayOneAdmin();
    const refused = await merge(candidateId, { survivorId: stranger, choices: {} });

    expect(refused.status).toBe(422);
    expect(refused.body.error?.fieldErrors?.survivorId).toBeDefined();
    expect((await residentRow(stranger)).status).toBe("ACTIVE");
  });

  it("refuses a field taken from a record the candidate does not name", async () => {
    const { candidateId, one } = await confirmedPair();
    const stranger = await resident({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
      firstName: "Hana",
      lastName: "Sy",
    });

    await asBarangayOneAdmin();
    const refused = await merge(candidateId, {
      survivorId: one,
      choices: { lastName: stranger, street: one },
    });

    expect(refused.status).toBe(422);
    expect(refused.body.error?.fieldErrors?.lastName).toBeDefined();
  });

  it("needs no choice where the two records already agree", async () => {
    const one = await resident({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
      firstName: "Ines",
      lastName: "Bautista",
    });
    const other = await resident({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
      firstName: "Ines",
      lastName: "Bautista",
    });
    const candidateId = await candidate({ municipalityId: sanRoqueId, one, other });

    await asBarangayOneAdmin();

    expect((await merge(candidateId, { survivorId: one, choices: {} })).status).toBe(200);
  });
});

describe("what a merge leaves behind (§44, §47, §53; ADR-0006)", () => {
  it("gives the survivor exactly the chosen values and its own resident code", async () => {
    const { candidateId, one, other } = await confirmedPair();
    const survivorCode = (await residentRow(one)).residentCode;

    await asBarangayOneAdmin();
    const done = await merge(candidateId, {
      survivorId: one,
      // The better-spelled surname from the survivor, the complete street from
      // the other — which is §53's whole sentence.
      choices: { lastName: one, street: other },
    });

    expect(done.status).toBe(200);

    const survivor = await residentRow(one);

    expect(survivor.lastName).toBe("Dela Cruz");
    expect(survivor.street).toBe("Rizal Street");
    expect(survivor.residentCode).toBe(survivorCode);
    expect(survivor.status).toBe("ACTIVE");
    expect(survivor.mergedIntoId).toBeNull();
    // ADR-0007's column follows the values it is derived from, so §51's search
    // finds the survivor under the name the merge gave them.
    expect(survivor.normalizedName).toBe(
      normalizeResidentName({
        firstName: "Ana",
        middleName: null,
        lastName: "Dela Cruz",
        suffix: null,
      }),
    );
  });

  it("takes the other record's values when they are the ones chosen", async () => {
    const { candidateId, one, other } = await confirmedPair();

    await asBarangayOneAdmin();
    await merge(candidateId, { survivorId: one, choices: { lastName: other, street: one } });

    const survivor = await residentRow(one);

    expect(survivor.lastName).toBe("dela Cruz");
    expect(survivor.street).toBeNull();
  });

  it("retains the merged-away record, marks it MERGED and points it at the survivor", async () => {
    const { candidateId, one, other } = await confirmedPair();
    const beforeCode = (await residentRow(other)).residentCode;

    await asBarangayOneAdmin();
    await merge(candidateId, { survivorId: one, choices: { lastName: one, street: other } });

    const absorbed = await residentRow(other);

    expect(absorbed.status).toBe("MERGED");
    expect(absorbed.mergedIntoId).toBe(one);
    // Nothing is destroyed: the row keeps its own code, its own barangay and
    // its own values, and it is *not* soft-deleted (§47 is a different thing).
    expect(absorbed.residentCode).toBe(beforeCode);
    expect(absorbed.lastName).toBe("dela Cruz");
    expect(absorbed.barangayId).toBe(barangayOne);
    expect(absorbed.deletedAt).toBeNull();
  });

  it("takes the candidate off the queue as MERGED, with the actor on it", async () => {
    const { candidateId, one, other } = await confirmedPair();

    const actorId = await asBarangayOneAdmin();
    await merge(candidateId, { survivorId: one, choices: { lastName: one, street: other } });

    const settled = await candidateRow(candidateId);

    expect(settled.status).toBe("MERGED");
    expect(settled.decidedBy).toBe(actorId);
    expect(settled.decidedAt).not.toBeNull();
  });

  it("writes one audit entry naming both records, the survivor and every choice", async () => {
    const { candidateId, one, other } = await confirmedPair();

    const actorId = await asBarangayOneAdmin();
    await merge(candidateId, { survivorId: one, choices: { lastName: one, street: other } });

    const rows = await mergeAuditRows();

    expect(rows).toHaveLength(1);

    const entry = rows[0]!;
    const after = entry.newValues as Record<string, unknown>;

    expect(entry.entityType).toBe("resident");
    // The survivor, which is the record an auditor looks the event up by.
    expect(entry.entityId).toBe(one);
    expect(entry.actorId).toBe(actorId);
    expect(entry.barangayId).toBe(barangayOne);
    expect(after.mergedResidentId).toBe(other);
    expect(after.mergedResidentCode).toBe((await residentRow(other)).residentCode);
    expect(after.duplicateCandidateId).toBe(candidateId);
    // Every field-level choice, including the one whose chosen value happened
    // to equal what the survivor already held and therefore changed nothing.
    expect(after.chosenFrom).toEqual({ lastName: one, street: other });
    expect(after.agreedFields).toContain("firstName");
    // A diff and not a snapshot: only what actually moved is in `changedFields`.
    expect(entry.changedFields).toContain("street");
    expect(entry.changedFields).not.toContain("firstName");
    expect((entry.previousValues as Record<string, unknown>).street).toBeNull();
  });

  it("files a cross-barangay consolidation under no barangay at all (§46)", async () => {
    const one = await resident({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
      firstName: "Ben",
      lastName: "Cruz",
    });
    const other = await resident({
      municipalityId: sanRoqueId,
      barangayId: poblacion,
      firstName: "Ben",
      lastName: "Cruz",
    });
    const candidateId = await candidate({ municipalityId: sanRoqueId, one, other });

    await asMunicipalAdmin();
    await merge(candidateId, { survivorId: one, choices: {} });

    const [entry] = await mergeAuditRows();

    /*
      `null` and not the survivor's barangay: a consolidation reaching across
      two units belongs to the municipality and to neither of them, which is
      the same reading `reviewDuplicateCandidate` takes of the same pair.
      Filing it under one would leave the other barangay's trail with nothing
      saying its record left the register.
    */
    expect(entry!.barangayId).toBeNull();
  });

  it("flushes the registry's, the queue's and the dashboard's cached reads (ADR-0004)", async () => {
    const { candidateId, one, other } = await confirmedPair();

    await asBarangayOneAdmin();
    revalidated.length = 0;

    await merge(candidateId, { survivorId: one, choices: { lastName: one, street: other } });

    // All three sections plus the tenant-wide tag: the queue loses the pair,
    // §50's registry loses the absorbed record, and every figure counted over
    // the records in circulation loses a head with it (#113).
    //
    // The exact list rather than a `some(...)` over it: the tenant-wide tag is
    // revalidated on every call whatever sections the handler named, so a
    // loose assertion would pass with `dashboard` dropped from the call site
    // (CODING_STANDARDS 8.5).
    expect(revalidated).toEqual([
      `t:${sanRoqueId}`,
      `t:${sanRoqueId}:residents`,
      `t:${sanRoqueId}:duplicates`,
      `t:${sanRoqueId}:dashboard`,
    ]);
    expect(revalidated.every((tag) => !tag.includes(exampleCityId))).toBe(true);
  });

  it("rolls the whole consolidation back when any part of it fails (§84)", async () => {
    const { candidateId, one, other } = await confirmedPair();

    await asBarangayOneAdmin();
    // A body whose contested `street` is unanswered: the refusal happens after
    // the candidate has been locked and before anything is written.
    const refused = await merge(candidateId, { survivorId: one, choices: { lastName: other } });

    expect(refused.status).toBe(422);
    expect((await residentRow(one)).lastName).toBe("Dela Cruz");
    expect((await residentRow(other)).status).toBe("ACTIVE");
    expect((await candidateRow(candidateId)).status).toBe("CONFIRMED_DUPLICATE");
    expect(await mergeAuditRows()).toHaveLength(0);
  });
});

describe("what the merged-away record is no longer (§39, §47; #74, #97)", () => {
  it("refuses an edit of the record that was absorbed", async () => {
    const { candidateId, one, other } = await confirmedPair();

    await asBarangayOneAdmin();
    await merge(candidateId, { survivorId: one, choices: { lastName: one, street: other } });

    const url = await scopedUrl(SAN_ROQUE_HOST, `/api/residents/${other}`);
    const refused = await PATCH_RESIDENT(
      new Request(url, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ street: "Mabini Street" }),
      }),
      { params: Promise.resolve({ id: other }) },
    );

    // `CONFLICT` and not a silent success: the row is not soft-deleted, so the
    // repository's own `deleted_at is null` would have let this through and
    // corrected a record no list will ever show again.
    expect(refused.status).toBe(409);
    // And the absorbed row is untouched — it keeps its own values, which is
    // what makes it traceable at all (ADR-0006).
    expect((await residentRow(other)).street).toBe("Rizal Street");
  });

  it("refuses an archive of the record that was absorbed", async () => {
    const { candidateId, one, other } = await confirmedPair();

    await asBarangayOneAdmin();
    await merge(candidateId, { survivorId: one, choices: { lastName: one, street: other } });

    const url = await scopedUrl(SAN_ROQUE_HOST, `/api/residents/${other}/archive`);
    const refused = await ARCHIVE_RESIDENT(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Duplicate" }),
      }),
      { params: Promise.resolve({ id: other }) },
    );

    // §47's write would set a status the merge's own check constraint refuses,
    // so without the refusal this is a 500 for a request whose real answer is
    // "that record has already left the register".
    expect(refused.status).toBe(409);
    expect((await residentRow(other)).status).toBe("MERGED");
  });
});

describe("the registry after a merge (§50, §51, §79; #91)", () => {
  it("lists and counts the survivor and not the merged-away record", async () => {
    const { candidateId, one, other } = await confirmedPair();

    await asBarangayOneAdmin();
    const before = await registry();

    await merge(candidateId, { survivorId: one, choices: { lastName: one, street: other } });

    await asBarangayOneAdmin();
    const after = await registry();

    expect(after.data?.total).toBe(before.data!.total - 1);
    expect(after.data?.residents.map((row) => row.id)).toContain(one);
    expect(after.data?.residents.map((row) => row.id)).not.toContain(other);
  });

  it("does not find the merged-away record through §51's search", async () => {
    const { candidateId, one, other } = await confirmedPair();

    await asBarangayOneAdmin();
    await merge(candidateId, { survivorId: one, choices: { lastName: other, street: other } });

    await asBarangayOneAdmin();
    // Both records answered to this name before the merge — they are the same
    // person — so a search is the read most likely to surface the absorbed row.
    const found = await registry("?limit=100&search=Dela%20Cruz");

    expect(found.data?.residents.map((row) => row.id)).toContain(one);
    expect(found.data?.residents.map((row) => row.id)).not.toContain(other);
  });

  it("answers the merged-away id with the survivor rather than NOT_FOUND", async () => {
    const { candidateId, one, other } = await confirmedPair();

    await asBarangayOneAdmin();
    await merge(candidateId, { survivorId: one, choices: { lastName: one, street: other } });

    await asBarangayOneAdmin();
    const answered = await readResident(other);

    expect(answered.status).toBe(200);
    // The survivor, by id and by the code that is still in circulation — which
    // is what makes a year-old bookmark and an old form still resolve.
    expect(answered.body.data?.id).toBe(one);
    expect(answered.body.data?.residentCode).toBe((await residentRow(one)).residentCode);
  });

  it("follows a chain when the survivor is itself merged later", async () => {
    const { candidateId, one, other } = await confirmedPair();

    await asBarangayOneAdmin();
    await merge(candidateId, { survivorId: one, choices: { lastName: one, street: other } });

    const third = await resident({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
      firstName: "Ana",
      lastName: "Dela Cruz",
      street: "Rizal Street",
    });
    const secondCandidate = await candidate({
      municipalityId: sanRoqueId,
      one,
      other: third,
    });

    await asBarangayOneAdmin();
    await merge(secondCandidate, { survivorId: third, choices: {} });

    await asBarangayOneAdmin();
    const answered = await readResident(other);

    // Not the first survivor, which has itself left the register: the id an
    // old form carries resolves to the person in circulation today.
    expect(answered.body.data?.id).toBe(third);
  });
});

describe("the candidates a merge leaves behind (§44)", () => {
  it("settles another pending candidate naming the merged-away record", async () => {
    const { candidateId, one, other } = await confirmedPair();
    const third = await resident({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
      firstName: "Anna",
      lastName: "Dela Cruz",
    });
    const dangling = await candidate({
      municipalityId: sanRoqueId,
      one: other,
      other: third,
      status: "PENDING",
    });

    const actorId = await asBarangayOneAdmin();
    const done = await merge(candidateId, {
      survivorId: one,
      choices: { lastName: one, street: other },
    });

    expect(done.body.data?.resolvedCandidateIds).toEqual([dangling]);

    const settled = await candidateRow(dangling);

    // Left `PENDING` it would sit pointing at a record no list will show, and
    // no queue would ever offer it to anybody again.
    expect(settled.status).toBe("MERGED");
    expect(settled.decidedBy).toBe(actorId);
  });

  it("settles a cross-barangay pair the merging actor cannot even see", async () => {
    const { candidateId, one, other } = await confirmedPair();
    const elsewhere = await resident({
      municipalityId: sanRoqueId,
      barangayId: poblacion,
      firstName: "Anna",
      lastName: "Dela Cruz",
    });
    const dangling = await candidate({
      municipalityId: sanRoqueId,
      one: other,
      other: elsewhere,
      status: "PENDING",
    });

    // A barangay administrator: `pairWithinScope` withholds the cross-barangay
    // pair from every list they can open, and it still has to be settled.
    await asBarangayOneAdmin();
    await merge(candidateId, { survivorId: one, choices: { lastName: one, street: other } });

    expect((await candidateRow(dangling)).status).toBe("MERGED");
  });

  it("settles a confirmed candidate naming the merged-away record", async () => {
    const { candidateId, one, other } = await confirmedPair();
    const third = await resident({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
      firstName: "Anna",
      lastName: "Dela Cruz",
    });
    const alsoConfirmed = await candidate({
      municipalityId: sanRoqueId,
      one: other,
      other: third,
      status: "CONFIRMED_DUPLICATE",
    });

    await asBarangayOneAdmin();
    const done = await merge(candidateId, {
      survivorId: one,
      choices: { lastName: one, street: other },
    });

    expect(done.body.data?.resolvedCandidateIds).toEqual([alsoConfirmed]);

    /*
      The worse of the two dead ends, and the reason the sweep is not only
      `PENDING`: this is a merge somebody has already been told to do. Left
      alone it vanishes from the outstanding merges, refuses every attempt with
      a 404, and nothing ever puts it back.
    */
    expect((await candidateRow(alsoConfirmed)).status).toBe("MERGED");
    expect((await outstanding()).body.data?.total).toBe(0);
  });

  it("leaves a candidate somebody has already settled alone", async () => {
    const { candidateId, one, other } = await confirmedPair();
    const third = await resident({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
      firstName: "Anna",
      lastName: "Dela Cruz",
    });
    const decided = await candidate({
      municipalityId: sanRoqueId,
      one: other,
      other: third,
      status: "NOT_DUPLICATE",
    });

    await asBarangayOneAdmin();
    await merge(candidateId, { survivorId: one, choices: { lastName: one, street: other } });

    // A reviewer's judgement, with their name and time on it. There is nothing
    // here to settle, and overwriting it would attribute their decision to the
    // administrator who merged.
    expect((await candidateRow(decided)).status).toBe("NOT_DUPLICATE");
  });

  it("leaves a pending candidate naming the survivor alone", async () => {
    const { candidateId, one, other } = await confirmedPair();
    const third = await resident({
      municipalityId: sanRoqueId,
      barangayId: barangayOne,
      firstName: "Anna",
      lastName: "Dela Cruz",
    });
    const stillOpen = await candidate({
      municipalityId: sanRoqueId,
      one,
      other: third,
      status: "PENDING",
    });

    await asBarangayOneAdmin();
    await merge(candidateId, { survivorId: one, choices: { lastName: one, street: other } });

    // The survivor is still in circulation, so the question that pair asks is
    // still open and still answerable.
    expect((await candidateRow(stillOpen)).status).toBe("PENDING");
  });

  it("leaves another municipality's candidates alone", async () => {
    const { candidateId, one, other } = await confirmedPair();
    const theirOne = await resident({
      municipalityId: exampleCityId,
      barangayId: exampleCityBarangay,
      firstName: "Ana",
      lastName: "Dela Cruz",
    });
    const theirOther = await resident({
      municipalityId: exampleCityId,
      barangayId: exampleCityBarangay,
      firstName: "Ana",
      lastName: "dela Cruz",
    });
    const theirs = await candidate({
      municipalityId: exampleCityId,
      one: theirOne,
      other: theirOther,
      status: "PENDING",
    });

    await asBarangayOneAdmin();
    await merge(candidateId, { survivorId: one, choices: { lastName: one, street: other } });

    expect((await candidateRow(theirs)).status).toBe("PENDING");
  });
});
