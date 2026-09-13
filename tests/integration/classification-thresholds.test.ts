import { NextRequest } from "next/server";
import { and, eq, isNull, sql } from "drizzle-orm";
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
 * Ticket #76 end to end (PRD §40, §21.3, §46, §58; ADR-0021): a municipal
 * administrator changes the age at which a resident stops being a minor or
 * becomes a senior citizen, and every resident of *their* municipality reads
 * the new way immediately.
 *
 * It runs against the local Postgres through the real route handlers, so §62's
 * pipeline, the permission and scope pairing (CODING_STANDARDS 1.3), the
 * transaction the audit row shares with its mutation (§84) and the error
 * contract (§85) are the production ones. Clerk is the one thing faked, at the
 * SDK boundary (§16.1), in the shape
 * `tests/integration/delegated-feature-flag-administration.test.ts` uses for
 * §36's delegated half — this ticket is the same shape of surface, one table
 * over.
 *
 * The audit module is faked too, and only in the one case that needs it: an
 * audit row that fails to write has to take the settings change down with it,
 * and there is no input to a healthy database that produces that.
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

/** Set for the one case about §84's other direction: the audit row failing. */
const audit = vi.hoisted(() => ({ failWith: null as Error | null }));

vi.mock("next/headers", () => ({
  headers: async () => request.headers,
}));

/**
 * ADR-0004's invalidation, captured rather than discarded. This is the one
 * write in #113's set that touches no resident row: §40's age group is derived
 * from these two numbers on the way out (ADR-0020), so a save moves every
 * age-group figure with nothing in the registry to show for it, and a no-op
 * mock would leave that unasserted.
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

const { db, closeClient, transactionalDb } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { trustedRequestHeaders } = await import("@/proxy");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { featureFlagRowCache } = await import("@/modules/feature-flags/source");
const {
  CLASSIFICATION_THRESHOLDS_ENTITY_TYPE,
  CLASSIFICATION_THRESHOLDS_UPDATED,
  MINOR_MAX_AGE_SETTING,
  RESIDENT_REGISTRY_FLAG,
  SENIOR_MIN_AGE_SETTING,
} = await import("@/modules/residents");
const { OVERLAPPING_THRESHOLDS_MESSAGE } = await import("@/modules/residents/classification");
const { GET: READ_THRESHOLDS, PUT: WRITE_THRESHOLDS } = await import(
  "@/app/api/settings/thresholds/route"
);
const { POST: REGISTER } = await import("@/app/api/residents/route");
const { GET: READ_RESIDENT } = await import("@/app/api/residents/[id]/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "4b9f1c2d-77a3-4a1e-9d6f-0c5e2a8b1f30";

const PLATFORM_HOST = "localhost:3000";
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

/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT = "test";

/**
 * The day every classification below is read on, fixed so an assertion about
 * an age is an assertion and not a slowly rotting arithmetic fact. Noon in
 * Manila, away from either midnight — the boundary itself is
 * `tests/unit/resident-classification.test.ts`'s subject.
 */
const NOON_IN_MANILA = new Date("2026-09-11T04:00:00.000Z");
/** 20 years old on that day: an adult under §40's defaults. */
const TWENTY_YEARS = "2006-05-01";

let sanRoqueId = "";
let exampleCityId = "";
let barangayOne = "";

type ErrorBody = {
  error: {
    code: string;
    message: string;
    correlationId: string;
    fieldErrors?: Record<string, string>;
  };
};

type ThresholdPayload = { value: number; source: string };

type ThresholdsBody = {
  error?: { code: string };
  data?: { minorMaxAge: ThresholdPayload; seniorMinAge: ThresholdPayload };
};

function beginRequest(host: string, path: string, inbound: Record<string, string> = {}): void {
  const headers = trustedRequestHeaders(
    new NextRequest(`http://${host}${path}`, {
      headers: new Headers({
        host,
        "user-agent": "vitest",
        "x-forwarded-for": "203.0.113.9",
        // Whatever a caller sent under the names the proxy sets for itself
        // (§80, CODING_STANDARDS 2.2). Empty for every request but the one
        // case that spoofs a tenant.
        ...inbound,
      }),
    }),
  );

  headers.set(CORRELATION_HEADER, CORRELATION_ID);

  request.scope = {};
  request.headers = headers;
}

/**
 * A signed-in member of one municipality, on that municipality's own hostname
 * — which is the only way a request to this surface exists (§14,
 * CODING_STANDARDS 1.1).
 */
async function signIn(options: {
  host: string;
  organizationId: string;
  path?: string;
  role?: string;
  permissions?: string[];
  barangayId?: string;
  clerkUserId?: string;
  inbound?: Record<string, string>;
}): Promise<void> {
  const clerkUserId = options.clerkUserId ?? "user_2admin";

  beginRequest(options.host, options.path ?? "/api/settings/thresholds", options.inbound);
  clerk.session = {
    userId: clerkUserId,
    orgId: options.organizationId,
    orgRole: options.role ?? MUNICIPAL_ADMIN,
    orgPermissions: options.permissions ?? [READ, UPDATE],
  };
  clerk.publicMetadata = {};

  // The mirror row behind the membership Clerk asserts: session resolution
  // names its actor from `users`, and a tenant request with no row is refused
  // before this surface (§16.2, #59).
  await mirrorMembership(db, {
    clerkOrgId: options.organizationId,
    clerkUserId,
    role: options.role ?? MUNICIPAL_ADMIN,
    barangayId: options.barangayId,
  });
}

/** San Roque's own administrator, holding both of §21.3's setting grants. */
async function asSanRoqueAdmin(permissions: string[] = [READ, UPDATE]): Promise<void> {
  await signIn({ host: SAN_ROQUE_HOST, organizationId: SAN_ROQUE_ORG, permissions });
}

/** A read as one arrives: with ADR-0004's scope key. */
async function readUrl(path: string): Promise<URL> {
  const url = new URL(`http://${request.headers.get("host")}${path}`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return url;
}

const readThresholds = async () =>
  READ_THRESHOLDS(new Request(await readUrl("/api/settings/thresholds")));

const thresholdsBody = async (): Promise<ThresholdsBody> =>
  (await (await readThresholds()).json()) as ThresholdsBody;

const write = (body: unknown, host = SAN_ROQUE_HOST) =>
  WRITE_THRESHOLDS(
    new Request(`http://${host}/api/settings/thresholds`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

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

const thresholdAudit = () =>
  db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.entityType, CLASSIFICATION_THRESHOLDS_ENTITY_TYPE))
    .orderBy(auditLogs.createdAt, auditLogs.id);

/** §29's override row, which is how the registry is switched on for a tenant. */
function capability(municipalityId: string) {
  featureFlagRowCache.clear();

  return db
    .insert(featureFlags)
    .values({
      key: RESIDENT_REGISTRY_FLAG,
      municipalityId,
      environment: ENVIRONMENT,
      enabled: true,
    })
    .onConflictDoUpdate({
      target: [featureFlags.key, featureFlags.municipalityId, featureFlags.environment],
      set: { enabled: true },
    });
}

async function barangayIdNamed(municipalityId: string, name: string): Promise<string> {
  const [row] = await db
    .select({ id: barangays.id })
    .from(barangays)
    .where(sql`${barangays.municipalityId} = ${municipalityId} and ${barangays.name} = ${name}`);

  return row!.id;
}

/** Registers one resident of San Roque, as the barangay employee who may. */
async function registerResidentOfSanRoque(dateOfBirth: string): Promise<string> {
  await signIn({
    host: SAN_ROQUE_HOST,
    organizationId: SAN_ROQUE_ORG,
    path: "/api/residents",
    role: BARANGAY_EMPLOYEE,
    permissions: ["org:resident:read", "org:resident:create", "org:resident:update"],
    barangayId: barangayOne,
    clerkUserId: "user_2barangay_one",
  });

  const response = await REGISTER(
    new Request(`http://${SAN_ROQUE_HOST}/api/residents`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        firstName: "Juan",
        lastName: "Dela Cruz",
        dateOfBirth,
        sex: "MALE",
        civilStatus: "SINGLE",
      }),
    }),
  );

  // Since #92 the registration answers `{ outcome, resident }`;
  // `duplicate_detection` is off for every municipality here, so a fixture
  // always ends in a record.
  const body = (await response.json()) as {
    data?: { outcome: string; resident: { id: string } };
  };

  expect(body.data?.resident.id, "the fixture resident was not registered").toBeDefined();

  return body.data!.resident.id;
}

/**
 * The §40 reading a resident's own page renders (#73, #75).
 *
 * The route and not the page, deliberately: `/residents/[id]` reads this
 * endpoint through `serverApiFetch` with `cache: "no-store"` and computes
 * nothing of its own, and `tests/unit/resident-page.test.tsx` pins exactly
 * that — it feeds the page a classification that disagrees with the date of
 * birth and asserts the page shows the classification. So the two together
 * are the acceptance criterion, and driving a browser would only re-assert
 * the half already pinned.
 */
async function residentAgeGroup(id: string): Promise<string> {
  const response = await READ_RESIDENT(new Request(await readUrl(`/api/residents/${id}`)), {
    params: Promise.resolve({ id }),
  } as RouteContext<"/api/residents/[id]">);

  const body = (await response.json()) as {
    data?: { classification: { ageGroup: string; age: number } };
  };

  expect(body.data?.classification, "the fixture resident was not readable").toBeDefined();

  return body.data!.classification.ageGroup;
}

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
});

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  // Only `Date`: the pg driver's own timers have to keep running, and the
  // calendar is the only clock §40 reads.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOON_IN_MANILA);

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings}, ${featureFlags}, ${barangays}, ${residents}, ${residentCodeCounters} cascade`,
  );
  // The seed writes §40's platform defaults, 17 and 60, as rows belonging to
  // no municipality — the layer every tenant inherits until it saves its own.
  await seed(db);
  featureFlagRowCache.clear();

  audit.failWith = null;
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

  barangayOne = await barangayIdNamed(sanRoqueId, "Barangay 1");

  await Promise.all([capability(sanRoqueId), capability(exampleCityId)]);

  revalidated.length = 0;
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

describe("reading a municipality's thresholds (§40)", () => {
  it("answers with §40's defaults, and says they are inherited", async () => {
    await asSanRoqueAdmin();

    const { data } = await thresholdsBody();

    expect(data).toEqual({
      minorMaxAge: { value: 17, source: "PLATFORM" },
      seniorMinAge: { value: 60, source: "PLATFORM" },
    });
  });

  it("says which layer decided each value, per key and not per pair", async () => {
    // Resolution is per key (#75): a municipality that has moved only its
    // senior age keeps the platform's minor age, and a single answer over the
    // pair would have to lie about one of them.
    await db
      .insert(systemSettings)
      .values({ municipalityId: sanRoqueId, key: SENIOR_MIN_AGE_SETTING, value: 65 });

    await asSanRoqueAdmin();

    const { data } = await thresholdsBody();

    expect(data?.minorMaxAge).toMatchObject({ value: 17, source: "PLATFORM" });
    expect(data?.seniorMinAge).toMatchObject({ value: 65, source: "MUNICIPALITY" });
  });

  it("answers one municipality about itself and never about another", async () => {
    await db
      .insert(systemSettings)
      .values({ municipalityId: sanRoqueId, key: MINOR_MAX_AGE_SETTING, value: 21 });

    await asSanRoqueAdmin();
    expect((await thresholdsBody()).data?.minorMaxAge).toMatchObject({ value: 21 });

    // The same actor, the same grants, the other hostname — which is the only
    // difference between the two requests (§14, CODING_STANDARDS 1.1).
    await signIn({ host: EXAMPLE_CITY_HOST, organizationId: EXAMPLE_CITY_ORG });
    expect((await thresholdsBody()).data?.minorMaxAge).toMatchObject({
      value: 17,
      source: "PLATFORM",
    });
  });
});

describe("changing them (§40, §46, §84)", () => {
  it("writes the municipality's own rows and answers with them", async () => {
    await asSanRoqueAdmin();

    const response = await write({ minorMaxAge: 21, seniorMinAge: 65 });
    const { data } = (await response.json()) as ThresholdsBody;

    expect(response.status).toBe(200);
    expect(data?.minorMaxAge).toMatchObject({ value: 21, source: "MUNICIPALITY" });
    expect(data?.seniorMinAge).toMatchObject({ value: 65, source: "MUNICIPALITY" });

    expect(await settingRow(sanRoqueId, MINOR_MAX_AGE_SETTING)).toMatchObject({
      municipalityId: sanRoqueId,
      value: 21,
    });
    expect(await settingRow(sanRoqueId, SENIOR_MIN_AGE_SETTING)).toMatchObject({
      municipalityId: sanRoqueId,
      value: 65,
    });
  });

  it("flushes the registry's and the dashboard's cached reads (ADR-0004)", async () => {
    await asSanRoqueAdmin();
    revalidated.length = 0;

    expect((await write({ minorMaxAge: 21, seniorMinAge: 65 })).status).toBe(200);

    // `residents` and `dashboard` plus the tenant-wide tag. Both sections
    // although no resident row moved: the save changes what a cached list and
    // a cached figure say about rows nothing touched (#113).
    //
    // The exact list rather than a `some(...)` over it: the tenant-wide tag is
    // revalidated on every call whatever sections the handler named, so a
    // loose assertion would pass with `dashboard` dropped from the call site
    // (CODING_STANDARDS 8.5).
    expect(revalidated).toEqual([
      `t:${sanRoqueId}`,
      `t:${sanRoqueId}:residents`,
      `t:${sanRoqueId}:dashboard`,
    ]);
    expect(revalidated.every((tag) => !tag.includes(exampleCityId))).toBe(true);
  });

  it("records the before and the after, as the policy read rather than as rows", async () => {
    await asSanRoqueAdmin();

    await write({ minorMaxAge: 21, seniorMinAge: 65 });

    const [entry, ...rest] = await thresholdAudit();

    expect(rest).toEqual([]);
    expect(entry).toMatchObject({
      // §46's trail names the municipality the change was about and the role
      // the actor held at the time.
      municipalityId: sanRoqueId,
      actorRole: MUNICIPAL_ADMIN,
      action: CLASSIFICATION_THRESHOLDS_UPDATED,
      entityType: CLASSIFICATION_THRESHOLDS_ENTITY_TYPE,
      correlationId: CORRELATION_ID,
      // Before the first save the municipality held no rows of its own, and a
      // diff against nothing would record a change from null to 21 — true
      // about the table and useless about the policy (ADR-0021).
      previousValues: { minorMaxAge: 17, seniorMinAge: 60 },
      newValues: { minorMaxAge: 21, seniorMinAge: 65 },
    });
    expect([...(entry!.changedFields ?? [])].sort()).toEqual(["minorMaxAge", "seniorMinAge"]);
  });

  it("records only what moved on a later edit", async () => {
    await asSanRoqueAdmin();

    await write({ minorMaxAge: 21, seniorMinAge: 65 });
    await write({ minorMaxAge: 21, seniorMinAge: 70 });

    const [, second] = await thresholdAudit();

    expect(second).toMatchObject({
      previousValues: { seniorMinAge: 65 },
      newValues: { seniorMinAge: 70 },
      changedFields: ["seniorMinAge"],
    });
  });

  it("records the event even when the administrator changed nothing (§46)", async () => {
    await asSanRoqueAdmin();

    // That an actor invoked the mutation is itself the auditable fact; the
    // diff is empty because nothing moved.
    const response = await write({ minorMaxAge: 17, seniorMinAge: 60 });

    expect(response.status).toBe(200);

    const [entry] = await thresholdAudit();

    expect(entry).toMatchObject({
      action: CLASSIFICATION_THRESHOLDS_UPDATED,
      previousValues: null,
      newValues: null,
      changedFields: null,
    });
    // The rows exist afterwards even so, and that is the documented
    // consequence rather than an accident (ADR-0021): the municipality has
    // *adopted* §40's defaults as its own, so a later change to the platform
    // default no longer reaches it. The read says so.
    expect(await settingRow(sanRoqueId, MINOR_MAX_AGE_SETTING)).toMatchObject({
      municipalityId: sanRoqueId,
      value: 17,
    });
    expect((await thresholdsBody()).data?.minorMaxAge).toMatchObject({
      value: 17,
      source: "MUNICIPALITY",
    });

    // The platform default moves, and this municipality does not follow it.
    await db
      .update(systemSettings)
      .set({ value: 15 })
      .where(
        and(eq(systemSettings.key, MINOR_MAX_AGE_SETTING), isNull(systemSettings.municipalityId)),
      );

    expect((await thresholdsBody()).data?.minorMaxAge).toMatchObject({ value: 17 });
  });

  it("leaves the platform default and every other municipality alone", async () => {
    await asSanRoqueAdmin();

    await write({ minorMaxAge: 21, seniorMinAge: 65 });

    // §29's platform row is inherited by every tenant that has not chosen: a
    // municipal administrator configuring their own must not be able to move
    // what everybody else reads.
    expect(await settingRow(null, MINOR_MAX_AGE_SETTING)).toMatchObject({ value: 17 });
    expect(await settingRow(null, SENIOR_MIN_AGE_SETTING)).toMatchObject({ value: 60 });
    expect(await settingRow(exampleCityId, MINOR_MAX_AGE_SETTING)).toBeUndefined();

    await signIn({ host: EXAMPLE_CITY_HOST, organizationId: EXAMPLE_CITY_ORG });
    expect((await thresholdsBody()).data?.minorMaxAge).toMatchObject({
      value: 17,
      source: "PLATFORM",
    });
  });

  it("takes the settings change down with a failed audit row (§84)", async () => {
    await asSanRoqueAdmin();
    audit.failWith = new Error("audit unavailable");

    await expect(write({ minorMaxAge: 21, seniorMinAge: 65 })).resolves.toMatchObject({
      status: 500,
    });

    // Neither the rows the transaction seeded nor the ones it wrote survive.
    expect(await settingRow(sanRoqueId, MINOR_MAX_AGE_SETTING)).toBeUndefined();
    expect(await settingRow(sanRoqueId, SENIOR_MIN_AGE_SETTING)).toBeUndefined();
    expect(await thresholdAudit()).toEqual([]);
  });
});

describe("an incoherent pair (§85)", () => {
  it("is refused as a validation failure and not a 500", async () => {
    await asSanRoqueAdmin();

    const response = await write({ minorMaxAge: 65, seniorMinAge: 60 });
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expect(body.error.code).toBe("VALIDATION_FAILED");
    // Named against the input that has to move, not left as a banner: this is
    // the refusal #76 authors, so it is the thrower's own copy and may travel
    // (ADR-0015). A caller that is not the editor — and an editor whose own
    // parse somehow let it through — has somewhere to put it.
    expect(body.error.fieldErrors).toEqual({
      minorMaxAge: OVERLAPPING_THRESHOLDS_MESSAGE,
    });
    expect(await settingRow(sanRoqueId, MINOR_MAX_AGE_SETTING)).toBeUndefined();
    expect(await thresholdAudit()).toEqual([]);
  });

  it("refuses an equal pair, which would leave no senior citizens", async () => {
    await asSanRoqueAdmin();

    const response = await write({ minorMaxAge: 60, seniorMinAge: 60 });

    expect(response.status).toBe(422);
    expect(((await response.json()) as ErrorBody).error.fieldErrors).toEqual({
      minorMaxAge: OVERLAPPING_THRESHOLDS_MESSAGE,
    });
  });

  it("keeps a zod refusal off the wire, and still answers 422", async () => {
    await asSanRoqueAdmin();

    // The per-value bounds are the schema's, and a zod message is authored
    // against a schema rather than against a form (`src/lib/errors/map.ts`):
    // its paths go to the log and the browser re-derives the message from the
    // same contract. What the caller gets is the code's own copy — and not a
    // 500 (§85).
    const response = await write({ minorMaxAge: 17.5, seniorMinAge: 60 });
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expect(body.error.code).toBe("VALIDATION_FAILED");
    expect(body.error.fieldErrors).toBeUndefined();
  });

  it("refuses a value the read path would then discard", async () => {
    await asSanRoqueAdmin();

    // A fraction, a negative and an age past the oldest recordable resident:
    // each fails the same schema the read parses a stored row through, so a
    // municipality whose configured policy silently does nothing cannot be
    // written (§40, ADR-0021).
    for (const pair of [
      { minorMaxAge: 17.5, seniorMinAge: 60 },
      { minorMaxAge: -1, seniorMinAge: 60 },
      { minorMaxAge: 17, seniorMinAge: 500 },
      { minorMaxAge: "17", seniorMinAge: 60 },
    ]) {
      expect((await write(pair)).status, JSON.stringify(pair)).toBe(422);
    }

    expect(await settingRow(sanRoqueId, MINOR_MAX_AGE_SETTING)).toBeUndefined();
    expect(await thresholdAudit()).toEqual([]);
  });

  it("refuses a body naming only one of the two", async () => {
    await asSanRoqueAdmin();

    expect((await write({ minorMaxAge: 21 })).status).toBe(422);
    expect((await write({ seniorMinAge: 65 })).status).toBe(422);
    expect((await write({})).status).toBe(422);
    expect(await thresholdAudit()).toEqual([]);
  });
});

describe("what a caller may not do (CODING_STANDARDS 8.2)", () => {
  it("refuses a caller without org:setting:update", async () => {
    // The read grant on its own reaches no write: §21.3 separates them, which
    // is the whole reason it needed two keys (ADR-0021).
    await asSanRoqueAdmin([READ]);

    const response = await write({ minorMaxAge: 21, seniorMinAge: 65 });

    expect(response.status).toBe(403);
    expect(await settingRow(sanRoqueId, MINOR_MAX_AGE_SETTING)).toBeUndefined();
    expect(await thresholdAudit()).toEqual([]);
  });

  it("refuses a caller without org:setting:read", async () => {
    await asSanRoqueAdmin([UPDATE]);

    expect((await readThresholds()).status).toBe(403);
  });

  it("lets a municipal employee read and refuses them the write (§78)", async () => {
    // The matrix's own distribution: `org:setting:read` and nothing else. A
    // consolidator can check the threshold behind a Senior classification
    // (ADR-0020 stores none) and cannot move it.
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      role: MUNICIPAL_EMPLOYEE,
      permissions: [READ],
    });

    expect((await readThresholds()).status).toBe(200);
    expect((await write({ minorMaxAge: 21, seniorMinAge: 65 })).status).toBe(403);
    expect(await thresholdAudit()).toEqual([]);
  });

  it("refuses a barangay administrator who is otherwise privileged in their own unit", async () => {
    // Their real grants, from the matrix: they archive and restore residents,
    // merge duplicates and read the trail for their barangay — and hold
    // neither `org:setting:*` key. The permission refuses them, and their
    // barangay scope would too (CODING_STANDARDS 1.3).
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      role: BARANGAY_ADMIN,
      barangayId: barangayOne,
      clerkUserId: "user_2barangay_admin",
      permissions: [
        "org:resident:read",
        "org:resident:create",
        "org:resident:update",
        "org:resident:archive",
        "org:resident:restore",
        "org:user:read",
        "org:duplicate:read",
        "org:duplicate:review",
        "org:duplicate:merge",
        "org:audit:read",
        "org:report:read",
      ],
    });

    expect((await readThresholds()).status).toBe(403);
    expect((await write({ minorMaxAge: 21, seniorMinAge: 65 })).status).toBe(403);
    expect(await settingRow(sanRoqueId, MINOR_MAX_AGE_SETTING)).toBeUndefined();
    expect(await thresholdAudit()).toEqual([]);
  });

  it("refuses a barangay-scoped actor who somehow holds both grants", async () => {
    // The scope half on its own: a `system_settings` row for a municipality
    // carries no `barangay_id`, so a barangay-scoped actor reaches none of
    // them, and treating a row without one as everyone's row is the silent
    // match-everything CODING_STANDARDS 1.4 warns about.
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      role: BARANGAY_ADMIN,
      barangayId: barangayOne,
      clerkUserId: "user_2barangay_admin",
      permissions: [READ, UPDATE],
    });

    expect((await readThresholds()).status).toBe(403);
    expect((await write({ minorMaxAge: 21, seniorMinAge: 65 })).status).toBe(403);
  });

  it("refuses the platform's own hostname, which has no tenant to configure", async () => {
    await signIn({ host: PLATFORM_HOST, organizationId: SAN_ROQUE_ORG });

    expect((await readThresholds()).status).toBe(404);
    expect((await write({ minorMaxAge: 21, seniorMinAge: 65 }, PLATFORM_HOST)).status).toBe(404);
  });

  it("refuses a member of one municipality on another's hostname", async () => {
    // The nearest thing to "writing another municipality's rows" that a
    // request can express: the actor's Clerk membership is San Roque's, the
    // hostname is Example City's, and §20's reconciliation resolves against
    // the hostname rather than the token (CODING_STANDARDS 1.7).
    await signIn({ host: EXAMPLE_CITY_HOST, organizationId: SAN_ROQUE_ORG });
    clerk.memberships = [];

    expect((await readThresholds()).status).toBeGreaterThanOrEqual(400);
    expect(
      (await write({ minorMaxAge: 21, seniorMinAge: 65 }, EXAMPLE_CITY_HOST)).status,
    ).toBeGreaterThanOrEqual(400);
    expect(await settingRow(exampleCityId, MINOR_MAX_AGE_SETTING)).toBeUndefined();
    expect(await settingRow(sanRoqueId, MINOR_MAX_AGE_SETTING)).toBeUndefined();
  });
});

describe("naming another municipality (§14, §80)", () => {
  it("writes its own rows when the body names another", async () => {
    await asSanRoqueAdmin();

    // A `municipalityId` in the body is untrusted input and not a tenant. Zod
    // strips what the schema does not name, so the caller is not refused by
    // name: they are served their own rows.
    const response = await write({
      minorMaxAge: 21,
      seniorMinAge: 65,
      municipalityId: exampleCityId,
    });

    expect(response.status).toBe(200);
    expect(await settingRow(sanRoqueId, MINOR_MAX_AGE_SETTING)).toMatchObject({ value: 21 });
    expect(await settingRow(exampleCityId, MINOR_MAX_AGE_SETTING)).toBeUndefined();

    const [entry] = await thresholdAudit();

    expect(entry).toMatchObject({ municipalityId: sanRoqueId });
  });

  it("ignores a tenant header and a query parameter naming another", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      // The header the proxy sets for itself, arriving from outside: deleted
      // before it is read, so it never becomes a tenant (§14, §80,
      // CODING_STANDARDS 1.1, 2.2).
      inbound: { "x-mics-municipality-id": exampleCityId },
    });

    const response = await WRITE_THRESHOLDS(
      new Request(
        `http://${SAN_ROQUE_HOST}/api/settings/thresholds?municipalityId=${exampleCityId}`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ minorMaxAge: 21, seniorMinAge: 65 }),
        },
      ),
    );

    expect(response.status).toBe(200);
    expect(await settingRow(sanRoqueId, MINOR_MAX_AGE_SETTING)).toMatchObject({ value: 21 });
    expect(await settingRow(exampleCityId, MINOR_MAX_AGE_SETTING)).toBeUndefined();
  });
});

describe("what the save changes for a resident (§40, ADR-0020)", () => {
  it("reclassifies every resident of the municipality with no recomputation", async () => {
    const residentId = await registerResidentOfSanRoque(TWENTY_YEARS);

    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      path: `/api/residents/${residentId}`,
      permissions: [READ, UPDATE, "org:resident:read"],
    });

    // Twenty years old: an adult under §40's inherited defaults.
    expect(await residentAgeGroup(residentId)).toBe("ADULT");

    await asSanRoqueAdmin();
    expect((await write({ minorMaxAge: 21, seniorMinAge: 65 })).status).toBe(200);

    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      path: `/api/residents/${residentId}`,
      permissions: [READ, UPDATE, "org:resident:read"],
    });

    // The same row, untouched, read immediately after the save: nothing was
    // recomputed and nothing was deployed, because there is nothing stored.
    expect(await residentAgeGroup(residentId)).toBe("MINOR");

    const [row] = await db
      .select({ dateOfBirth: residents.dateOfBirth })
      .from(residents)
      .where(eq(residents.id, residentId));

    expect(row?.dateOfBirth).toBe(TWENTY_YEARS);
  });

  it("changes nothing for a municipality that did not save", async () => {
    await asSanRoqueAdmin();
    await write({ minorMaxAge: 21, seniorMinAge: 65 });

    await signIn({ host: EXAMPLE_CITY_HOST, organizationId: EXAMPLE_CITY_ORG });

    const { data } = await thresholdsBody();

    expect(data?.minorMaxAge).toMatchObject({ value: 17, source: "PLATFORM" });
    expect(data?.seniorMinAge).toMatchObject({ value: 60, source: "PLATFORM" });
  });
});
