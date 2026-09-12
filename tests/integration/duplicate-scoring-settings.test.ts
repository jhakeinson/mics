import { NextRequest } from "next/server";
import { and, eq, isNull, sql } from "drizzle-orm";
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
 * Ticket #98 end to end (PRD §21.3, §41, §42, §46, §58, §84): a municipality
 * tunes §42's cutoff and weights, and the next registration in *that*
 * municipality is matched by the numbers it chose — with no release, no
 * migration, and no effect on anybody else's detection.
 *
 * It runs against the local Postgres through the real route handlers, so §62's
 * pipeline, the permission and scope pairing (CODING_STANDARDS 1.3), the
 * layering over `system_settings`, the transaction the audit row shares with
 * its rows (§84) and the error contract (§85) are the production ones. Clerk
 * is the one thing faked, at the SDK boundary (§16.1), in the shape
 * `tests/integration/classification-thresholds.test.ts` uses for §40 — this is
 * that surface, one feature over.
 *
 * `@/modules/settings` is wrapped rather than replaced, and only to count: one
 * of #98's criteria is a *cost* — one settings read for a whole detection run
 * rather than one per candidate — and a cost is invisible to every assertion
 * about an answer.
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

/** Every key set `listApplicableSettings` was asked for, in order. */
const settingsReads = vi.hoisted(() => ({ keys: [] as (readonly string[])[] }));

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
        getUser: async (userId: string) => ({ id: userId, publicMetadata: clerk.publicMetadata }),
        getOrganizationMembershipList: async () => ({
          data: clerk.memberships,
          totalCount: clerk.memberships.length,
        }),
      },
    }),
  };
});

vi.mock("@/modules/settings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/settings")>();

  return {
    ...actual,
    listApplicableSettings: async (
      ...args: Parameters<typeof actual.listApplicableSettings>
    ): ReturnType<typeof actual.listApplicableSettings> => {
      settingsReads.keys.push(args[2]);

      return actual.listApplicableSettings(...args);
    },
  };
});

const { db, closeClient, transactionalDb } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { trustedRequestHeaders } = await import("@/proxy");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { featureFlagRowCache } = await import("@/modules/feature-flags/source");
const { RESIDENT_REGISTRY_FLAG } = await import("@/modules/residents");
const {
  DUPLICATE_DETECTION_FLAG,
  DUPLICATE_NAME_SIMILARITY_FLOOR_SETTING,
  DUPLICATE_SCORING_ENTITY_TYPE,
  DUPLICATE_SCORING_SETTINGS,
  DUPLICATE_SCORING_UPDATED,
  DUPLICATE_THRESHOLD_SETTING,
  duplicateWeightSetting,
  resolveDuplicateScoring,
} = await import("@/modules/duplicates");
const { DEFAULT_DUPLICATE_SCORING, DEFAULT_DUPLICATE_WEIGHTS, UNREACHABLE_THRESHOLD_MESSAGE } =
  await import("@/modules/duplicates/configuration");
const { GET: READ_SCORING, PUT: WRITE_SCORING } = await import(
  "@/app/api/settings/duplicate-scoring/route"
);
const { POST: REGISTER } = await import("@/app/api/residents/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "1c7a5f6e-9b21-4d3a-8e5f-2a7c4d1b9e08";

const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";

const MUNICIPAL_ADMIN = "org:municipal_admin";
const MUNICIPAL_EMPLOYEE = "org:municipal_employee";
const BARANGAY_ADMIN = "org:barangay_admin";
const BARANGAY_EMPLOYEE = "org:barangay_employee";

const READ = "org:setting:read";
const UPDATE = "org:setting:update";

const REGISTRAR_GRANTS = [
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
let sanRoqueBarangay = "";
let exampleCityBarangay = "";

type ValuePayload = { value: number; source: string };

type ScoringBody = {
  error?: { code: string; message: string; fieldErrors?: Record<string, string> };
  data?: {
    weights: Record<string, ValuePayload>;
    threshold: ValuePayload;
    nameSimilarityFloor: ValuePayload;
  };
};

type Candidate = { resident: { id: string }; score: number; threshold: number };

type RegistrationBody = {
  error?: { code: string };
  data?:
    | { outcome: "REGISTERED"; resident: { id: string } }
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
  path?: string;
  role?: string;
  permissions?: string[];
  barangayId?: string | null;
  clerkUserId?: string;
}): Promise<void> {
  const clerkUserId = options.clerkUserId ?? "user_2admin";

  beginRequest(options.host, options.path ?? "/api/settings/duplicate-scoring");
  clerk.session = {
    userId: clerkUserId,
    orgId: options.organizationId,
    orgRole: options.role ?? MUNICIPAL_ADMIN,
    orgPermissions: options.permissions ?? [READ, UPDATE],
  };
  clerk.publicMetadata = {};

  await mirrorMembership(db, {
    clerkOrgId: options.organizationId,
    clerkUserId,
    role: options.role ?? MUNICIPAL_ADMIN,
    barangayId: options.barangayId ?? null,
  });
}

const asSanRoqueAdmin = (permissions: string[] = [READ, UPDATE]) =>
  signIn({ host: SAN_ROQUE_HOST, organizationId: SAN_ROQUE_ORG, permissions });

/** A clerk who registers residents, in the barangay they are scoped to. */
const asRegistrar = (municipality: "SAN_ROQUE" | "EXAMPLE_CITY") =>
  signIn(
    municipality === "SAN_ROQUE"
      ? {
          host: SAN_ROQUE_HOST,
          organizationId: SAN_ROQUE_ORG,
          path: "/api/residents",
          role: BARANGAY_EMPLOYEE,
          permissions: REGISTRAR_GRANTS,
          barangayId: sanRoqueBarangay,
          clerkUserId: "user_2sanroque_clerk",
        }
      : {
          host: EXAMPLE_CITY_HOST,
          organizationId: EXAMPLE_CITY_ORG,
          path: "/api/residents",
          role: BARANGAY_EMPLOYEE,
          permissions: REGISTRAR_GRANTS,
          barangayId: exampleCityBarangay,
          clerkUserId: "user_2examplecity_clerk",
        },
  );

/** A read as one arrives: with ADR-0004's scope key. */
async function readUrl(path: string): Promise<URL> {
  const url = new URL(`http://${request.headers.get("host")}${path}`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return url;
}

const readScoring = async () =>
  READ_SCORING(new Request(await readUrl("/api/settings/duplicate-scoring")));

const scoringBody = async (): Promise<ScoringBody> =>
  (await (await readScoring()).json()) as ScoringBody;

const write = (body: unknown, host = SAN_ROQUE_HOST) =>
  WRITE_SCORING(
    new Request(`http://${host}/api/settings/duplicate-scoring`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

/** §42's numbers as a submission: the compiled-in set, with an override. */
const submission = (overrides: Partial<{ threshold: number; nameSimilarityFloor: number }> = {}) => ({
  weights: { ...DEFAULT_DUPLICATE_WEIGHTS },
  threshold: DEFAULT_DUPLICATE_SCORING.threshold,
  nameSimilarityFloor: DEFAULT_DUPLICATE_SCORING.nameSimilarityFloor,
  ...overrides,
});

/** The resident every case below is a variation on (§39's required fields). */
const residentInput = (overrides: Record<string, unknown> = {}) => ({
  firstName: "Juan",
  lastName: "Dela Cruz",
  dateOfBirth: "1990-01-15",
  sex: "MALE",
  civilStatus: "SINGLE",
  ...overrides,
});

async function register(
  body: unknown,
  host: string,
): Promise<{ status: number; body: RegistrationBody }> {
  beginRequest(host, "/api/residents");

  const response = await REGISTER(
    new Request(`http://${host}/api/residents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

  return { status: response.status, body: (await response.json()) as RegistrationBody };
}

/** The tenant's own row for one key, or nothing when it inherits (§29). */
const settingRow = (municipalityId: string | null, key: string) =>
  db
    .select()
    .from(systemSettings)
    .where(
      and(
        eq(systemSettings.key, key),
        municipalityId === null
          ? isNull(systemSettings.municipalityId)
          : eq(systemSettings.municipalityId, municipalityId),
      ),
    )
    .then(([row]) => row);

const scoringAudit = () =>
  db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.entityType, DUPLICATE_SCORING_ENTITY_TYPE))
    .orderBy(auditLogs.createdAt, auditLogs.id);

/** The resolution asked of the module directly, outside any request (§42). */
const resolved = (municipalityId: string) =>
  resolveDuplicateScoring(
    { municipalityId } as Parameters<typeof resolveDuplicateScoring>[0],
    db,
  );

/** §29's override row, which is how a capability is switched on for a tenant. */
function capability(municipalityId: string, key: string) {
  featureFlagRowCache.clear();

  return db
    .insert(featureFlags)
    .values({ key, municipalityId, environment: ENVIRONMENT, enabled: true })
    .onConflictDoUpdate({
      target: [featureFlags.key, featureFlags.municipalityId, featureFlags.environment],
      set: { enabled: true },
    });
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
  vi.spyOn(console, "warn").mockImplementation(() => {});

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings}, ${featureFlags}, ${barangays}, ${residents}, ${residentCodeCounters}, ${duplicateCandidates} cascade`,
  );
  // The seed writes §42's platform defaults as rows belonging to no
  // municipality — the layer every tenant inherits until it saves its own.
  await seed(db);
  featureFlagRowCache.clear();
  settingsReads.keys.length = 0;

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

  sanRoqueBarangay = await barangayIdNamed(sanRoqueId, "Barangay 1");
  exampleCityBarangay = await barangayIdNamed(exampleCityId, "Barangay 1");

  await Promise.all([
    capability(sanRoqueId, RESIDENT_REGISTRY_FLAG),
    capability(exampleCityId, RESIDENT_REGISTRY_FLAG),
    capability(sanRoqueId, DUPLICATE_DETECTION_FLAG),
    capability(exampleCityId, DUPLICATE_DETECTION_FLAG),
  ]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

describe("reading a municipality's duplicate scoring (§42)", () => {
  it("answers with §42's numbers, and says they are inherited", async () => {
    await asSanRoqueAdmin();

    const body = await scoringBody();

    expect(body.data?.threshold).toEqual({
      value: DEFAULT_DUPLICATE_SCORING.threshold,
      source: "PLATFORM",
    });
    expect(body.data?.nameSimilarityFloor).toEqual({
      value: DEFAULT_DUPLICATE_SCORING.nameSimilarityFloor,
      source: "PLATFORM",
    });

    for (const [signal, weight] of Object.entries(DEFAULT_DUPLICATE_WEIGHTS)) {
      expect(body.data?.weights[signal]).toEqual({ value: weight, source: "PLATFORM" });
    }
  });

  /**
   * The last layer, and the state every deployment starts in: the application
   * boots before `pnpm db:seed` has ever run, and detection has to work then.
   */
  it("falls back to the compiled-in numbers when no row exists at all", async () => {
    await db.delete(systemSettings);

    const scoring = await resolved(sanRoqueId);

    expect(scoring.threshold).toEqual({
      value: DEFAULT_DUPLICATE_SCORING.threshold,
      source: "COMPILED_IN",
    });
    expect(scoring.weights.NAME_EXACT).toEqual({
      value: DEFAULT_DUPLICATE_WEIGHTS.NAME_EXACT,
      source: "COMPILED_IN",
    });
  });

  /** Per value, not per set: the municipality moved one weight and one only. */
  it("layers the municipality's own row over the platform's, key by key", async () => {
    await db.insert(systemSettings).values({
      municipalityId: sanRoqueId,
      key: duplicateWeightSetting("MOBILE_NUMBER"),
      value: 20,
    });

    const scoring = await resolved(sanRoqueId);

    expect(scoring.weights.MOBILE_NUMBER).toEqual({ value: 20, source: "MUNICIPALITY" });
    expect(scoring.weights.NAME_EXACT).toEqual({
      value: DEFAULT_DUPLICATE_WEIGHTS.NAME_EXACT,
      source: "PLATFORM",
    });
    expect(scoring.threshold.source).toBe("PLATFORM");
  });

  /**
   * A malformed row is the operator's problem and must not be the clerk's:
   * detection still runs, under the layer behind the bad row (§85).
   */
  it("ignores a stored value that is not a valid one, and inherits instead", async () => {
    await db.insert(systemSettings).values([
      { municipalityId: sanRoqueId, key: DUPLICATE_THRESHOLD_SETTING, value: "seventy" },
      {
        municipalityId: sanRoqueId,
        key: DUPLICATE_NAME_SIMILARITY_FLOOR_SETTING,
        value: 4,
      },
    ]);

    const scoring = await resolved(sanRoqueId);

    expect(scoring.threshold).toEqual({
      value: DEFAULT_DUPLICATE_SCORING.threshold,
      source: "PLATFORM",
    });
    expect(scoring.nameSimilarityFloor.source).toBe("PLATFORM");
  });

  it("reads every key in one query, however many keys there are", async () => {
    settingsReads.keys.length = 0;

    await resolved(sanRoqueId);

    expect(settingsReads.keys).toHaveLength(1);
    expect([...settingsReads.keys[0]!].sort()).toEqual([...DUPLICATE_SCORING_SETTINGS].sort());
  });
});

describe("changing a municipality's duplicate scoring (§42, §46)", () => {
  it("writes the municipality's own rows and answers that they are its own", async () => {
    await asSanRoqueAdmin();

    const response = await write(submission({ threshold: 60 }));
    const body = (await response.json()) as ScoringBody;

    expect(response.status).toBe(200);
    expect(body.data?.threshold).toEqual({ value: 60, source: "MUNICIPALITY" });
    expect(body.data?.weights.NAME_EXACT?.source).toBe("MUNICIPALITY");

    const row = await settingRow(sanRoqueId, DUPLICATE_THRESHOLD_SETTING);

    expect(row?.value).toBe(60);
  });

  /** §29: a tenant inherits the platform default and can never move it. */
  it("leaves the platform default where it was", async () => {
    await asSanRoqueAdmin();
    await write(submission({ threshold: 60 }));

    const platform = await settingRow(null, DUPLICATE_THRESHOLD_SETTING);

    expect(platform?.value).toBe(DEFAULT_DUPLICATE_SCORING.threshold);
    expect((await resolved(exampleCityId)).threshold).toEqual({
      value: DEFAULT_DUPLICATE_SCORING.threshold,
      source: "PLATFORM",
    });
  });

  it("records the change as one audit entry naming the fields that moved (§46, §84)", async () => {
    await asSanRoqueAdmin();
    await write(submission({ threshold: 60 }));

    const [entry, ...rest] = await scoringAudit();

    expect(rest).toEqual([]);
    expect(entry?.action).toBe(DUPLICATE_SCORING_UPDATED);
    expect(entry?.municipalityId).toBe(sanRoqueId);
    expect(entry?.changedFields).toEqual(["threshold"]);
    expect(entry?.previousValues).toEqual({ threshold: DEFAULT_DUPLICATE_SCORING.threshold });
    expect(entry?.newValues).toEqual({ threshold: 60 });
  });

  it("records a moved weight under the signal it belongs to", async () => {
    await asSanRoqueAdmin();
    await write({
      ...submission(),
      weights: { ...DEFAULT_DUPLICATE_WEIGHTS, MOBILE_NUMBER: 20 },
    });

    const [entry] = await scoringAudit();

    expect(entry?.changedFields).toEqual(["weight.MOBILE_NUMBER"]);
  });

  it("records an unchanged save with no field change", async () => {
    await asSanRoqueAdmin();

    expect((await write(submission())).status).toBe(200);

    const [entry] = await scoringAudit();

    // The event, with nothing under §46's three diff columns: `buildAuditDiff`
    // drops a value that did not move, and every value did not move.
    expect(entry?.action).toBe(DUPLICATE_SCORING_UPDATED);
    expect(entry?.changedFields).toBeNull();
  });
});

describe("what may be stored (§42)", () => {
  const refusals: [string, unknown][] = [
    ["a threshold that is not a number", submission({ threshold: "70" as unknown as number })],
    ["a threshold that is not whole", submission({ threshold: 70.5 })],
    ["a negative threshold", submission({ threshold: -1 })],
    ["a similarity above what pg_trgm can produce", submission({ nameSimilarityFloor: 1.5 })],
    ["a similarity below zero", submission({ nameSimilarityFloor: -0.2 })],
    [
      "a floor the retrieval query would never have fetched",
      submission({ nameSimilarityFloor: 0.05 }),
    ],
    [
      "a weight that is not a number",
      { ...submission(), weights: { ...DEFAULT_DUPLICATE_WEIGHTS, SEX: "heavy" } },
    ],
    [
      "a weight that is not whole",
      { ...submission(), weights: { ...DEFAULT_DUPLICATE_WEIGHTS, SEX: 5.5 } },
    ],
    ["a submission naming only the threshold", { threshold: 60 }],
  ];

  it.each(refusals)("refuses %s", async (_name, body) => {
    await asSanRoqueAdmin();

    const response = await write(body);

    expect(response.status).toBe(422);
    expect(((await response.json()) as ScoringBody).error?.code).toBe("VALIDATION_FAILED");
    expect(await settingRow(sanRoqueId, DUPLICATE_THRESHOLD_SETTING)).toBeUndefined();
  });

  /**
   * The one rule over the whole set, and the one refusal this ticket authors
   * itself — so it travels as a `fieldErrors` entry the form can attach to an
   * input (ADR-0015).
   */
  it("refuses a cutoff no pair could reach, against the field it belongs to", async () => {
    await asSanRoqueAdmin();

    const response = await write(submission({ threshold: 113 }));
    const body = (await response.json()) as ScoringBody;

    expect(response.status).toBe(422);
    expect(body.error?.fieldErrors).toEqual({ threshold: UNREACHABLE_THRESHOLD_MESSAGE });
    expect(await settingRow(sanRoqueId, DUPLICATE_THRESHOLD_SETTING)).toBeUndefined();
  });

  it("accepts a cutoff exactly at what every signal firing would score", async () => {
    await asSanRoqueAdmin();

    expect((await write(submission({ threshold: 112 }))).status).toBe(200);
  });
});

describe("who may tune it (§21.3)", () => {
  it("refuses a municipal employee the write and allows them the read (ADR-0021)", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      role: MUNICIPAL_EMPLOYEE,
      permissions: [READ],
      clerkUserId: "user_2employee",
    });

    expect((await readScoring()).status).toBe(200);
    expect((await write(submission({ threshold: 60 }))).status).toBe(403);
  });

  it("refuses a barangay administrator both halves", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      role: BARANGAY_ADMIN,
      permissions: [READ, UPDATE],
      barangayId: sanRoqueBarangay,
      clerkUserId: "user_2barangay_admin",
    });

    expect((await readScoring()).status).toBe(403);
    expect((await write(submission({ threshold: 60 }))).status).toBe(403);
  });

  it("refuses an administrator holding neither grant", async () => {
    await asSanRoqueAdmin([]);

    expect((await readScoring()).status).toBe(403);
    expect((await write(submission({ threshold: 60 }))).status).toBe(403);
  });
});

describe("what the tuning changes (§41, §42)", () => {
  /**
   * #98's criterion in full: the same pair, the same two municipalities, and
   * the only difference is a row one of them wrote.
   */
  it("changes which candidates that municipality raises, and nobody else's", async () => {
    await asRegistrar("SAN_ROQUE");
    expect((await register(residentInput(), SAN_ROQUE_HOST)).status).toBe(201);

    await asRegistrar("EXAMPLE_CITY");
    expect((await register(residentInput(), EXAMPLE_CITY_HOST)).status).toBe(201);

    // The same person again, in each municipality: a warning under §42's
    // defaults, with a score both of them agree on.
    await asRegistrar("SAN_ROQUE");
    const warned = await register(residentInput(), SAN_ROQUE_HOST);

    expect(warned.status).toBe(200);
    expect(warned.body.data?.outcome).toBe("DUPLICATES_FOUND");

    const score = (warned.body.data as { candidates: Candidate[] }).candidates[0]!.score;

    // San Roque decides that is not worth interrupting a clerk for.
    await asSanRoqueAdmin();
    expect((await write(submission({ threshold: score + 1 }))).status).toBe(200);

    await asRegistrar("SAN_ROQUE");
    const quiet = await register(residentInput(), SAN_ROQUE_HOST);

    expect(quiet.status).toBe(201);
    expect(quiet.body.data?.outcome).toBe("REGISTERED");

    // Example City wrote nothing and is matched exactly as before.
    await asRegistrar("EXAMPLE_CITY");
    const other = await register(residentInput(), EXAMPLE_CITY_HOST);

    expect(other.status).toBe(200);
    expect(other.body.data?.outcome).toBe("DUPLICATES_FOUND");
    expect((other.body.data as { candidates: Candidate[] }).candidates[0]!.threshold).toBe(
      DEFAULT_DUPLICATE_SCORING.threshold,
    );
  });

  it("scores a warning against the municipality's own cutoff", async () => {
    await asSanRoqueAdmin();
    await write(submission({ threshold: 40 }));

    await asRegistrar("SAN_ROQUE");
    await register(residentInput(), SAN_ROQUE_HOST);

    const warned = await register(residentInput(), SAN_ROQUE_HOST);

    expect((warned.body.data as { candidates: Candidate[] }).candidates[0]!.threshold).toBe(40);
  });

  /**
   * #98's cost criterion: one settings read serves the whole detection run.
   *
   * Three residents already match, so a per-candidate resolution would read
   * the rows three times over. The count is of §42's key set alone — §40's
   * thresholds are resolved by the same handler for the classification it
   * answers with, and that read is #75's.
   */
  it("reads §42's configuration once per registration, not once per candidate", async () => {
    await asRegistrar("SAN_ROQUE");

    for (const suffix of ["Cruz", "Cruzz", "Cruez"]) {
      const { body } = await register(
        residentInput({
          lastName: `Dela ${suffix}`,
          acknowledgedDuplicates: [],
        }),
        SAN_ROQUE_HOST,
      );

      if (body.data?.outcome === "DUPLICATES_FOUND") {
        await register(
          residentInput({
            lastName: `Dela ${suffix}`,
            acknowledgedDuplicates: body.data.candidates.map((one) => one.resident.id),
          }),
          SAN_ROQUE_HOST,
        );
      }
    }

    settingsReads.keys.length = 0;

    const { body } = await register(residentInput(), SAN_ROQUE_HOST);

    expect((body.data as { candidates: Candidate[] }).candidates.length).toBeGreaterThan(1);
    expect(
      settingsReads.keys.filter((keys) => keys.includes(DUPLICATE_THRESHOLD_SETTING)),
    ).toHaveLength(1);
  });

  /**
   * "A municipality with no rows behaves exactly as it did before this ticket"
   * — the platform row and the compiled-in number are the same number, so the
   * registration is warned about either way.
   */
  it("matches a municipality with no rows of its own exactly as before", async () => {
    await db.delete(systemSettings);

    await asRegistrar("SAN_ROQUE");
    expect((await register(residentInput(), SAN_ROQUE_HOST)).status).toBe(201);

    const warned = await register(residentInput(), SAN_ROQUE_HOST);

    expect(warned.status).toBe(200);
    expect((warned.body.data as { candidates: Candidate[] }).candidates[0]!.threshold).toBe(
      DEFAULT_DUPLICATE_SCORING.threshold,
    );
  });
});
