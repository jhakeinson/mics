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
 * Ticket #95 end to end (PRD §21.3, §22.1, §33, §44, §46, §61, §82, §84): the
 * pairs nobody could settle at the counter, the two readings of the queue that
 * fall out of the actor's scope, the decision that takes a pair off it, and the
 * trail that decision leaves.
 *
 * It runs against the local Postgres through the real route handlers, so §62's
 * pipeline, the permission and scope pairing (CODING_STANDARDS 1.3), §33's
 * gate, the candidate query's joins and the transaction the decision shares
 * with its audit row (§84) are the production ones. Clerk is the one thing
 * faked, at the SDK boundary (§16.1), in the shape
 * `tests/integration/duplicate-detection.test.ts` uses.
 *
 * The candidates are written directly rather than raised by registering
 * matching residents. #92's own suite is where detection's *raising* is proven,
 * and building this suite's fixtures through it would make every case here
 * depend on the scoring configuration: a weight moved by #98 would then break
 * the queue's authorization tests, which have nothing to do with scoring. The
 * one case that does need real detection — that a decided pair is never raised
 * again — calls `detectDuplicates` itself.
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
const { DUPLICATE_DETECTION_FLAG, detectDuplicates } = await import("@/modules/duplicates");
const { DEFAULT_DUPLICATE_SCORING } = await import("@/modules/duplicates/configuration");
const { normalizeResidentName, normalizePhone } = await import(
  "@/modules/residents/normalization"
);
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { duplicateReviewAccess } = await import("@/app/duplicates/access");
const { GET: QUEUE } = await import("@/app/api/duplicates/route");
const { POST: DECIDE } = await import("@/app/api/duplicates/[id]/decision/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "6d1f0f3c-2a44-4a6e-9b2f-7c8d1e4a5b62";

const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";

/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT = "test";

/**
 * §21.3's grants, as the matrix declares them for the three roles this suite
 * signs in as — spelled out rather than read from `role-matrix.ts`, because
 * what a session carries is Clerk's assertion and the point of several cases
 * here is what happens when it carries one grant and not the other.
 */
const BARANGAY_EMPLOYEE_GRANTS = [
  "org:resident:read",
  "org:resident:create",
  "org:duplicate:read",
  "org:duplicate:review",
];
/** §78's consolidator: reads the queue across barangays, judges nothing. */
const MUNICIPAL_EMPLOYEE_GRANTS = ["org:resident:read", "org:duplicate:read"];
/**
 * `org:resident:update` is on this list beside the merge, and §21.3 puts it
 * there: it is §51's contact grant, which `requireDuplicateMerger` requires
 * alongside `org:duplicate:merge` because §53's comparison shows a resident's
 * mobile number and a merger who may not see one cannot choose between two
 * (#96, §73).
 */
const MUNICIPAL_ADMIN_GRANTS = [
  ...BARANGAY_EMPLOYEE_GRANTS,
  "org:resident:update",
  "org:duplicate:merge",
];

let sanRoqueId = "";
let exampleCityId = "";
let barangayOne = "";
let poblacion = "";
let exampleCityBarangay = "";

type CandidatePayload = {
  id: string;
  score: number;
  threshold: number;
  signals: { signal: string; contribution: number }[];
  detectedAt: string;
  residentA: { id: string; residentCode: string; barangayId: string; barangayName: string };
  residentB: { id: string; residentCode: string; barangayId: string; barangayName: string };
};

type QueueBody = {
  error?: { code: string; message: string; correlationId: string };
  data?: { candidates: CandidatePayload[]; total: number; limit: number; offset: number };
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
  clerkUserId: string;
  role: string;
  permissions: string[];
  barangayId?: string | null;
}): Promise<string> {
  beginRequest(options.host, "/api/duplicates");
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

/** The barangay actor: their queue is the pairs wholly inside Barangay 1. */
const asBarangayOneEmployee = () =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2barangay_one",
    role: "org:barangay_employee",
    permissions: BARANGAY_EMPLOYEE_GRANTS,
    barangayId: barangayOne,
  });

/** §78's municipal employee: reads every barangay's pairs and decides none. */
const asMunicipalEmployee = () =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2municipal_employee",
    role: "org:municipal_employee",
    permissions: MUNICIPAL_EMPLOYEE_GRANTS,
  });

/** The one actor who can settle a pair reaching across two barangays. */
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
 * A resident, written directly.
 *
 * The registration route is #92's and #73's subject; what this suite needs is
 * two records in known barangays to hang a candidate off. The normalized
 * columns go through ADR-0007's own functions rather than being written by
 * hand, so the one case that runs real detection is matching against the same
 * values production would hold.
 */
async function resident(options: {
  municipalityId: string;
  barangayId: string;
  firstName: string;
  lastName: string;
  dateOfBirth?: string;
}): Promise<string> {
  residentSequence += 1;

  const name = {
    firstName: options.firstName,
    middleName: null,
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
      normalizedName: normalizeResidentName(name),
      normalizedPhone: normalizePhone(null),
    })
    // `.returning()` without a projection: the exported `db` is a union of the
    // two drivers and the narrowing overload is not available on it.
    .returning();

  return row!.id;
}

/**
 * A pending candidate over two residents, in the canonical order the table's
 * `CHECK` enforces.
 */
async function candidate(options: {
  municipalityId: string;
  one: string;
  other: string;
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
      score: options.score ?? 80,
      threshold: 70,
      signals: [
        { signal: "NAME_EXACT", contribution: 45 },
        { signal: "DATE_OF_BIRTH_EXACT", contribution: 30 },
      ],
    })
    .returning();

  return row!.id;
}

/**
 * A page as a caller receives it: through the handler, with ADR-0004's scope
 * key on the URL, because a read without one is refused by the wrapper.
 */
async function queueBody(
  search = "",
  host = SAN_ROQUE_HOST,
): Promise<{ status: number; body: QueueBody }> {
  beginRequest(host, `/api/duplicates${search}`);

  const url = new URL(`http://${host}/api/duplicates${search}`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  const response = await QUEUE(new Request(url));

  return { status: response.status, body: (await response.json()) as QueueBody };
}

async function decide(
  id: string,
  decision: string,
  host = SAN_ROQUE_HOST,
): Promise<{ status: number; body: { error?: { code: string } } }> {
  beginRequest(host, `/api/duplicates/${id}/decision`);

  const response = await DECIDE(
    new Request(`http://${host}/api/duplicates/${id}/decision`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision }),
    }),
    { params: Promise.resolve({ id }) },
  );

  return { status: response.status, body: (await response.json()) as { error?: { code: string } } };
}

const candidateRow = async (id: string) => {
  const [row] = await db
    .select()
    .from(duplicateCandidates)
    .where(eq(duplicateCandidates.id, id));

  return row!;
};

const reviewAuditRows = () =>
  db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.entityType, "duplicate_candidate"))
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
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

/** Two residents in Barangay 1 and a pending pair over them. */
async function withinBarangayOne(score = 75): Promise<string> {
  const [one, other] = await Promise.all([
    resident({ municipalityId: sanRoqueId, barangayId: barangayOne, firstName: "Ana", lastName: "Reyes" }),
    resident({ municipalityId: sanRoqueId, barangayId: barangayOne, firstName: "Anna", lastName: "Reyes" }),
  ]);

  return candidate({ municipalityId: sanRoqueId, one, other, score });
}

/** §7's story 18: one person registered in two barangays. */
async function acrossBarangays(score = 90): Promise<string> {
  const [one, other] = await Promise.all([
    resident({ municipalityId: sanRoqueId, barangayId: barangayOne, firstName: "Juan", lastName: "Dela Cruz" }),
    resident({ municipalityId: sanRoqueId, barangayId: poblacion, firstName: "Juan", lastName: "Dela Cruz" }),
  ]);

  return candidate({ municipalityId: sanRoqueId, one, other, score });
}

describe("the queue (§44)", () => {
  it("lists pending candidates with their scores, both records and the reasons, worst first", async () => {
    const [across, within] = [await acrossBarangays(90), await withinBarangayOne(75)];

    await asMunicipalAdmin();
    const { status, body } = await queueBody();

    expect(status).toBe(200);
    expect(body.data?.total).toBe(2);
    expect(body.data?.candidates.map((one) => one.id)).toEqual([across, within]);

    const [first] = body.data!.candidates;

    expect(first!.score).toBe(90);
    expect(first!.threshold).toBe(70);
    expect(first!.signals).toEqual([
      { signal: "NAME_EXACT", contribution: 45 },
      { signal: "DATE_OF_BIRTH_EXACT", contribution: 30 },
    ]);
    // Both records' identifying details, and the barangay of each — which is
    // what tells a reader they are looking at a cross-barangay pair.
    expect(first!.residentA.residentCode).toBeTruthy();
    expect(first!.residentB.residentCode).toBeTruthy();
    expect(
      [first!.residentA.barangayId, first!.residentB.barangayId].sort(),
    ).toEqual([barangayOne, poblacion].sort());
    expect(first!.residentA.barangayName).toBeTruthy();
  });

  it("pages rather than answering with every candidate a municipality has (§82)", async () => {
    await acrossBarangays(90);
    await withinBarangayOne(80);
    await withinBarangayOne(70);

    await asMunicipalAdmin();

    const firstPage = await queueBody("?limit=2");

    expect(firstPage.body.data?.candidates).toHaveLength(2);
    expect(firstPage.body.data?.total).toBe(3);
    expect(firstPage.body.data?.limit).toBe(2);

    const secondPage = await queueBody("?limit=2&offset=2");

    expect(secondPage.body.data?.candidates).toHaveLength(1);
    expect(secondPage.body.data?.total).toBe(3);
    // Disjoint: the order is the query's and is total, so no pair appears on
    // both pages and none is skipped between them.
    expect(secondPage.body.data?.candidates[0]!.id).not.toBe(
      firstPage.body.data?.candidates[0]!.id,
    );
  });

  it("answers a hand-edited window with the first page rather than a 422", async () => {
    await acrossBarangays();

    await asMunicipalAdmin();
    const { status, body } = await queueBody("?limit=nonsense&offset=-3");

    expect(status).toBe(200);
    expect(body.data?.offset).toBe(0);
    expect(body.data?.candidates).toHaveLength(1);
  });
});

describe("who reaches which pairs (§22.1, §61, §78)", () => {
  it("shows a municipality-wide reader the pairs whose records are in different barangays", async () => {
    const across = await acrossBarangays();

    await asMunicipalEmployee();
    const { body } = await queueBody();

    expect(body.data?.candidates.map((one) => one.id)).toEqual([across]);
  });

  it("shows a barangay actor only the pairs both of whose records are theirs", async () => {
    const within = await withinBarangayOne();

    await acrossBarangays();
    // A pair wholly inside the barangay next door.
    const [one, other] = await Promise.all([
      resident({ municipalityId: sanRoqueId, barangayId: poblacion, firstName: "Rosa", lastName: "Lim" }),
      resident({ municipalityId: sanRoqueId, barangayId: poblacion, firstName: "Rossa", lastName: "Lim" }),
    ]);
    await candidate({ municipalityId: sanRoqueId, one, other, score: 95 });

    await asBarangayOneEmployee();
    const { body } = await queueBody();

    // Neither the cross-barangay pair — half of it is a record they may not
    // read — nor the neighbouring barangay's own.
    expect(body.data?.candidates.map((two) => two.id)).toEqual([within]);
    expect(body.data?.total).toBe(1);
  });

  it("refuses a barangay actor the pair they cannot see, by id, exactly as a missing one", async () => {
    const across = await acrossBarangays();

    await asBarangayOneEmployee();

    expect((await decide(across, "NOT_DUPLICATE")).status).toBe(404);
    expect(
      (await decide("0189f0c0-0000-7000-8000-0000000000ff", "NOT_DUPLICATE")).status,
    ).toBe(404);
  });
});

describe("a pair whose record has left the register (§47, §44)", () => {
  it("is withheld from the queue and refused by id, in both directions", async () => {
    const across = await acrossBarangays();
    const alive = await withinBarangayOne(60);

    const pair = await candidateRow(across);

    // §47's archive, applied to one half of the pair after it was raised.
    await db
      .update(residents)
      .set({ status: "ARCHIVED", deletedAt: new Date(), deletionReason: "Moved away" })
      .where(eq(residents.id, pair.residentAId));

    await asMunicipalAdmin();
    const { body } = await queueBody();

    expect(body.data?.candidates.map((one) => one.id)).toEqual([alive]);
    expect(body.data?.total).toBe(1);

    // Refused identically to a candidate that does not exist, so the set a
    // reviewer can see and the set they can decide are the same set.
    const { status } = await decide(across, "CONFIRMED_DUPLICATE");

    expect(status).toBe(404);
    expect((await candidateRow(across)).status).toBe("PENDING");
  });

  it("comes back when the record does, with no judgement having been recorded", async () => {
    const across = await acrossBarangays();
    const pair = await candidateRow(across);

    await db
      .update(residents)
      .set({ status: "ARCHIVED", deletedAt: new Date(), deletionReason: "Recorded in error" })
      .where(eq(residents.id, pair.residentBId));

    await asMunicipalAdmin();
    expect((await queueBody()).body.data?.total).toBe(0);

    // §47's restore.
    await db
      .update(residents)
      .set({ status: "ACTIVE", deletedAt: null, deletionReason: null })
      .where(eq(residents.id, pair.residentBId));

    const { body } = await queueBody();

    expect(body.data?.candidates.map((one) => one.id)).toEqual([across]);
    expect((await candidateRow(across)).decidedAt).toBeNull();
  });
});

describe("another municipality's candidate is unreachable (§15, §61)", () => {
  it("is not listed, and cannot be decided by id", async () => {
    const mine = await acrossBarangays();

    const [one, other] = await Promise.all([
      resident({ municipalityId: exampleCityId, barangayId: exampleCityBarangay, firstName: "Juan", lastName: "Dela Cruz" }),
      resident({ municipalityId: exampleCityId, barangayId: exampleCityBarangay, firstName: "Juan", lastName: "Dela Cruz" }),
    ]);
    const theirs = await candidate({ municipalityId: exampleCityId, one, other, score: 99 });

    await asMunicipalAdmin();
    const { body } = await queueBody();

    expect(body.data?.candidates.map((two) => two.id)).toEqual([mine]);
    // Refused identically to an id that names nothing, so the refusal cannot be
    // used to establish that a candidate exists elsewhere (CODING_STANDARDS 7.2).
    expect((await decide(theirs, "CONFIRMED_DUPLICATE")).status).toBe(404);
    expect((await candidateRow(theirs)).status).toBe("PENDING");

    await asExampleCityAdmin();
    expect((await decide(mine, "CONFIRMED_DUPLICATE", EXAMPLE_CITY_HOST)).status).toBe(404);
    expect((await candidateRow(mine)).status).toBe("PENDING");
  });
});

describe("the two permissions (§21.3)", () => {
  it("refuses the queue to somebody without org:duplicate:read", async () => {
    await acrossBarangays();

    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      clerkUserId: "user_2reader_only",
      role: "org:municipal_employee",
      permissions: ["org:resident:read"],
    });

    const { status, body } = await queueBody();

    expect(status).toBe(403);
    expect(body.error?.code).toBe("FORBIDDEN");
  });

  it("refuses a decision to a municipal employee who holds only org:duplicate:read", async () => {
    const across = await acrossBarangays();

    await asMunicipalEmployee();

    // They can read the queue…
    expect((await queueBody()).status).toBe(200);
    // …and cannot settle anything on it (§78's "reads every barangay, mutates
    // none", and §7's story 18's reasoning).
    const { status, body } = await decide(across, "CONFIRMED_DUPLICATE");

    expect(status).toBe(403);
    expect(body.error?.code).toBe("FORBIDDEN");
    expect((await candidateRow(across)).status).toBe("PENDING");
    expect(await reviewAuditRows()).toHaveLength(0);
  });

  it("refuses on the permission before the id, so a refusal cannot probe for candidates", async () => {
    await asMunicipalEmployee();

    // An id that names nothing at all still answers 403 and not 404: the actor
    // was refused whatever they named (CODING_STANDARDS 7.2).
    expect(
      (await decide("0189f0c0-0000-7000-8000-0000000000ff", "NOT_DUPLICATE")).status,
    ).toBe(403);
  });

  it("offers the screen no decision control to somebody the route would refuse (§63)", async () => {
    await asMunicipalEmployee();
    beginRequest(SAN_ROQUE_HOST, "/duplicates");
    // `mayMerge` is false here too, and for its own key: §21.3 gives §78's
    // consolidator neither the review nor §53's merge (#96).
    expect(await duplicateReviewAccess()).toEqual({
      mayRead: true,
      mayReview: false,
      mayMerge: false,
    });

    await asMunicipalAdmin();
    beginRequest(SAN_ROQUE_HOST, "/duplicates");
    expect(await duplicateReviewAccess()).toEqual({
      mayRead: true,
      mayReview: true,
      mayMerge: true,
    });
  });
});

describe("recording a decision (§44, §46, §84)", () => {
  it.each(["CONFIRMED_DUPLICATE", "NOT_DUPLICATE"] as const)(
    "%s records the reviewer and the time, and takes the pair off the queue",
    async (decision) => {
      const across = await acrossBarangays();

      const actorId = await asMunicipalAdmin();
      const { status } = await decide(across, decision);

      expect(status).toBe(200);

      const row = await candidateRow(across);

      expect(row.status).toBe(decision);
      expect(row.decidedBy).toBe(actorId);
      expect(row.decidedAt).toBeInstanceOf(Date);

      const { body } = await queueBody();

      expect(body.data?.candidates).toEqual([]);
      expect(body.data?.total).toBe(0);
    },
  );

  it("writes one audit entry naming the transition and the actor (§46)", async () => {
    const across = await acrossBarangays();

    const actorId = await asMunicipalAdmin();
    await decide(across, "CONFIRMED_DUPLICATE");

    const [entry, ...rest] = await reviewAuditRows();

    expect(rest).toEqual([]);
    expect(entry!.action).toBe("duplicate_candidate.reviewed");
    expect(entry!.entityId).toBe(across);
    expect(entry!.actorId).toBe(actorId);
    expect(entry!.actorRole).toBe("org:municipal_admin");
    expect(entry!.municipalityId).toBe(sanRoqueId);
    expect(entry!.changedFields).toEqual(["status"]);
    expect(entry!.previousValues).toEqual({ status: "PENDING" });
    expect(entry!.newValues).toEqual({ status: "CONFIRMED_DUPLICATE" });
    // A pair reaching across two barangays belongs to the municipality and to
    // neither of them, so §46's scope is recorded as none rather than as one of
    // the two picked arbitrarily.
    expect(entry!.barangayId).toBeNull();
  });

  it("files a pair wholly inside one barangay under that barangay (§46)", async () => {
    const within = await withinBarangayOne();

    await asBarangayOneEmployee();
    await decide(within, "NOT_DUPLICATE");

    const [entry] = await reviewAuditRows();

    expect(entry!.barangayId).toBe(barangayOne);
  });

  it("refuses a second decision rather than overwriting the first reviewer", async () => {
    const across = await acrossBarangays();

    const adminId = await asMunicipalAdmin();
    await decide(across, "NOT_DUPLICATE");
    const before = await candidateRow(across);

    // A colleague pressing the other button on a page that was open.
    const { status, body } = await decide(across, "CONFIRMED_DUPLICATE");

    expect(status).toBe(409);
    expect(body.error?.code).toBe("CONFLICT");

    const after = await candidateRow(across);

    expect(after.status).toBe("NOT_DUPLICATE");
    expect(after.decidedBy).toBe(adminId);
    expect(after.decidedAt).toEqual(before.decidedAt);
    // The refused attempt appended nothing: §46 records transitions that
    // happened.
    expect(await reviewAuditRows()).toHaveLength(1);
  });

  it("refuses a judgement §44 does not offer, before anything is written", async () => {
    const across = await acrossBarangays();

    await asMunicipalAdmin();

    for (const refused of ["PENDING", "MERGED", "maybe"]) {
      const { status, body } = await decide(across, refused);

      expect(status, refused).toBe(422);
      expect(body.error?.code, refused).toBe("VALIDATION_FAILED");
    }

    expect((await candidateRow(across)).status).toBe("PENDING");
    expect(await reviewAuditRows()).toHaveLength(0);
  });
});

describe("a decided pair is never raised again (§7's story 10, §44)", () => {
  it.each(["CONFIRMED_DUPLICATE", "NOT_DUPLICATE"] as const)(
    "stays quiet after %s, on a later detection over the same two records",
    async (decision) => {
      const [one, other] = await Promise.all([
        resident({ municipalityId: sanRoqueId, barangayId: barangayOne, firstName: "Juan", lastName: "Dela Cruz" }),
        resident({ municipalityId: sanRoqueId, barangayId: poblacion, firstName: "Juan", lastName: "Dela Cruz" }),
      ]);
      const pair = await candidate({ municipalityId: sanRoqueId, one, other });

      const scoped = await asMunicipalAdmin();

      expect(scoped).toBeTruthy();

      // Detection finds the pair while it is pending, which is what makes the
      // second half of this case mean anything.
      const context = await resolvedContext();

      const before = await detectDuplicates(
        context,
        db,
        {
          firstName: "Juan",
          middleName: null,
          lastName: "Dela Cruz",
          suffix: null,
          dateOfBirth: "1990-01-15",
          sex: "MALE",
          purokSitio: null,
          houseNumber: null,
          street: null,
          additionalAddress: null,
          mobileNumber: null,
          barangayId: barangayOne,
          residentId: one,
        },
        DEFAULT_DUPLICATE_SCORING,
      );

      expect(before.map((one_) => one_.resident.id)).toContain(other);

      await decide(pair, decision);

      const after = await detectDuplicates(
        await resolvedContext(),
        db,
        {
          firstName: "Juan",
          middleName: null,
          lastName: "Dela Cruz",
          suffix: null,
          dateOfBirth: "1990-01-15",
          sex: "MALE",
          purokSitio: null,
          houseNumber: null,
          street: null,
          additionalAddress: null,
          mobileNumber: null,
          barangayId: barangayOne,
          residentId: one,
        },
        DEFAULT_DUPLICATE_SCORING,
      );

      expect(after.map((one_) => one_.resident.id)).not.toContain(other);
    },
  );
});

describe("the capability (§33, ADR-0013)", () => {
  it("makes the queue absent rather than empty when duplicate_detection is off", async () => {
    await acrossBarangays();
    await capability(sanRoqueId, DUPLICATE_DETECTION_FLAG, false);

    await asMunicipalAdmin();

    const { status, body } = await queueBody();

    // A 404 whose message is `NOT_FOUND`'s word for word: a capability a tenant
    // does not have reads as one that does not exist.
    expect(status).toBe(404);
    expect(body.error?.code).toBe("FEATURE_DISABLED");

    // …and the page has no surface at all, which is what "absent" means on the
    // screen rather than on the wire.
    beginRequest(SAN_ROQUE_HOST, "/duplicates");
    expect(await duplicateReviewAccess()).toBeNull();
  });

  it("grants nothing: the permission is still what refuses, flag on or off", async () => {
    const across = await acrossBarangays();

    await capability(sanRoqueId, DUPLICATE_DETECTION_FLAG, false);
    await asMunicipalEmployee();

    // The permission check comes first in the handler, so an actor who may not
    // decide is refused identically whether the capability exists here or not
    // (CODING_STANDARDS 1.5).
    expect((await decide(across, "CONFIRMED_DUPLICATE")).status).toBe(403);

    await capability(sanRoqueId, DUPLICATE_DETECTION_FLAG, true);
    expect((await decide(across, "CONFIRMED_DUPLICATE")).status).toBe(403);
  });
});

/**
 * The request context the signed-in session resolves to, for the one case that
 * calls a module function directly rather than through a route.
 */
async function resolvedContext() {
  const { resolveRequestContext } = await import("@/modules/auth");
  const resolution = await resolveRequestContext();

  if (resolution.kind !== "RESOLVED" || resolution.context.municipalityId === null) {
    throw new Error("the fixture's session did not resolve to a tenant");
  }

  return resolution.context as typeof resolution.context & { municipalityId: string };
}
