import { NextRequest } from "next/server";
import { and, eq, sql } from "drizzle-orm";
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
 * Ticket #105 end to end (PRD §46, §79, §82, §83, §21.3, §22.1): one
 * resident's whole change history, on the route the record's page reads.
 *
 * It runs against the local Postgres through the real handlers — the
 * registration, two corrections, a merge, an archive and a restore are all
 * *performed*, not inserted — so the entries asserted below are the ones the
 * writers actually produce. Clerk is faked at the SDK boundary (§16.1) in the
 * shape `tests/integration/resident-archival.test.ts` uses, and the fixtures
 * are that suite's.
 *
 * The five things this suite is for, none of which a unit test can reach:
 *
 * - **That all five actions land in the subject's history**, including §53's
 *   merge, which is recorded against the *survivor* — the only one of the five
 *   whose entity id is not the record the actor named.
 * - **§21.3's asymmetry.** A barangay employee holds `org:resident:read` and
 *   not `org:audit:read`, so they read the record and are refused its history.
 *   The denial is what CODING_STANDARDS 8.2 asks for rather than the approval
 *   alone.
 * - **§22.1 over the trail.** A barangay administrator reads their own
 *   barangay's resident history and meets another barangay's as a 404.
 * - **§79's indistinguishability**, asserted by comparing whole responses: a
 *   resident of another municipality and an id that names nothing must not
 *   differ in status, code or message.
 * - **§82's window**, applied in the database and tied on `(created_at, id)`,
 *   which is the boundary two entries written in one transaction would
 *   otherwise repeat or drop across.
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
const { DUPLICATE_DETECTION_FLAG } = await import("@/modules/duplicates");
const { normalizePhone, normalizeResidentName } = await import(
  "@/modules/residents/normalization"
);
const { RESIDENT_FIELDS } = await import("@/modules/residents/contract");
const { POST: REGISTER } = await import("@/app/api/residents/route");
const { PATCH: EDIT_RESIDENT } = await import("@/app/api/residents/[id]/route");
const { POST: ARCHIVE_RESIDENT } = await import(
  "@/app/api/residents/[id]/archive/route"
);
const { POST: RESTORE_RESIDENT } = await import(
  "@/app/api/residents/[id]/restore/route"
);
const { POST: MERGE } = await import("@/app/api/duplicates/[id]/merge/route");
const { GET: HISTORY } = await import("@/app/api/residents/[id]/history/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "6d1f0f3c-2a44-4a6e-9b2f-7c8d1e4a5b61";

const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";

const BARANGAY_EMPLOYEE = "org:barangay_employee";
const BARANGAY_ADMIN = "org:barangay_admin";
const MUNICIPAL_EMPLOYEE = "org:municipal_employee";
const MUNICIPAL_ADMIN = "org:municipal_admin";

const READ = "org:resident:read";
const CREATE = "org:resident:create";
const UPDATE = "org:resident:update";
const ARCHIVE = "org:resident:archive";
const RESTORE = "org:resident:restore";
const AUDIT = "org:audit:read";
const DUPLICATE_READ = "org:duplicate:read";
const MERGE_GRANT = "org:duplicate:merge";

/** §21.3's barangay **employee**: the registry, and no audit grant. */
const BARANGAY_GRANTS = [READ, CREATE, UPDATE, DUPLICATE_READ];
/** Their administrator: the same, plus §47's pair, §53's merge and §46's read. */
const BARANGAY_ADMIN_GRANTS = [
  ...BARANGAY_GRANTS,
  ARCHIVE,
  RESTORE,
  MERGE_GRANT,
  AUDIT,
];
/** §78's "reads every barangay, mutates none" — and reads the trail. */
const MUNICIPAL_EMPLOYEE_GRANTS = [READ, AUDIT];

/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT = "test";

const ARCHIVE_REASON = "Moved to Cebu City in March.";

/** A UUID v7 that names nothing, for the half of §79 that is not a real row. */
const UNKNOWN_ID = "0192f0e1-4c2a-7f3b-8a11-0000000000ff";

let sanRoqueId = "";
let exampleCityId = "";
let barangayOne = "";
let poblacion = "";
let exampleCityBarangay = "";
let residentSequence = 0;

type ErrorBody = {
  error?: { code: string; message: string; correlationId: string };
};

type HistoryEntry = {
  id: string;
  entityType: string;
  entityId: string;
  action: string;
  actor:
    | { kind: "USER"; clerkUserId: string; status: string }
    | { kind: "ROLE_ONLY" }
    | { kind: "SYSTEM" };
  actorRole: string | null;
  barangayId: string | null;
  createdAt: string;
  changes: {
    hasPrevious: boolean;
    fields: {
      field: string;
      label: string;
      previous: { kind: string; text?: string } | null;
      next: { kind: string; text?: string };
    }[];
  };
};

type HistoryBody = ErrorBody & {
  data?: {
    entries: HistoryEntry[];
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

const BARANGAY_ONE_EMPLOYEE = "user_2barangay_one";
const BARANGAY_ONE_ADMIN = "user_2barangay_one_admin";
const POBLACION_ADMIN = "user_2poblacion_admin";
const MUNICIPAL = "user_2municipal";

const asBarangayOneEmployee = (permissions: string[] = BARANGAY_GRANTS) =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: BARANGAY_ONE_EMPLOYEE,
    barangayId: barangayOne,
    permissions,
  });

const asBarangayOneAdmin = (permissions: string[] = BARANGAY_ADMIN_GRANTS) =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: BARANGAY_ONE_ADMIN,
    role: BARANGAY_ADMIN,
    barangayId: barangayOne,
    permissions,
  });

const asPoblacionAdmin = () =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: POBLACION_ADMIN,
    role: BARANGAY_ADMIN,
    barangayId: poblacion,
    permissions: BARANGAY_ADMIN_GRANTS,
  });

const asMunicipalEmployee = () =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: MUNICIPAL,
    role: MUNICIPAL_EMPLOYEE,
    permissions: MUNICIPAL_EMPLOYEE_GRANTS,
  });

const asMunicipalAdmin = () =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2admin",
    role: MUNICIPAL_ADMIN,
    permissions: [...BARANGAY_ADMIN_GRANTS],
  });

const asExampleCityAdmin = () =>
  signIn({
    host: EXAMPLE_CITY_HOST,
    organizationId: EXAMPLE_CITY_ORG,
    clerkUserId: "user_2examplecity",
    role: BARANGAY_ADMIN,
    barangayId: exampleCityBarangay,
    permissions: BARANGAY_ADMIN_GRANTS,
  });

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

const residentInput = (overrides: Record<string, unknown> = {}) => ({
  firstName: "Juan",
  middleName: "Santos",
  lastName: "Dela Cruz",
  dateOfBirth: "1990-01-15",
  sex: "MALE",
  civilStatus: "SINGLE",
  ...overrides,
});

async function register(body: unknown): Promise<string> {
  const host = request.headers.get("host");
  const response = await REGISTER(
    new Request(`http://${host}/api/residents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
  const { data } = (await response.json()) as {
    data?: { outcome: string; resident?: { id: string } };
  };

  expect(response.status).toBe(201);
  expect(data?.outcome).toBe("REGISTERED");

  return data!.resident!.id;
}

async function edit(id: string, body: unknown): Promise<Response> {
  const host = request.headers.get("host");

  return EDIT_RESIDENT(
    new Request(`http://${host}/api/residents/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) } as RouteContext<"/api/residents/[id]">,
  );
}

function archive(id: string): Promise<Response> {
  const host = request.headers.get("host");

  return ARCHIVE_RESIDENT(
    new Request(`http://${host}/api/residents/${id}/archive`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: ARCHIVE_REASON }),
    }),
    { params: Promise.resolve({ id }) } as RouteContext<"/api/residents/[id]/archive">,
  );
}

function restore(id: string): Promise<Response> {
  const host = request.headers.get("host");

  return RESTORE_RESIDENT(
    new Request(`http://${host}/api/residents/${id}/restore`, { method: "POST" }),
    { params: Promise.resolve({ id }) } as RouteContext<"/api/residents/[id]/restore">,
  );
}

/**
 * The history as the record's page reads it: a `GET` with ADR-0004's scope key
 * and whatever window the case is about.
 */
async function history(
  id: string,
  params: Record<string, string> = {},
): Promise<{ status: number; body: HistoryBody }> {
  const host = request.headers.get("host");
  const url = new URL(`http://${host}/api/residents/${id}/history`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  for (const [name, value] of Object.entries(params)) {
    url.searchParams.set(name, value);
  }

  const response = await HISTORY(new Request(url), {
    params: Promise.resolve({ id }),
  } as RouteContext<"/api/residents/[id]/history">);

  return { status: response.status, body: (await response.json()) as HistoryBody };
}

/** A resident written directly — a second record for §53's merge to absorb. */
async function plainResident(options: {
  municipalityId: string;
  barangayId: string;
  firstName?: string;
  lastName?: string;
}): Promise<string> {
  residentSequence += 1;

  const name = {
    firstName: options.firstName ?? "Juan",
    middleName: null,
    lastName: options.lastName ?? "Dela Cruz",
    suffix: null,
  };
  const [row] = await db
    .insert(residents)
    .values({
      municipalityId: options.municipalityId,
      barangayId: options.barangayId,
      residentCode: `R-${String(residentSequence).padStart(4, "0")}`,
      ...name,
      dateOfBirth: "1990-01-15",
      sex: "MALE",
      civilStatus: "SINGLE",
      normalizedName: normalizeResidentName(name),
      normalizedPhone: normalizePhone(null),
    })
    .returning();

  return row!.id;
}

/** A confirmed candidate over two records, in the canonical order the
 * `CHECK` enforces. */
async function confirmedCandidate(one: string, other: string): Promise<string> {
  const [residentAId, residentBId] = one < other ? [one, other] : [other, one];
  const [row] = await db
    .insert(duplicateCandidates)
    .values({
      municipalityId: sanRoqueId,
      residentAId,
      residentBId,
      score: 85,
      threshold: 70,
      status: "CONFIRMED_DUPLICATE",
      signals: [{ signal: "NAME_EXACT", contribution: 45 }],
    })
    .returning();

  return row!.id;
}

function merge(candidateId: string, survivorId: string): Promise<Response> {
  const host = request.headers.get("host");
  /*
    Every §39 field taken from the survivor. §53 requires a choice for each
    field the two records disagree on and this suite is not about which values
    win — naming the survivor for all of them is the one answer that is
    complete whatever the fixtures happen to differ in.
  */
  const choices = Object.fromEntries(RESIDENT_FIELDS.map((field) => [field, survivorId]));

  return MERGE(
    new Request(`http://${host}/api/duplicates/${candidateId}/merge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ survivorId, choices }),
    }),
    { params: Promise.resolve({ id: candidateId }) } as RouteContext<
      "/api/duplicates/[id]/merge"
    >,
  );
}

async function barangayIdNamed(municipalityId: string, name: string): Promise<string> {
  const [row] = await db
    .select({ id: barangays.id })
    .from(barangays)
    .where(and(eq(barangays.municipalityId, municipalityId), eq(barangays.name, name)));

  return row!.id;
}

/**
 * One record with all five of §46's resident events against it, performed in
 * the order a registry actually produces them.
 *
 * The merge comes before the archive because §53 refuses a survivor that is
 * not in circulation, and the restore last so the record ends readable — which
 * is what a reader of its history would be looking at.
 *
 * Every step is performed through its own route as the actor who would perform
 * it, so the entries are the writers' own: the employee registers and
 * corrects, the administrator merges, archives and restores.
 */
async function mutatedResident(): Promise<{ survivorId: string; absorbedId: string }> {
  await asBarangayOneEmployee();

  const survivorId = await register(residentInput());

  expect((await edit(survivorId, { lastName: "De la Cruz" })).status).toBe(200);
  expect((await edit(survivorId, { dateOfBirth: "1990-01-16" })).status).toBe(200);

  const absorbedId = await plainResident({
    municipalityId: sanRoqueId,
    barangayId: barangayOne,
    lastName: "De la Cruz",
  });
  const candidateId = await confirmedCandidate(survivorId, absorbedId);

  await asBarangayOneAdmin();

  expect((await merge(candidateId, survivorId)).status).toBe(200);
  expect((await archive(survivorId)).status).toBe(200);
  expect((await restore(survivorId)).status).toBe(200);

  return { survivorId, absorbedId };
}

/**
 * Two records in two barangays, consolidated into one — the shape §53 files
 * under the municipality and under neither unit (`mergeBarangay` in
 * `src/modules/duplicates/merge.ts`).
 *
 * The survivor is Barangay 1's and the absorbed record is Poblacion's, so
 * there are two barangay administrators with a claim on the event and the
 * suite can ask both. The merge is a municipal administrator's because a
 * barangay one reaches neither record's pair.
 */
async function crossBarangayMerge(): Promise<{
  survivorId: string;
  absorbedId: string;
}> {
  await asBarangayOneEmployee();

  const survivorId = await register(residentInput());
  const absorbedId = await plainResident({
    municipalityId: sanRoqueId,
    barangayId: poblacion,
  });
  const candidateId = await confirmedCandidate(survivorId, absorbedId);

  await asMunicipalAdmin();

  expect((await merge(candidateId, survivorId)).status).toBe(200);

  return { survivorId, absorbedId };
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
  residentSequence = 0;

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
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

describe("every mutation that touched the record (§46)", () => {
  it("reports all five actions, newest first, one entry per mutation", async () => {
    const { survivorId } = await mutatedResident();

    await asBarangayOneAdmin();
    const { status, body } = await history(survivorId);

    expect(status).toBe(200);
    expect(body.data?.entries.map((entry) => entry.action)).toEqual([
      "resident.restored",
      "resident.archived",
      "resident.merged",
      "resident.updated",
      "resident.updated",
      "resident.created",
    ]);
    expect(body.data?.total).toBe(6);
    // Every entry is about this record and no other: §53's merge is filed
    // against the survivor, which is the one an auditor looks up.
    for (const entry of body.data!.entries) {
      expect(entry.entityId).toBe(survivorId);
      expect(entry.entityType).toBe("resident");
    }
  });

  it("names the actor, the role held at the time, the action and the instant", async () => {
    const { survivorId } = await mutatedResident();

    await asBarangayOneAdmin();
    const { body } = await history(survivorId);
    const registered = body.data!.entries.at(-1)!;
    const restored = body.data!.entries[0]!;

    expect(registered.actor).toEqual({
      kind: "USER",
      clerkUserId: BARANGAY_ONE_EMPLOYEE,
      status: "ACTIVE",
    });
    expect(registered.actorRole).toBe(BARANGAY_EMPLOYEE);
    expect(Date.parse(registered.createdAt)).not.toBeNaN();

    // The role is the row's own snapshot, so the two actors are reported as
    // they were rather than as the mirror now stands (§46, #103).
    expect(restored.actor).toMatchObject({ clerkUserId: BARANGAY_ONE_ADMIN });
    expect(restored.actorRole).toBe(BARANGAY_ADMIN);
  });

  it("reports the role the row recorded even after the actor is promoted", async () => {
    await asBarangayOneEmployee();

    const id = await register(residentInput());

    // The same person, now an administrator. §46 asks for the capacity they
    // held at the time, which is why `audit_logs.actor_role` is a column and
    // not a join.
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      clerkUserId: BARANGAY_ONE_EMPLOYEE,
      role: BARANGAY_ADMIN,
      barangayId: barangayOne,
      permissions: BARANGAY_ADMIN_GRANTS,
    });

    const { body } = await history(id);

    expect(body.data?.entries[0]?.actorRole).toBe(BARANGAY_EMPLOYEE);
  });

  it("says which fields each correction moved, with before and after", async () => {
    await asBarangayOneEmployee();

    const id = await register(residentInput());

    await edit(id, { dateOfBirth: "1990-01-16" });
    await asBarangayOneAdmin();

    const { body } = await history(id);
    const [corrected, registered] = body.data!.entries;

    expect(corrected?.action).toBe("resident.updated");
    expect(corrected?.changes.hasPrevious).toBe(true);
    expect(corrected?.changes.fields).toEqual([
      {
        field: "dateOfBirth",
        label: "Date of birth",
        previous: { kind: "TEXT", text: "January 15, 1990" },
        next: { kind: "TEXT", text: "January 16, 1990" },
      },
    ]);

    // A registration has no before side, so the entry says so rather than
    // rendering a column of "None" (#104).
    expect(registered?.changes.hasPrevious).toBe(false);
    expect(registered?.changes.fields.every((field) => field.previous === null)).toBe(
      true,
    );
  });

  it("never puts the raw diff columns on the wire (§73, #104)", async () => {
    await asBarangayOneEmployee();

    const id = await register(residentInput());

    await asBarangayOneAdmin();

    const entry = (await history(id)).body.data!.entries[0]!;

    expect(entry).not.toHaveProperty("previousValues");
    expect(entry).not.toHaveProperty("newValues");
    expect(entry).not.toHaveProperty("changedFields");
  });
});

describe("who may read a resident's history (§21.3, §22.1, §33)", () => {
  it("refuses a barangay employee, who holds no org:audit:read", async () => {
    await asBarangayOneEmployee();

    const id = await register(residentInput());
    const { status, body } = await history(id);

    // The record itself is theirs to read; its history is not (§21.3's
    // asymmetry, which is the whole of this criterion).
    expect(status).toBe(403);
    expect(body.error?.code).toBe("FORBIDDEN");
  });

  it("answers a barangay administrator about their own barangay's record", async () => {
    await asBarangayOneEmployee();

    const id = await register(residentInput());

    await asBarangayOneAdmin();

    expect((await history(id)).status).toBe(200);
  });

  it("answers another barangay's administrator as if the record did not exist", async () => {
    await asBarangayOneEmployee();

    const id = await register(residentInput());

    await asPoblacionAdmin();
    const outOfScope = await history(id);
    const unknown = await history(UNKNOWN_ID);

    expect(outOfScope.status).toBe(404);
    expect(outOfScope.body.error?.code).toBe("NOT_FOUND");
    // §79: the two cases cannot differ in status, code or message, because
    // they are not two cases.
    expect(outOfScope.body).toEqual(unknown.body);
  });

  it("answers another municipality's resident the same way as one that does not exist", async () => {
    await asBarangayOneEmployee();

    const id = await register(residentInput());

    await asExampleCityAdmin();
    const foreign = await history(id);
    const unknown = await history(UNKNOWN_ID);

    expect(foreign.status).toBe(404);
    expect(foreign.body).toEqual(unknown.body);
  });

  it("lets a municipal employee read every barangay's history (§78)", async () => {
    await asBarangayOneEmployee();

    const id = await register(residentInput());

    await asMunicipalEmployee();
    const { status, body } = await history(id);

    expect(status).toBe(200);
    expect(body.data?.total).toBe(1);
  });

  it("refuses a municipality without the registry, permission or not (§33)", async () => {
    await asBarangayOneEmployee();

    const id = await register(residentInput());

    await capability(sanRoqueId, RESIDENT_REGISTRY_FLAG, false);
    await asBarangayOneAdmin();

    const refused = await history(id);

    expect(refused.status).toBe(404);
    expect(refused.body.error?.code).toBe("FEATURE_DISABLED");
  });

  it("refuses the permission before the flag, so the flag grants nothing", async () => {
    await asBarangayOneEmployee();

    const id = await register(residentInput());

    await capability(sanRoqueId, RESIDENT_REGISTRY_FLAG, false);
    await asBarangayOneEmployee();

    // The same 403 they meet with the capability on (CODING_STANDARDS 1.5).
    expect((await history(id)).status).toBe(403);
  });

  it("refuses a barangay role with no barangay assigned yet (§56.1)", async () => {
    await asBarangayOneEmployee();

    const id = await register(residentInput());

    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      clerkUserId: "user_2unassigned",
      role: BARANGAY_ADMIN,
      barangayId: null,
      permissions: BARANGAY_ADMIN_GRANTS,
    });

    // No scope reaches no rows, and is refused rather than silently matching
    // everything (CODING_STANDARDS 1.4).
    expect((await history(id)).status).toBe(403);
  });
});

describe("a merged-away id (§44, §53; ADR-0006)", () => {
  it("answers with the survivor's history, as the record itself does", async () => {
    const { survivorId, absorbedId } = await mutatedResident();

    await asBarangayOneAdmin();
    const followed = await history(absorbedId);

    expect(followed.status).toBe(200);
    // Every entry is the survivor's: the withdrawn id names the person, and
    // the person's record is the one in circulation.
    expect(followed.body.data?.entries.every((e) => e.entityId === survivorId)).toBe(
      true,
    );
    expect(followed.body.data).toEqual((await history(survivorId)).body.data);
  });
});

describe("§53's merge, and where it is filed (§46, §22.1)", () => {
  it("is in the survivor's history for the barangay that owns both records", async () => {
    const { survivorId } = await mutatedResident();

    await asBarangayOneAdmin();

    const merged = (await history(survivorId)).body.data!.entries.filter(
      (entry) => entry.action === "resident.merged",
    );

    expect(merged).toHaveLength(1);
    expect(merged[0]?.barangayId).toBe(barangayOne);
  });

  it("is filed under the municipality when the two records were in different barangays", async () => {
    const { survivorId } = await crossBarangayMerge();

    const municipal = (await history(survivorId)).body.data!.entries;

    expect(municipal.some((entry) => entry.action === "resident.merged")).toBe(true);
    expect(
      municipal.find((entry) => entry.action === "resident.merged")?.barangayId,
    ).toBeNull();
  });

  it("is in the surviving barangay's own administrator's reading of the record", async () => {
    /*
      **The half this suite previously asserted the other way round, and the
      ruling that reversed it.** A consolidation reaching across two units is
      filed under the municipality, so `actorScoped` — which hides a null
      `barangay_id` from a barangay-scoped reader — would keep the most
      consequential mutation a record can undergo, the one that absorbed
      another person's record into it, from the administrator accountable for
      that record. That defeats the question §46 exists to answer, asked by the
      reader it was written for.

      So `listEntityAuditLogs` is `tenantOwned` plus the entity, which is
      CODING_STANDARDS 1.2's documented exception rather than a lapse in it:
      reachability is what gates a per-entity history, and the route proved it
      before reading one — `findResidentOrSurvivor` under the actor's scope,
      ahead of the trail query and not beside it. Once admitted to the record,
      the reader reads the whole of the record's history. The next test is what
      makes that safe, and the two must be read together.
    */
    const { survivorId } = await crossBarangayMerge();

    await asBarangayOneAdmin();

    const barangay = (await history(survivorId)).body.data!.entries;
    const merged = barangay.filter((entry) => entry.action === "resident.merged");

    expect(merged).toHaveLength(1);
    // The municipality's entry, read by a barangay administrator: it is the
    // row §53 filed under no barangay and not some second copy of it.
    expect(merged[0]?.barangayId).toBeNull();
    // And the rest of the record's history is what it always was, so this is
    // one entry added to their reading rather than a different reading.
    expect(barangay.some((entry) => entry.action === "resident.created")).toBe(true);
  });

  it("does not let the absorbed record's barangay open the survivor at all", async () => {
    /*
      **The half that must never silently widen**, and the reason the one above
      is safe. Poblacion's administrator owned the record that was absorbed, so
      they have the strongest claim any out-of-scope reader could have — and
      they still cannot open the survivor's history, because the survivor is
      Barangay 1's record and `findResidentOrSurvivor` answers `null` for it.
      The old id is asked as well, since following a merge pointer is exactly
      where a scope check would be lost: every hop is scoped (#96, ADR-0006).

      Both answer identically to an id that names nothing anywhere — same
      status, same code, same message — because they are the same answer (§15,
      §79, CODING_STANDARDS 7.2). If widening the history read ever reached
      past the subject, this is the assertion that says so.
    */
    const { survivorId, absorbedId } = await crossBarangayMerge();

    await asPoblacionAdmin();

    const survivor = await history(survivorId);
    const followed = await history(absorbedId);
    const unknown = await history(UNKNOWN_ID);

    expect(survivor.status).toBe(404);
    expect(survivor.body).toEqual(unknown.body);
    expect(followed.status).toBe(404);
    expect(followed.body).toEqual(unknown.body);
  });
});

describe("a long history is paged (§82, CODING_STANDARDS 4.7)", () => {
  it("windows in the database and reports the whole total beside it", async () => {
    await asBarangayOneEmployee();

    const id = await register(residentInput());

    for (const citizenship of ["Filipino A", "Filipino B", "Filipino C"]) {
      expect((await edit(id, { citizenship })).status).toBe(200);
    }

    await asBarangayOneAdmin();

    const first = await history(id, { limit: "2", offset: "0" });
    const second = await history(id, { limit: "2", offset: "2" });

    expect(first.body.data?.entries).toHaveLength(2);
    expect(first.body.data?.total).toBe(4);
    expect(first.body.data?.limit).toBe(2);
    expect(second.body.data?.entries).toHaveLength(2);
    expect(second.body.data?.offset).toBe(2);

    // No entry appears on both pages: the order is total, tied on the id, so
    // a boundary cannot repeat or drop one (ADR-0003).
    const ids = [...first.body.data!.entries, ...second.body.data!.entries].map(
      (entry) => entry.id,
    );

    expect(new Set(ids).size).toBe(4);
  });

  it("pages a run of entries that share a timestamp without losing one", async () => {
    await asBarangayOneEmployee();

    const id = await register(residentInput());

    await asMunicipalAdmin();

    /*
      Six entries written with one `created_at`, which is what two rows
      committed in the same transaction look like (§84) and is the boundary the
      `(created_at, id)` tiebreak exists for. Written directly, because no
      route produces six events in one instant and the point is the *order*
      rather than the writer.
    */
    const sharedInstant = new Date("2026-03-01T00:00:00.000Z");

    await db.insert(auditLogs).values(
      Array.from({ length: 6 }, () => ({
        municipalityId: sanRoqueId,
        barangayId: barangayOne,
        entityType: "resident",
        entityId: id,
        action: "resident.updated",
        actorRole: BARANGAY_EMPLOYEE,
        createdAt: sharedInstant,
      })),
    );

    const pages = await Promise.all(
      [0, 2, 4, 6].map((offset) => history(id, { limit: "2", offset: String(offset) })),
    );
    const seen = pages.flatMap((page) => page.body.data!.entries.map((e) => e.id));

    expect(seen).toHaveLength(7);
    expect(new Set(seen).size).toBe(7);
  });

  it("re-applies §82's ceiling rather than trusting the address", async () => {
    await asBarangayOneEmployee();

    const id = await register(residentInput());

    await asBarangayOneAdmin();

    const refused = await history(id, { limit: "1000" });

    // The contract refuses a window past the ceiling at the boundary
    // (CODING_STANDARDS 2.4); the repository re-applies it for the caller with
    // no request behind it.
    expect(refused.status).toBe(422);
    expect(refused.body.error?.code).toBe("VALIDATION_FAILED");
  });
});
