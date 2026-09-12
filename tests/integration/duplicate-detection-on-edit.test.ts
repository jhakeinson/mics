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
 * Ticket #94 end to end (PRD §41, §42, §43, §44, §45, §46, §61, §84): a clerk
 * corrects a record into somebody the registry already holds, is told what it
 * found and why, and nothing is written until they say what to do about it.
 *
 * It runs against the local Postgres through the real route handler, so §62's
 * pipeline, the permission and scope pairing (CODING_STANDARDS 1.3), §33's
 * gate, the `pg_trgm` retrieval, the transaction the update shares with its
 * audit row and its candidates (§84), and the constraints on
 * `duplicate_candidates` are the production ones. Clerk is the one thing faked,
 * at the SDK boundary (§16.1), in the shape
 * `tests/integration/duplicate-detection.test.ts` uses.
 *
 * **What is deliberately not re-asserted here** is everything #92 already
 * pins: the scoring, the tenancy of the retrieval, the failure semantics and
 * the trigram agreement are the create path's tests and this path reaches the
 * same functions. What is asserted is only what the *correction* adds — the
 * subject being the patched record, the two self-exclusions, the trigger, the
 * municipality-wide editor, and the atomicity of an update that now has
 * candidate rows in it.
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

/** Set for §84: the audit row failing, with candidates already scored. */
const audit = vi.hoisted(() => ({ failWith: null as Error | null }));

/** Counted so "runs no matching" can be asserted as *no query*, not as no
 * candidates. */
const retrieval = vi.hoisted(() => ({ calls: 0 }));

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

vi.mock("@/modules/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/audit")>();

  return {
    ...actual,
    writeAuditLog: async (
      ...args: Parameters<typeof actual.writeAuditLog>
    ): ReturnType<typeof actual.writeAuditLog> => {
      if (audit.failWith !== null) {
        throw audit.failWith;
      }

      return actual.writeAuditLog(...args);
    },
  };
});

/**
 * The retrieval query, counted rather than replaced.
 *
 * "An edit that changes nothing detection reads raises nothing" and "with the
 * flag off an edit runs no matching" are both statements about a query that
 * does not happen, and an empty candidate list is consistent with a query that
 * ran and matched nobody. Counting is the only way to tell the two apart.
 */
vi.mock("@/modules/duplicates/repository", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/duplicates/repository")>();

  return {
    ...actual,
    findSimilarResidents: async (
      ...args: Parameters<typeof actual.findSimilarResidents>
    ): ReturnType<typeof actual.findSimilarResidents> => {
      retrieval.calls += 1;

      return actual.findSimilarResidents(...args);
    },
  };
});

const { db, closeClient, transactionalDb } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { trustedRequestHeaders } = await import("@/proxy");
const { featureFlagRowCache } = await import("@/modules/feature-flags/source");
const { RESIDENT_REGISTRY_FLAG, RESIDENT_ENTITY_TYPE, RESIDENT_UPDATED } = await import(
  "@/modules/residents"
);
const { DUPLICATE_DETECTION_FLAG } = await import("@/modules/duplicates");
const { normalizeResidentName } = await import("@/modules/residents/normalization");
const { POST: REGISTER } = await import("@/app/api/residents/route");
const { PATCH: EDIT } = await import("@/app/api/residents/[id]/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "6d1f0f3c-2a44-4a6e-9b2f-7c8d1e4a5b62";

const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const SAN_ROQUE_ORG = "org_2sanroque";

const BARANGAY_EMPLOYEE = "org:barangay_employee";
const MUNICIPAL_ADMIN = "org:municipal_admin";

const GRANTS = [
  "org:resident:read",
  "org:resident:create",
  "org:resident:update",
  "org:duplicate:read",
  "org:duplicate:review",
];

/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT = "test";

let sanRoqueId = "";
let barangayOne = "";
let poblacion = "";

type Candidate = {
  resident: {
    id: string;
    residentCode: string;
    firstName: string;
    lastName: string;
    dateOfBirth: string;
    barangayId: string;
    barangayName: string;
  };
  score: number;
  threshold: number;
  signals: { signal: string; contribution: number }[];
  readable: boolean;
  settledByProceeding: boolean;
};

type EditBody = {
  error?: { code: string; message: string; correlationId: string };
  data?:
    | { outcome: "UPDATED"; resident: { id: string; lastName: string } }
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
  clerkUserId: string;
  role?: string;
  barangayId?: string | null;
}): Promise<void> {
  beginRequest(SAN_ROQUE_HOST, "/api/residents");
  clerk.session = {
    userId: options.clerkUserId,
    orgId: SAN_ROQUE_ORG,
    orgRole: options.role ?? BARANGAY_EMPLOYEE,
    orgPermissions: GRANTS,
  };
  clerk.publicMetadata = {};

  await mirrorMembership(db, {
    clerkOrgId: SAN_ROQUE_ORG,
    clerkUserId: options.clerkUserId,
    role: options.role ?? BARANGAY_EMPLOYEE,
    barangayId: options.barangayId ?? null,
  });
}

const BARANGAY_ONE_ACTOR = "user_2barangay_one";
const POBLACION_ACTOR = "user_2poblacion";
const MUNICIPAL_ACTOR = "user_2admin";

const asBarangayOneEmployee = () =>
  signIn({ clerkUserId: BARANGAY_ONE_ACTOR, barangayId: barangayOne });

/** A colleague one barangay over, in the same municipality (§7's story 18). */
const asPoblacionEmployee = () =>
  signIn({ clerkUserId: POBLACION_ACTOR, barangayId: poblacion });

/** §78's municipality-wide actor, holding §21.3's resident writes. */
const asMunicipalAdmin = () =>
  signIn({ clerkUserId: MUNICIPAL_ACTOR, role: MUNICIPAL_ADMIN });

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

const residentInput = (overrides: Record<string, unknown> = {}) => ({
  firstName: "Juan",
  lastName: "Dela Cruz",
  dateOfBirth: "1990-01-15",
  sex: "MALE",
  civilStatus: "SINGLE",
  ...overrides,
});

const register = (body: unknown) => {
  beginRequest(SAN_ROQUE_HOST, "/api/residents");

  return REGISTER(
    new Request(`http://${SAN_ROQUE_HOST}/api/residents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
};

/**
 * A registration that goes through whatever detection has to say: submit,
 * acknowledge whatever came back, submit again.
 *
 * The fixture every case here is built from — the subject of these tests is an
 * *edit*, so the registrations that set it up must not themselves be the thing
 * under test.
 */
async function registeredPastWarnings(
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const first = await (await register(residentInput(overrides))).json();
  const body = first as { data?: { outcome: string; resident?: { id: string }; candidates?: Candidate[] } };

  if (body.data?.outcome === "REGISTERED") {
    return body.data.resident!.id;
  }

  const second = (await (
    await register(
      residentInput({
        ...overrides,
        acknowledgedDuplicates: body.data!.candidates!.map((one) => one.resident.id),
      }),
    )
  ).json()) as { data?: { outcome: string; resident?: { id: string } } };

  expect(second.data?.outcome).toBe("REGISTERED");

  return second.data!.resident!.id;
}

/** One correction, as one request: a `PATCH`, and the per-request scope reset. */
async function edit(
  id: string,
  body: unknown,
): Promise<{ status: number; body: EditBody }> {
  beginRequest(SAN_ROQUE_HOST, `/api/residents/${id}`);

  const response = await EDIT(
    new Request(`http://${SAN_ROQUE_HOST}/api/residents/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) } as RouteContext<"/api/residents/[id]">,
  );

  return { status: response.status, body: (await response.json()) as EditBody };
}

const candidatesOf = (body: EditBody): Candidate[] =>
  (body.data as { candidates: Candidate[] }).candidates;

const rowById = async (id: string) => {
  const [row] = await db.select().from(residents).where(eq(residents.id, id));

  return row!;
};

const candidateRows = () =>
  db.select().from(duplicateCandidates).orderBy(asc(duplicateCandidates.createdAt));

/** §46's rows for the corrections themselves, ignoring the registrations. */
const editAudits = () =>
  db
    .select()
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.entityType, RESIDENT_ENTITY_TYPE),
        eq(auditLogs.action, RESIDENT_UPDATED),
      ),
    );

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

  audit.failWith = null;
  retrieval.calls = 0;
  clerk.session = {
    userId: null,
    orgId: undefined,
    orgRole: undefined,
    orgPermissions: undefined,
  };
  clerk.publicMetadata = {};
  clerk.memberships = [];

  const [sanRoque] = await Promise.all(
    DEMO_MUNICIPALITIES.map(async (demo) => {
      const [row] = await db
        .select({ id: municipalities.id })
        .from(municipalities)
        .where(eq(municipalities.psgcCode, demo.municipality.psgcCode));

      return row!.id;
    }),
  );

  sanRoqueId = sanRoque!;

  await db
    .update(municipalities)
    .set({ clerkOrgId: SAN_ROQUE_ORG })
    .where(eq(municipalities.id, sanRoqueId));

  await db.delete(users);

  [barangayOne, poblacion] = await Promise.all([
    barangayIdNamed(sanRoqueId, "Barangay 1"),
    barangayIdNamed(sanRoqueId, "Poblacion"),
  ]);

  await capability(sanRoqueId, RESIDENT_REGISTRY_FLAG, true);
  await capability(sanRoqueId, DUPLICATE_DETECTION_FLAG, true);

  await asBarangayOneEmployee();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

describe("correcting a record into somebody the registry already holds (§42, §43)", () => {
  it("answers with the matching record and its reasons, and writes no change", async () => {
    const existing = await registeredPastWarnings();
    const mistyped = await registeredPastWarnings({
      firstName: "Pedro",
      lastName: "Reyes",
    });

    const { status, body } = await edit(mistyped, {
      firstName: "Juan",
      lastName: "Dela Cruz",
    });

    expect(status).toBe(200);
    expect(body.data?.outcome).toBe("DUPLICATES_FOUND");

    const [candidate] = candidatesOf(body);

    expect(candidate!.resident.id).toBe(existing);
    // §42's "explain the reasons for a match", stored against the pair and
    // shown to the clerk — the corrected name is what produced the strongest
    // one.
    expect(candidate!.signals.map((one) => one.signal)).toContain("NAME_EXACT");
    expect(candidate!.score).toBeGreaterThanOrEqual(candidate!.threshold);

    // Nothing was written: not the row, not §46's entry, not §44's pair.
    expect(await rowById(mistyped)).toMatchObject({
      firstName: "Pedro",
      lastName: "Reyes",
    });
    expect(await editAudits()).toHaveLength(0);
    expect(await candidateRows()).toHaveLength(0);
  });

  /**
   * #94's subtlest criterion. The stored surname matches nobody; the corrected
   * one matches exactly. A detection scoring the row still in the column would
   * find nothing at all.
   */
  it("scores the patched record and not the stored one", async () => {
    await registeredPastWarnings();
    const mistyped = await registeredPastWarnings({ lastName: "Villanueva" });

    // The same record, corrected to nothing in particular: the stored name is
    // still what nobody else has.
    const untouched = await edit(mistyped, { street: "Rizal Street" });

    expect(untouched.body.data?.outcome).toBe("UPDATED");

    // And now the correction that makes it somebody else.
    const { body } = await edit(mistyped, { lastName: "Dela Cruz" });

    expect(body.data?.outcome).toBe("DUPLICATES_FOUND");
    expect(candidatesOf(body)[0]!.signals.map((one) => one.signal)).toContain(
      "NAME_EXACT",
    );
  });

  it("never raises the record being corrected against itself", async () => {
    const only = await registeredPastWarnings();

    // A patch that moves §42's strongest signal, in a registry holding this
    // record and nothing like it. A subject that could match itself would score
    // a perfect name against a perfect birth date.
    const { status, body } = await edit(only, { street: "Rizal Street" });

    expect(status).toBe(200);
    expect(body.data?.outcome).toBe("UPDATED");
    expect(await candidateRows()).toHaveLength(0);
  });

  it("raises the other record and only the other, when two look alike", async () => {
    const existing = await registeredPastWarnings();
    const other = await registeredPastWarnings({ lastName: "Villanueva" });

    const { body } = await edit(other, { lastName: "Dela Cruz" });
    const candidates = candidatesOf(body);

    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.resident.id).toBe(existing);
    expect(candidates.map((one) => one.resident.id)).not.toContain(other);
  });

  /**
   * §7's story 10, reached from the edit path: a pair somebody has settled is
   * not put back in front of the next clerk who touches either record.
   */
  it("goes quiet about a pair already decided NOT_DUPLICATE", async () => {
    const existing = await registeredPastWarnings();
    // The same person keyed with the month and the day's leading digits
    // transposed — `19900115` typed as `19901015` — so the registration raises
    // the pair and the clerk settles it on the way in.
    const settled = await registeredPastWarnings({ dateOfBirth: "1990-10-15" });

    const [pair] = await candidateRows();

    expect(pair!.status).toBe("NOT_DUPLICATE");
    expect([pair!.residentAId, pair!.residentBId].sort()).toEqual(
      [existing, settled].sort(),
    );

    // The correction makes the two an exact name *and* an exact birth date —
    // the highest-scoring pair there is — and it is still not raised.
    const { status, body } = await edit(settled, { dateOfBirth: "1990-01-15" });

    expect(status).toBe(200);
    expect(body.data?.outcome).toBe("UPDATED");
    expect(await rowById(settled)).toMatchObject({ dateOfBirth: "1990-01-15" });
    expect((await candidateRows()).map((row) => row.id)).toEqual([pair!.id]);
  });
});

describe("proceeding with a different person (§7's story 4, §44)", () => {
  it("applies the correction and records NOT_DUPLICATE with the actor and the time", async () => {
    const existing = await registeredPastWarnings();
    const other = await registeredPastWarnings({ lastName: "Villanueva" });

    const warned = await edit(other, { lastName: "Dela Cruz" });
    const { status, body } = await edit(other, {
      lastName: "Dela Cruz",
      acknowledgedDuplicates: candidatesOf(warned.body).map((one) => one.resident.id),
    });

    expect(status).toBe(200);
    expect(body.data?.outcome).toBe("UPDATED");
    expect(await rowById(other)).toMatchObject({ lastName: "Dela Cruz" });

    // §46's entry for the correction, and §44's row for the pair, from the one
    // transaction.
    expect(await editAudits()).toHaveLength(1);

    const [pair] = await candidateRows();

    expect(pair).toMatchObject({
      status: "NOT_DUPLICATE",
      municipalityId: sanRoqueId,
    });
    expect(pair!.decidedAt).not.toBeNull();
    expect([pair!.residentAId, pair!.residentBId].sort()).toEqual(
      [existing, other].sort(),
    );
  });

  /**
   * The window between the two submissions, on the edit path: a candidate the
   * clerk was never shown re-raises the dialog rather than being saved past.
   */
  it("re-raises the dialog for a candidate that appeared after it was drawn", async () => {
    await registeredPastWarnings();
    const other = await registeredPastWarnings({ lastName: "Villanueva" });

    const warned = await edit(other, { lastName: "Dela Cruz" });
    const seen = candidatesOf(warned.body).map((one) => one.resident.id);

    // A colleague files a third matching record while the dialog is open — the
    // same name, with the birth date's month and day transposed.
    await asBarangayOneEmployee();
    await registeredPastWarnings({ dateOfBirth: "1990-10-15" });

    const { body } = await edit(other, {
      lastName: "Dela Cruz",
      acknowledgedDuplicates: seen,
    });

    expect(body.data?.outcome).toBe("DUPLICATES_FOUND");
    expect(candidatesOf(body).length).toBeGreaterThan(seen.length);
    expect(await rowById(other)).toMatchObject({ lastName: "Villanueva" });
  });
});

describe("a confirmation is honoured whatever the patch still moves (§44)", () => {
  /**
   * The race the second arm of the trigger exists for. The dialog's *proceed*
   * resends the same patch, so a colleague writing the corrected value onto the
   * record while the dialog is open leaves the confirmation arriving against a
   * patch that now moves nothing §42 reads. Gating the matching on the patch
   * alone would apply the correction and silently drop the `NOT_DUPLICATE` the
   * clerk had just recorded — and the pair would be raised again by the next
   * edit, having already been answered.
   */
  it("records the decision even when a colleague applied the same value first", async () => {
    const existing = await registeredPastWarnings();
    const other = await registeredPastWarnings({ lastName: "Villanueva" });

    const warned = await edit(other, { lastName: "Dela Cruz" });

    expect(warned.body.data?.outcome).toBe("DUPLICATES_FOUND");

    // A colleague writes the very correction the dialog is open about,
    // normalized column and all, so the patch below now moves nothing.
    await db
      .update(residents)
      .set({
        lastName: "Dela Cruz",
        normalizedName: normalizeResidentName({
          firstName: "Juan",
          middleName: null,
          lastName: "Dela Cruz",
          suffix: null,
        }),
      })
      .where(eq(residents.id, other));

    const { status, body } = await edit(other, {
      lastName: "Dela Cruz",
      acknowledgedDuplicates: [existing],
    });

    expect(status).toBe(200);
    expect(body.data?.outcome).toBe("UPDATED");

    const [pair] = await candidateRows();

    expect(pair).toBeDefined();
    expect(pair!.status).toBe("NOT_DUPLICATE");
    expect([pair!.residentAId, pair!.residentBId].sort()).toEqual(
      [existing, other].sort(),
    );
  });

  /**
   * The arm firing is not the arm waving everything through: a candidate the
   * acknowledgement does not name is still a warning, in the race as out of it.
   */
  it("still re-raises a candidate the acknowledgement does not name", async () => {
    const existing = await registeredPastWarnings();
    // A second namesake, with the birth date's month and day transposed.
    await registeredPastWarnings({ dateOfBirth: "1990-10-15" });
    const other = await registeredPastWarnings({ lastName: "Villanueva" });

    const warned = await edit(other, { lastName: "Dela Cruz" });

    expect(candidatesOf(warned.body)).toHaveLength(2);

    await db
      .update(residents)
      .set({
        lastName: "Dela Cruz",
        normalizedName: normalizeResidentName({
          firstName: "Juan",
          middleName: null,
          lastName: "Dela Cruz",
          suffix: null,
        }),
      })
      .where(eq(residents.id, other));

    const { body } = await edit(other, {
      lastName: "Dela Cruz",
      acknowledgedDuplicates: [existing],
    });

    expect(body.data?.outcome).toBe("DUPLICATES_FOUND");
    expect(await rowById(other)).toMatchObject({ lastName: "Dela Cruz" });
  });
});

describe("a match in another barangay (§42, §7's story 18)", () => {
  it("is shown to a barangay clerk but left PENDING with nobody's name on it", async () => {
    await asPoblacionEmployee();
    const theirs = await registeredPastWarnings();

    await asBarangayOneEmployee();
    const ours = await registeredPastWarnings({ lastName: "Villanueva" });

    const warned = await edit(ours, { lastName: "Dela Cruz" });
    const [candidate] = candidatesOf(warned.body);

    expect(candidate!.resident.id).toBe(theirs);
    expect(candidate!.resident.barangayId).toBe(poblacion);
    // §43's two answers: the details are shown, the link is not, and the copy
    // under the button must not claim the pair was dismissed (#93).
    expect(candidate!.readable).toBe(false);
    expect(candidate!.settledByProceeding).toBe(false);

    const { body } = await edit(ours, {
      lastName: "Dela Cruz",
      acknowledgedDuplicates: [theirs],
    });

    expect(body.data?.outcome).toBe("UPDATED");

    const [pair] = await candidateRows();

    expect(pair).toMatchObject({ status: "PENDING", decidedBy: null });
    expect(pair!.decidedAt).toBeNull();
  });

  /**
   * #94's authorization case. The same pair, the same rule, a wider scope:
   * §78's municipality-wide actor holds both records, so their decision is not
   * constrained by a barangay and nothing special is written for them.
   */
  it("is settled by a municipality-wide editor, whose scope holds both records", async () => {
    await asPoblacionEmployee();
    const theirs = await registeredPastWarnings();

    await asBarangayOneEmployee();
    const ours = await registeredPastWarnings({ lastName: "Villanueva" });

    await asMunicipalAdmin();

    const warned = await edit(ours, { lastName: "Dela Cruz" });
    const [candidate] = candidatesOf(warned.body);

    expect(candidate!.resident.id).toBe(theirs);
    // Readable and settleable, where the barangay clerk above was offered
    // neither — one scope, two questions, both answered from it.
    expect(candidate!.readable).toBe(true);
    expect(candidate!.settledByProceeding).toBe(true);

    const { body } = await edit(ours, {
      lastName: "Dela Cruz",
      acknowledgedDuplicates: [theirs],
    });

    expect(body.data?.outcome).toBe("UPDATED");

    const [pair] = await candidateRows();

    expect(pair!.status).toBe("NOT_DUPLICATE");
    expect(pair!.decidedBy).not.toBeNull();
    expect(pair!.decidedAt).not.toBeNull();
  });
});

describe("a pair the queue is already holding (§44; #94, #95)", () => {
  /**
   * The case #94's authorization rule exists for, and the one the dialog would
   * otherwise lie about. A barangay clerk can only refer a cross-barangay pair,
   * so it sits `PENDING`; a correction by somebody whose scope holds both
   * records meets it again, and "you will not be warned about this pair again"
   * has to be true of what the write did (`proceedingNotice`).
   */
  it("is settled by a municipality-wide editor rather than left PENDING", async () => {
    await asPoblacionEmployee();
    const theirs = await registeredPastWarnings();

    await asBarangayOneEmployee();
    const ours = await registeredPastWarnings();

    const [referred] = await candidateRows();

    expect(referred).toMatchObject({ status: "PENDING", decidedBy: null });

    await asMunicipalAdmin();

    // A correction that moves a supporting signal, so the pair is scored again.
    const warned = await edit(ours, { street: "Mabini Street" });
    const [candidate] = candidatesOf(warned.body);

    expect(candidate!.resident.id).toBe(theirs);
    expect(candidate!.settledByProceeding).toBe(true);

    const { body } = await edit(ours, {
      street: "Mabini Street",
      acknowledgedDuplicates: [theirs],
    });

    expect(body.data?.outcome).toBe("UPDATED");

    const [pair] = await candidateRows();

    // The same row, decided — not a second row, which the pair's unique triple
    // could not hold anyway.
    expect(pair!.id).toBe(referred!.id);
    expect(pair!.status).toBe("NOT_DUPLICATE");
    expect(pair!.decidedBy).not.toBeNull();
    expect(pair!.decidedAt).not.toBeNull();
    // The explanation belongs to the raise it was measured at: a settlement is
    // not a re-raise.
    expect(pair!.score).toBe(referred!.score);
    expect(pair!.signals).toEqual(referred!.signals);
  });

  /**
   * The other half of the same clause: a clerk who cannot settle the pair
   * leaves it exactly as it was, rather than re-stamping a row #95's queue is
   * ordering by.
   */
  it("is left untouched by a barangay clerk who still cannot settle it", async () => {
    await asPoblacionEmployee();
    const theirs = await registeredPastWarnings();

    await asBarangayOneEmployee();
    const ours = await registeredPastWarnings();

    const [referred] = await candidateRows();

    const { body } = await edit(ours, {
      street: "Mabini Street",
      acknowledgedDuplicates: [theirs],
    });

    expect(body.data?.outcome).toBe("UPDATED");

    const [pair] = await candidateRows();

    expect(pair).toMatchObject({
      id: referred!.id,
      status: "PENDING",
      decidedBy: null,
    });
    expect(pair!.createdAt).toEqual(referred!.createdAt);
  });
});

describe("what a correction does not re-read (§42)", () => {
  /**
   * The rule is "an edit that changes nothing detection reads raises nothing",
   * decided from the patch against the fields §42 scores on rather than from
   * "did anything change". The ticket illustrates it with a civil status *and*
   * an address; only the first is inert, and `patchMovesDetectionSignals` is
   * where that discrepancy is written down.
   */
  it("runs no matching at all for a civil status, a citizenship or an email", async () => {
    await registeredPastWarnings();
    const other = await registeredPastWarnings({ dateOfBirth: "1990-01-16" });

    retrieval.calls = 0;

    for (const patch of [
      { civilStatus: "MARRIED" },
      { citizenship: "American" },
      { email: "juan@example.com" },
    ]) {
      const { status, body } = await edit(other, patch);

      expect(status).toBe(200);
      expect(body.data?.outcome).toBe("UPDATED");
    }

    expect(retrieval.calls).toBe(0);
  });

  it("runs no matching for a field resent with the value it already has", async () => {
    const only = await registeredPastWarnings({ street: "Rizal Street" });

    retrieval.calls = 0;

    const { status, body } = await edit(only, {
      street: "Rizal Street",
      civilStatus: "MARRIED",
    });

    expect(status).toBe(200);
    expect(body.data?.outcome).toBe("UPDATED");
    expect(retrieval.calls).toBe(0);
  });

  it("does run matching for an address, which §42 scores as a supporting signal", async () => {
    const only = await registeredPastWarnings();

    retrieval.calls = 0;

    expect((await edit(only, { street: "Mabini Street" })).status).toBe(200);
    expect(retrieval.calls).toBe(1);
  });
});

describe("the capability §42's matching is gated on (§33, ADR-0013)", () => {
  it("applies a correction into an exact duplicate with no matching when off", async () => {
    const existing = await registeredPastWarnings();

    await capability(sanRoqueId, DUPLICATE_DETECTION_FLAG, false);

    const other = await registeredPastWarnings({ lastName: "Villanueva" });

    retrieval.calls = 0;

    const { status, body } = await edit(other, { lastName: "Dela Cruz" });

    expect(status).toBe(200);
    expect(body.data?.outcome).toBe("UPDATED");
    expect(await rowById(other)).toMatchObject({ lastName: "Dela Cruz" });
    expect(retrieval.calls).toBe(0);
    expect(await candidateRows()).toHaveLength(0);
    expect(existing).not.toBe(other);
  });

  it("refuses an actor without the permission identically with it off (1.5)", async () => {
    const created = await registeredPastWarnings();

    await signIn({ clerkUserId: "user_2reader", barangayId: barangayOne });
    clerk.session.orgPermissions = ["org:resident:read"];

    const withDetection = await edit(created, { street: "Mabini Street" });

    await capability(sanRoqueId, DUPLICATE_DETECTION_FLAG, false);
    clerk.session.orgPermissions = ["org:resident:read"];

    const without = await edit(created, { street: "Mabini Street" });

    expect(withDetection.status).toBe(403);
    expect(without.status).toBe(403);
    expect(withDetection.body.error?.code).toBe(without.body.error?.code);
  });
});

describe("the correction, its audit row and its candidates commit as one (§84)", () => {
  it("leaves the row, the trail and the pair untouched when the audit row fails", async () => {
    const existing = await registeredPastWarnings();
    const other = await registeredPastWarnings({ lastName: "Villanueva" });
    const before = await rowById(other);

    audit.failWith = new Error("audit unavailable");

    const { status } = await edit(other, {
      lastName: "Dela Cruz",
      acknowledgedDuplicates: [existing],
    });

    expect(status).toBe(500);
    expect(await rowById(other)).toMatchObject({
      lastName: before.lastName,
      normalizedName: before.normalizedName,
      updatedAt: before.updatedAt,
    });
    expect(await editAudits()).toHaveLength(0);
    expect(await candidateRows()).toHaveLength(0);
  });
});
