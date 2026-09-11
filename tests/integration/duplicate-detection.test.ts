import { NextRequest } from "next/server";
import { and, asc, eq, sql } from "drizzle-orm";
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

/**
 * Ticket #92 end to end (PRD §41, §42, §43, §44, §45, §61, §84, §86): a
 * barangay employee registers somebody the registry may already hold, is told
 * what it found and why, and nothing is written until they say what to do
 * about it.
 *
 * It runs against the local Postgres through the real route handler, so §62's
 * pipeline, the permission and scope pairing (CODING_STANDARDS 1.3), §33's
 * gate, the `pg_trgm` retrieval, the transaction the resident shares with its
 * audit row and its candidates (§84), and the constraints on
 * `duplicate_candidates` are the production ones. Clerk is the one thing
 * faked, at the SDK boundary (§16.1), in the shape
 * `tests/integration/resident-registration.test.ts` uses.
 *
 * Three things are deliberately asserted here and not in
 * `tests/unit/duplicate-scoring.test.ts`: what the *query* fetches, because
 * retrieval is index work; that this repository's trigram similarity agrees
 * with PostgreSQL's own, because the scorer would otherwise be free to drift
 * from the query that feeds it; and the tenancy, because a constraint only
 * holds against a real database.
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

/** Set for §86's case: detection failing has to be loud *and* fatal (#92b). */
const detection = vi.hoisted(() => ({ failWith: null as Error | null }));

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

/**
 * The retrieval query, replaceable by a throw.
 *
 * Faked at the repository rather than at the driver, because the failure §86
 * is about is "the matching did not happen" and there is no input to a healthy
 * database that produces it. Everything above it — the log line, the rethrow,
 * the transaction rolling back — is the production code.
 */
vi.mock("@/modules/duplicates/repository", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/duplicates/repository")>();

  return {
    ...actual,
    findSimilarResidents: async (
      ...args: Parameters<typeof actual.findSimilarResidents>
    ): ReturnType<typeof actual.findSimilarResidents> => {
      if (detection.failWith !== null) {
        throw detection.failWith;
      }

      return actual.findSimilarResidents(...args);
    },
  };
});

const { db, closeClient, transactionalDb } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { trustedRequestHeaders } = await import("@/proxy");
const { featureFlagRowCache } = await import("@/modules/feature-flags/source");
const { RESIDENT_REGISTRY_FLAG, RESIDENT_REGISTERED } = await import(
  "@/modules/residents"
);
const { DUPLICATE_DETECTION_FLAG } = await import("@/modules/duplicates");
const { nameSimilarity } = await import("@/modules/duplicates/trigram");
const { DEFAULT_DUPLICATE_SCORING, DEFAULT_DUPLICATE_THRESHOLD } = await import(
  "@/modules/duplicates/configuration"
);
const { detectDuplicates, findDuplicateCandidate } = await import("@/modules/duplicates");
const { POST: REGISTER } = await import("@/app/api/residents/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "6d1f0f3c-2a44-4a6e-9b2f-7c8d1e4a5b61";

const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";

const BARANGAY_EMPLOYEE = "org:barangay_employee";
const BARANGAY_GRANTS = [
  "org:resident:read",
  "org:resident:create",
  "org:resident:update",
  "org:duplicate:read",
  "org:duplicate:review",
];

/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT = "test";

let sanRoqueId = "";
let exampleCityId = "";
let barangayOne = "";
let poblacion = "";
let exampleCityBarangay = "";

type Candidate = {
  resident: {
    id: string;
    residentCode: string;
    firstName: string;
    middleName: string | null;
    lastName: string;
    suffix: string | null;
    dateOfBirth: string;
    barangayId: string;
    barangayName: string;
  };
  score: number;
  threshold: number;
  signals: { signal: string; contribution: number }[];
  /** §43's two decisions, answered by the route rather than by the dialog
   * (#93; `PossibleDuplicatePayload`). */
  readable: boolean;
  settledByProceeding: boolean;
};

type RegistrationBody = {
  error?: { code: string; message: string; correlationId: string };
  data?:
    | { outcome: "REGISTERED"; resident: { id: string; residentCode: string } }
    | { outcome: "DUPLICATES_FOUND"; candidates: Candidate[] };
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
  barangayId?: string | null;
}): Promise<void> {
  beginRequest(options.host, "/api/residents");
  clerk.session = {
    userId: options.clerkUserId,
    orgId: options.organizationId,
    orgRole: BARANGAY_EMPLOYEE,
    orgPermissions: BARANGAY_GRANTS,
  };
  clerk.publicMetadata = {};

  await mirrorMembership(db, {
    clerkOrgId: options.organizationId,
    clerkUserId: options.clerkUserId,
    role: BARANGAY_EMPLOYEE,
    barangayId: options.barangayId ?? null,
  });
}

const asBarangayOneEmployee = () =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2barangay_one",
    barangayId: barangayOne,
  });

/** A colleague one barangay over, in the same municipality (§7's story 18). */
const asPoblacionEmployee = () =>
  signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    clerkUserId: "user_2poblacion",
    barangayId: poblacion,
  });

const asExampleCityEmployee = () =>
  signIn({
    host: EXAMPLE_CITY_HOST,
    organizationId: EXAMPLE_CITY_ORG,
    clerkUserId: "user_2examplecity",
    barangayId: exampleCityBarangay,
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

/** The resident every case is a variation on (§39's five required fields). */
const residentInput = (overrides: Record<string, unknown> = {}) => ({
  firstName: "Juan",
  lastName: "Dela Cruz",
  dateOfBirth: "1990-01-15",
  sex: "MALE",
  civilStatus: "SINGLE",
  ...overrides,
});

/**
 * One request, as one request: the per-request scope React's `cache` memoizes
 * inside is reset before every call, so two registrations in one case resolve
 * their session and their tenant independently — which is what they do in
 * production and what makes "a colleague files a record between the two
 * submissions" expressible at all.
 */
const register = (body: unknown, host = SAN_ROQUE_HOST) => {
  beginRequest(host, "/api/residents");

  return REGISTER(
    new Request(`http://${host}/api/residents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
};

async function registerBody(
  body: unknown,
  host = SAN_ROQUE_HOST,
): Promise<{ status: number; body: RegistrationBody }> {
  const response = await register(body, host);

  return { status: response.status, body: (await response.json()) as RegistrationBody };
}

/** A registration that is expected to go through, with nothing acknowledged. */
async function registered(
  overrides: Record<string, unknown> = {},
  host = SAN_ROQUE_HOST,
): Promise<string> {
  const { status, body } = await registerBody(residentInput(overrides), host);

  expect(status).toBe(201);
  expect(body.data?.outcome).toBe("REGISTERED");

  return (body.data as { resident: { id: string } }).resident.id;
}

/**
 * A registration that goes through whatever detection has to say: submit,
 * acknowledge whatever came back, submit again.
 *
 * What a clerk does when the record really is a different person, and the
 * fixture for a case whose subject is the *next* registration rather than this
 * one.
 */
async function registeredPastWarnings(
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const { status, body } = await registerBody(residentInput(overrides));

  if (status === 201) {
    return (body.data as { resident: { id: string } }).resident.id;
  }

  expect(body.data?.outcome).toBe("DUPLICATES_FOUND");

  return registered({
    ...overrides,
    acknowledgedDuplicates: candidatesOf(body).map((one) => one.resident.id),
  });
}

const candidatesOf = (body: RegistrationBody): Candidate[] =>
  (body.data as { candidates: Candidate[] }).candidates;

const rowsOf = (municipalityId: string) =>
  db
    .select()
    .from(residents)
    .where(eq(residents.municipalityId, municipalityId))
    .orderBy(asc(residents.residentCode));

const candidateRows = () =>
  db.select().from(duplicateCandidates).orderBy(asc(duplicateCandidates.createdAt));

/** §46's rows for the registrations themselves, ignoring anything else. */
const registrationAudits = () =>
  db.select().from(auditLogs).where(eq(auditLogs.action, RESIDENT_REGISTERED));

/**
 * How many resident codes the municipality has spent.
 *
 * The counter is created on demand by the first registration, so no row is
 * none spent — and a rolled-back registration must leave it exactly where it
 * was, or the next one skips a number nobody holds.
 */
async function allocatedCodes(municipalityId: string): Promise<number> {
  const [row] = await db
    .select({ nextValue: residentCodeCounters.nextValue })
    .from(residentCodeCounters)
    .where(eq(residentCodeCounters.municipalityId, municipalityId));

  return (row?.nextValue ?? 1) - 1;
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
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings}, ${featureFlags}, ${barangays}, ${residents}, ${residentCodeCounters}, ${duplicateCandidates} cascade`,
  );
  await seed(db);
  featureFlagRowCache.clear();

  detection.failWith = null;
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

  // The actor #92 is written about, signed in for every case; the ones about
  // another barangay or another municipality sign in over the top.
  await asBarangayOneEmployee();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

describe("registering somebody the registry may already hold (§42, §43, §45)", () => {
  it("answers with the matching record and its reasons, and writes no resident", async () => {
    const existing = await registered({ middleName: "Santos" });

    const { status, body } = await registerBody(
      // The same person, keyed with the month and the day's leading digits
      // transposed: `19900115` typed as `19901015`.
      residentInput({ middleName: "Santos", dateOfBirth: "1990-10-15" }),
    );

    expect(status).toBe(200);
    expect(body.data?.outcome).toBe("DUPLICATES_FOUND");

    const [candidate, ...rest] = candidatesOf(body);

    expect(rest).toEqual([]);
    // §43's fields: the name, the date of birth, the barangay and the code a
    // person reads the existing record back by.
    expect(candidate).toMatchObject({
      resident: {
        id: existing,
        residentCode: "RES-000001",
        firstName: "Juan",
        lastName: "Dela Cruz",
        dateOfBirth: "1990-01-15",
        barangayId: barangayOne,
        barangayName: "Barangay 1",
      },
      threshold: DEFAULT_DUPLICATE_THRESHOLD,
      // §43's dialog offers "View existing record" for this one and promises
      // the pair is settled by proceeding, because both records are this
      // clerk's own barangay's (#93).
      readable: true,
      settledByProceeding: true,
    });
    // §42's "explain the reasons for a match": the signals, not a number.
    expect(candidate!.signals.map((match) => match.signal)).toEqual([
      "NAME_EXACT",
      "DATE_OF_BIRTH_TRANSPOSED",
      "BARANGAY",
      "SEX",
      "MIDDLE_NAME",
    ]);
    expect(candidate!.score).toBeGreaterThanOrEqual(DEFAULT_DUPLICATE_THRESHOLD);

    // Nothing was written: not the resident, not a candidate row, and not the
    // code the registration would have spent.
    expect((await rowsOf(sanRoqueId)).map((row) => row.id)).toEqual([existing]);
    expect(await candidateRows()).toEqual([]);
  });

  it("never shows the details the warning does not need (§73)", async () => {
    await registered({ mobileNumber: "0917 123 4567", street: "Rizal Street" });

    const { body } = await registerBody(
      residentInput({ mobileNumber: "0917 123 4567", street: "Rizal Street" }),
    );

    // The address and the number were *scored* — the signals say so — and
    // neither travels: §43 draws four fields, and a clerk judging "is this the
    // same person" answers from those.
    const [candidate] = candidatesOf(body);

    expect(candidate!.signals.map((match) => match.signal)).toEqual(
      expect.arrayContaining(["MOBILE_NUMBER", "ADDRESS"]),
    );
    expect(candidate!.resident).not.toHaveProperty("mobileNumber");
    expect(candidate!.resident).not.toHaveProperty("street");
  });

  it("finds a misspelling the exact match would miss (ADR-0007)", async () => {
    await registered();

    const { body } = await registerBody(residentInput({ firstName: "Jaun" }));

    expect(body.data?.outcome).toBe("DUPLICATES_FOUND");
    expect(candidatesOf(body)[0]!.signals.map((match) => match.signal)).toContain(
      "NAME_SIMILAR",
    );
  });

  it("does not warn about somebody who merely shares a surname", async () => {
    await registered();

    expect(
      (await registerBody(residentInput({ firstName: "Maria", dateOfBirth: "1975-06-02" })))
        .status,
    ).toBe(201);
  });
});

describe("a match in another barangay (§42, §7's story 18)", () => {
  it("is returned with the same details as one in the actor's own", async () => {
    await asPoblacionEmployee();

    const elsewhere = await registered();

    await asBarangayOneEmployee();

    const { body } = await registerBody(residentInput());
    const [candidate] = candidatesOf(body);

    // Detection is bounded to the municipality and not to the barangay: §42
    // makes the barangay a signal, so this record is one the clerk has no
    // `org:resident:read` scope over — and it is shown in full, because a
    // redacted warning is one nobody can act on.
    expect(candidate!.resident).toMatchObject({
      id: elsewhere,
      residentCode: "RES-000001",
      firstName: "Juan",
      lastName: "Dela Cruz",
      dateOfBirth: "1990-01-15",
      barangayId: poblacion,
      barangayName: "Poblacion",
    });
    expect(candidate!.signals.map((match) => match.signal)).not.toContain("BARANGAY");
    // What is withheld is the *link* and the *promise*, not the facts: that
    // page is not this clerk's to read (§21.3, §22.1), and proceeding leaves
    // the pair for §44's review rather than settling it — which is what #93's
    // dialog reads to keep its copy true of what the next test observes.
    expect(candidate).toMatchObject({
      readable: false,
      settledByProceeding: false,
    });
  });

  it("is left PENDING rather than decided, even when the clerk proceeded", async () => {
    await asPoblacionEmployee();

    const elsewhere = await registered();

    await asBarangayOneEmployee();

    const { body } = await registerBody(residentInput());
    const { status, body: saved } = await registerBody(
      residentInput({ acknowledgedDuplicates: [candidatesOf(body)[0]!.resident.id] }),
    );

    expect(status).toBe(201);

    const [row, ...rest] = await candidateRows();

    expect(rest).toEqual([]);
    // Neither barangay solely owns this pair, so the clerk proceeding is not
    // the clerk deciding. It goes to §44's queue with nobody's name on it.
    expect(row).toMatchObject({
      municipalityId: sanRoqueId,
      status: "PENDING",
      decidedBy: null,
      decidedAt: null,
    });
    expect([row!.residentAId, row!.residentBId]).toContain(elsewhere);
    expect([row!.residentAId, row!.residentBId]).toContain(
      (saved.data as { resident: { id: string } }).resident.id,
    );
  });
});

describe("proceeding with a different person (§7's story 4, §44)", () => {
  it("saves the resident and records NOT_DUPLICATE with the actor and the time", async () => {
    const existing = await registered();

    const { body } = await registerBody(residentInput());
    const shown = candidatesOf(body).map((candidate) => candidate.resident.id);

    const { status, body: saved } = await registerBody(
      residentInput({ acknowledgedDuplicates: shown }),
    );

    expect(status).toBe(201);
    expect(saved.data?.outcome).toBe("REGISTERED");

    const created = (saved.data as { resident: { id: string } }).resident.id;
    const [actor] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.clerkUserId, "user_2barangay_one"));

    const [row, ...rest] = await candidateRows();

    expect(rest).toEqual([]);
    expect(row).toMatchObject({
      municipalityId: sanRoqueId,
      status: "NOT_DUPLICATE",
      decidedBy: actor!.id,
      threshold: DEFAULT_DUPLICATE_THRESHOLD,
    });
    expect(row!.decidedAt).toBeInstanceOf(Date);
    // The reasons are stored, not recomputed: the weights are tunable (#98)
    // and a reviewer months later must read why the pair was raised.
    expect(row!.signals).toEqual(
      expect.arrayContaining([{ signal: "NAME_EXACT", contribution: 45 }]),
    );
    // Canonically ordered by the table's own CHECK, whichever way round the
    // two ids were minted.
    expect(row!.residentAId < row!.residentBId).toBe(true);
    expect([row!.residentAId, row!.residentBId].sort()).toEqual([existing, created].sort());
  });

  it("registers two namesakes born on the same day in one barangay (ADR-0006)", async () => {
    await registered();

    const { body } = await registerBody(residentInput());

    const { status } = await registerBody(
      residentInput({
        acknowledgedDuplicates: candidatesOf(body).map((one) => one.resident.id),
      }),
    );

    expect(status).toBe(201);

    const rows = await rowsOf(sanRoqueId);

    // Two rows, two codes, one name and one birth date. The only hard resident
    // uniqueness is `resident_code` per municipality.
    expect(rows.map((row) => row.residentCode)).toEqual(["RES-000001", "RES-000002"]);
    expect(new Set(rows.map((row) => row.normalizedName)).size).toBe(1);
  });

  /**
   * §7's story 10 — "a candidate marked not-a-duplicate stays quiet" — asked of
   * detection directly, because the create path cannot ask it.
   *
   * A registration's subject is a resident that did not exist a moment ago, so
   * every pair it forms is new and none of them can have been decided. The
   * exclusion therefore has to be exercised where it is reachable: with a
   * subject that *is* a resident, which is what #94's edit and every later
   * re-detection hand it — and what the create path's own
   * `recordDuplicateDecisions` writes the decided row for.
   */
  it("goes quiet about a pair already decided NOT_DUPLICATE (§7's story 10)", async () => {
    const first = await registered();
    const second = await registeredPastWarnings();

    const context = {
      municipalityId: sanRoqueId,
    } as Parameters<typeof detectDuplicates>[0];

    const subject = {
      firstName: "Juan",
      lastName: "Dela Cruz",
      dateOfBirth: "1990-01-15",
      sex: "MALE" as const,
      barangayId: barangayOne,
      residentId: second,
    };

    // The pair the second registration settled. Asked again from the second
    // record's side it is not raised, and the second record is not a duplicate
    // of itself either.
    expect(
      await detectDuplicates(context, db, subject, DEFAULT_DUPLICATE_SCORING),
    ).toEqual([]);

    // A third namesake, one barangay over. The clerk there proceeded past the
    // same warnings, but neither barangay owns that pair alone — so it was
    // left `PENDING` rather than decided, and a pending pair is still raised.
    // Only a decision silences one, and it silences exactly the pair it was
    // taken about.
    await asPoblacionEmployee();

    const third = await registeredPastWarnings();

    await asBarangayOneEmployee();

    expect(
      (await detectDuplicates(context, db, subject, DEFAULT_DUPLICATE_SCORING)).map(
        (candidate) => candidate.resident.id,
      ),
    ).toEqual([third]);
    expect(first).not.toBe(third);
  });

  it("still warns a fresh registration about both namesakes (ADR-0006)", async () => {
    await registered();

    const { body } = await registerBody(residentInput());
    const shown = candidatesOf(body).map((candidate) => candidate.resident.id);

    await registerBody(residentInput({ acknowledgedDuplicates: shown }));

    // The decided pair was between the first two records. A *third*
    // registration is a new person as far as the registry knows, so both of
    // them are raised against it — which is ADR-0006 working rather than the
    // decision being ignored: a judgement about two records says nothing about
    // a third.
    const { body: again } = await registerBody(residentInput());

    expect(again.data?.outcome).toBe("DUPLICATES_FOUND");
    expect(candidatesOf(again)).toHaveLength(2);
    // And the pair that was settled is still the only row: nothing re-raised
    // it, and nothing wrote it twice.
    expect(await candidateRows()).toHaveLength(1);
  });

  it("re-raises the dialog for a candidate that appeared after it was drawn", async () => {
    await registered();

    const { body } = await registerBody(residentInput());
    const shown = candidatesOf(body).map((candidate) => candidate.resident.id);

    // A colleague files a matching record while the dialog is open.
    await asPoblacionEmployee();
    await registeredPastWarnings();
    await asBarangayOneEmployee();

    const { status, body: resubmitted } = await registerBody(
      residentInput({ acknowledgedDuplicates: shown }),
    );

    // A blanket confirmation would have saved past a warning nobody was ever
    // shown. The clerk is shown it instead.
    expect(status).toBe(200);
    expect(resubmitted.data?.outcome).toBe("DUPLICATES_FOUND");
    expect(candidatesOf(resubmitted)).toHaveLength(2);
    expect(await rowsOf(sanRoqueId)).toHaveLength(2);
  });

  it("ignores an acknowledged id that names nothing detection found", async () => {
    await registered();

    const { status, body } = await registerBody(
      residentInput({
        // Untrusted input: ids can dismiss a warning the clerk saw and can
        // never create one, widen a row set or reach another tenant
        // (CODING_STANDARDS 1.1, 2.1).
        acknowledgedDuplicates: ["0192f0e1-4c2a-7f3b-8a11-0000000000ff"],
      }),
    );

    expect(status).toBe(200);
    expect(body.data?.outcome).toBe("DUPLICATES_FOUND");
  });
});

describe("the capability §42's matching is gated on (§33, §36, ADR-0013)", () => {
  it("saves a near-duplicate with no matching at all when the flag is off", async () => {
    await registered();
    await capability(sanRoqueId, DUPLICATE_DETECTION_FLAG, false);

    const { status, body } = await registerBody(residentInput());

    expect(status).toBe(201);
    expect(body.data?.outcome).toBe("REGISTERED");
    // Absent rather than disabled: no matching ran, so no pair was raised.
    expect(await candidateRows()).toEqual([]);
    expect(await rowsOf(sanRoqueId)).toHaveLength(2);
  });

  it("refuses an actor without the permission identically with it off (1.5)", async () => {
    // The same actor, the same request, the flag the only difference. §33's
    // order is what makes both refusals the permission's: turning the
    // capability on grants nobody anything.
    for (const enabled of [true, false]) {
      await capability(sanRoqueId, DUPLICATE_DETECTION_FLAG, enabled);
      await asBarangayOneEmployee();
      clerk.session.orgPermissions = ["org:resident:read"];

      const response = await register(residentInput());

      expect(response.status, `flag ${enabled}`).toBe(403);
    }

    expect(await rowsOf(sanRoqueId)).toEqual([]);
  });
});

describe("detection never reaches outside the resolved tenant (§15, §61)", () => {
  it("does not match another municipality's resident, however alike", async () => {
    await capability(exampleCityId, RESIDENT_REGISTRY_FLAG, true);
    await capability(exampleCityId, DUPLICATE_DETECTION_FLAG, true);

    await asExampleCityEmployee();

    const { status } = await registerBody(residentInput(), EXAMPLE_CITY_HOST);

    expect(status).toBe(201);

    await asBarangayOneEmployee();

    // The identical person, in the other tenant. The predicate came first, so
    // there is nothing to warn about.
    expect((await registerBody(residentInput())).status).toBe(201);
    expect(await candidateRows()).toEqual([]);
  });

  it("refuses a candidate row naming another municipality's resident", async () => {
    await capability(exampleCityId, RESIDENT_REGISTRY_FLAG, true);
    await asExampleCityEmployee();

    const foreign = await registered({}, EXAMPLE_CITY_HOST);

    await asBarangayOneEmployee();

    const mine = await registered({ firstName: "Maria", dateOfBirth: "1975-06-02" });
    const [one, other] = [foreign, mine].sort();

    // The table's composite foreign keys make the row unsatisfiable rather
    // than merely unwritten: the pair's municipality has to be the
    // municipality of both residents it names.
    await expect(
      db.insert(duplicateCandidates).values({
        municipalityId: sanRoqueId,
        residentAId: one!,
        residentBId: other!,
        score: 100,
        threshold: DEFAULT_DUPLICATE_THRESHOLD,
        signals: [],
      }),
    ).rejects.toThrow();
  });

  it("answers another municipality's pair exactly as a pair that names nobody", async () => {
    const first = await registered();
    const second = await registeredPastWarnings();

    await capability(exampleCityId, RESIDENT_REGISTRY_FLAG, true);
    await asExampleCityEmployee();

    const context = {
      municipalityId: exampleCityId,
    } as Parameters<typeof findDuplicateCandidate>[0];

    // The row exists, and it belongs to San Roque. Read under the other
    // tenant's predicate it is not "hidden" — it is not there, which is the
    // same answer a pair naming nobody gets (§15, CODING_STANDARDS 7.2).
    expect(await findDuplicateCandidate(context, db, first, second)).toBeNull();

    const mine = { municipalityId: sanRoqueId } as typeof context;

    expect(await findDuplicateCandidate(mine, db, first, second)).toMatchObject({
      municipalityId: sanRoqueId,
      status: "NOT_DUPLICATE",
    });
    // Either way round, because the pair is canonicalised before it is looked
    // for: a caller cannot miss a row by asking from the wrong end.
    expect(await findDuplicateCandidate(mine, db, second, first)).toMatchObject({
      status: "NOT_DUPLICATE",
    });
  });

  it("refuses a pair stored in the wrong order, or against itself", async () => {
    const first = await registered();
    const second = await registered({
      acknowledgedDuplicates: [first],
    });
    const [one, other] = [first, second].sort();

    const row = {
      municipalityId: sanRoqueId,
      score: 100,
      threshold: DEFAULT_DUPLICATE_THRESHOLD,
      signals: [],
    };

    // The ordering is the table's, not a repository's convention: without it
    // the same two people could be stored twice and hold two contradictory
    // decisions.
    await expect(
      db
        .insert(duplicateCandidates)
        .values({ ...row, residentAId: other!, residentBId: one! }),
    ).rejects.toThrow();

    await expect(
      db
        .insert(duplicateCandidates)
        .values({ ...row, residentAId: first, residentBId: first }),
    ).rejects.toThrow();
  });
});

describe("everything the registration writes commits or rolls back as one (§84)", () => {
  it("leaves no resident, no code and no candidate when the audit row fails", async () => {
    const existing = await registered();

    vi.resetModules();

    // The audit write is the one thing that can fail on a healthy database
    // without an input to make it: replacing it is how §84's rollback becomes
    // observable at all.
    vi.doMock("@/modules/audit", async (importOriginal) => {
      const actual = await importOriginal<typeof import("@/modules/audit")>();

      return { ...actual, writeAuditLog: async () => { throw new Error("audit unavailable"); } };
    });

    const { POST } = await import("@/app/api/residents/route");

    await asBarangayOneEmployee();

    const response = await POST(
      new Request(`http://${SAN_ROQUE_HOST}/api/residents`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(residentInput({ acknowledgedDuplicates: [existing] })),
      }),
    );

    expect(response.status).toBe(500);
    expect((await rowsOf(sanRoqueId)).map((row) => row.id)).toEqual([existing]);
    expect(await candidateRows()).toEqual([]);

    vi.doUnmock("@/modules/audit");
    vi.resetModules();
  });
});

describe("a detection failure (§84, §86, §7's story 21)", () => {
  /** The logged lines, one JSON record per line to `console.log` (§86). */
  function captureLog(): string[] {
    const lines: string[] = [];

    // The suite otherwise silences it.
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });

    return lines;
  }

  const detectionFailures = (lines: string[]) =>
    lines.filter((line) => line.includes("Duplicate detection failed"));

  it("takes the registration down with it, writing nothing (#92b)", async () => {
    const existing = await registered();

    detection.failWith = new Error("similarity unavailable");

    const { status, body } = await registerBody(residentInput());

    // The matching is part of what commits (§84). A record written past a
    // detection that never ran is a duplicate entering the registry unflagged,
    // so the clerk is told instead — §85's generic failure, which discloses
    // nothing about the fault (CODING_STANDARDS 7.1).
    expect(status).toBe(500);
    expect(body.error?.code).toBe("INTERNAL_ERROR");
    expect(body.error?.correlationId).toBe(CORRELATION_ID);
    expect(body.data).toBeUndefined();

    // Nothing at all: not the resident, not its audit row, not a candidate —
    // and not a resident code, which is the counter the next registration
    // would find advanced past a number nobody holds.
    expect((await rowsOf(sanRoqueId)).map((row) => row.id)).toEqual([existing]);
    expect(await candidateRows()).toEqual([]);
    expect(await registrationAudits()).toHaveLength(1);
    expect(await allocatedCodes(sanRoqueId)).toBe(1);
  });

  it("is still logged at error, naming the capability and the request (§86)", async () => {
    const lines = captureLog();

    detection.failWith = new Error("similarity unavailable");

    const { status } = await registerBody(residentInput());

    expect(status).toBe(500);

    // A companion to the failed request rather than the only trace of it: the
    // operator has to be able to tell *this* subsystem failed, not only that
    // the registration did (§7's story 21).
    const logged = detectionFailures(lines);

    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('"level":"error"');
    expect(logged[0]).toContain(DUPLICATE_DETECTION_FLAG);
    expect(logged[0]).toContain(CORRELATION_ID);
    expect(logged[0]).toContain("similarity unavailable");

    // §73: the line names the fault, never the resident it was matching.
    expect(logged[0]).not.toContain("Juan");
    expect(logged[0]).not.toContain("Dela Cruz");
    expect(logged[0]).not.toContain("1990-01-15");
  });

  it("cannot happen for a municipality without the capability (§33)", async () => {
    const lines = captureLog();

    await capability(sanRoqueId, DUPLICATE_DETECTION_FLAG, false);

    // The retrieval query would throw if anything called it. Nothing does: a
    // tenant without `duplicate_detection` runs no matching at all, which is
    // the case #92b deliberately does not touch.
    detection.failWith = new Error("similarity unavailable");

    const { status, body } = await registerBody(residentInput());

    expect(status).toBe(201);
    expect(body.data?.outcome).toBe("REGISTERED");
    expect(await rowsOf(sanRoqueId)).toHaveLength(1);
    expect(await candidateRows()).toEqual([]);
    expect(detectionFailures(lines)).toEqual([]);
  });
});

describe("the trigram similarity the scorer grades a name on", () => {
  /**
   * The retrieval query narrows with PostgreSQL's `%` and the scorer grades
   * with this repository's own implementation. They are two steps rather than
   * a duplicated rule, but they have to agree about what "close" means — a
   * scorer that measured differently would either reject rows the query was
   * right to fetch or accept ones it never would.
   */
  it("agrees with PostgreSQL's own similarity()", async () => {
    const pairs = [
      ["cruz dela juan", "cruz dela jaun"],
      ["cruz dela juan", "cruzat dela juana"],
      ["cruz dela juan santos", "cruz dela juan"],
      ["bautista maria", "cruz dela juan"],
      ["jr cruz dela juan", "cruz dela juan"],
    ];

    for (const [one, other] of pairs) {
      const { rows } = await db.execute<{ similarity: number }>(
        sql`select similarity(${one}, ${other}) as similarity`,
      );

      expect(Number(rows[0]!.similarity), `${one} / ${other}`).toBeCloseTo(
        nameSimilarity(one!, other!),
        5,
      );
    }
  });
});
