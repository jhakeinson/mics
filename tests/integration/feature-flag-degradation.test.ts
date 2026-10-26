import { NextRequest } from "next/server";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { auditLogs, featureFlags, municipalities, systemSettings } from "@/db/schema";
import { FEATURE_FLAG_KEYS } from "@/lib/feature-flags/registry";
import type { LogRecord } from "@/lib/logging/logger";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

/**
 * §35's failure behaviour end to end: with `feature_flags` unreadable, a
 * request to the endpoint that consults every flag gets an answer rather than
 * a failure (ADR-0010).
 *
 * The store is made unavailable by renaming the table out from under the
 * query, so the error comes back through the real driver as a real Postgres
 * error — the shape an outage actually has. Everything above it is production:
 * the route handler, the pipeline, the provider, the cache and the safe
 * default. Clerk is the one thing faked, the same shape
 * `tests/integration/feature-flag-route.test.ts` uses, because there is no
 * Clerk instance in the test environment.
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

const { db, closeClient } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { trustedRequestHeaders } = await import("@/proxy");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { featureFlagRowCache } = await import("@/modules/feature-flags/source");
const { GET } = await import("@/app/api/feature-flags/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";

const SAN_ROQUE_ORG = "org_2sanroque";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const MUNICIPAL_ADMIN = "org:municipal_admin";

/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT = "test";

let sanRoqueId = "";
let lines: LogRecord[] = [];

type FlagPayload = { key: string; enabled: boolean; config: unknown };

type ApiBody = {
  data?: { flags: FlagPayload[] };
  error?: { code: string; message: string; correlationId: string };
};

async function signIn(): Promise<void> {
  const raw = new Headers({
    host: SAN_ROQUE_HOST,
    "user-agent": "vitest",
    "x-forwarded-for": "203.0.113.7",
  });
  const headers = trustedRequestHeaders(
    new NextRequest(`http://${SAN_ROQUE_HOST}/api/feature-flags`, { headers: raw }),
  );

  headers.set(CORRELATION_HEADER, CORRELATION_ID);

  request.scope = {};
  request.headers = headers;
  clerk.session = {
    userId: "user_2admin",
    orgId: SAN_ROQUE_ORG,
    orgRole: MUNICIPAL_ADMIN,
    orgPermissions: [],
  };

  // The mirror row behind the membership Clerk asserts: session resolution
  // names its actor from `users`, and a tenant request with no row is refused
  // before this surface (§16.2, #59).
  await mirrorMembership(db, {
    clerkOrgId: SAN_ROQUE_ORG,
    clerkUserId: "user_2admin",
    role: MUNICIPAL_ADMIN,
  });
}

async function read(): Promise<Response> {
  const url = new URL(`http://${SAN_ROQUE_HOST}/api/feature-flags`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return GET(new Request(url));
}

/**
 * Takes `feature_flags` away for the duration of `attempt`, and puts it back
 * whatever happens: every other case in the integration project needs it.
 */
async function withStoreUnavailable<T>(attempt: () => Promise<T>): Promise<T> {
  await db.execute(sql`alter table ${featureFlags} rename to feature_flags_unavailable`);

  try {
    return await attempt();
  } finally {
    await db.execute(sql`alter table feature_flags_unavailable rename to feature_flags`);
  }
}

const failureLines = () =>
  lines.filter(
    (line) =>
      line.message === "Feature flag store unreachable; evaluation degrades to the safe default",
  );

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
});

beforeEach(async () => {
  lines = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    try {
      lines.push(JSON.parse(String(line)) as LogRecord);
    } catch {
      // Not one of ours; the logger writes one JSON object per line.
    }
  });

  // Process state, and this suite's assertions are about its own reads (§34).
  featureFlagRowCache.clear();

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings}, ${featureFlags} cascade`,
  );
  await seed(db);

  const [sanRoque] = DEMO_MUNICIPALITIES;
  const [row] = await db
    .select({ id: municipalities.id })
    .from(municipalities)
    .where(eq(municipalities.psgcCode, sanRoque!.municipality.psgcCode));

  sanRoqueId = row!.id;

  // The seed leaves `clerk_org_id` null; §20's reconciliation needs one.
  await db
    .update(municipalities)
    .set({ clerkOrgId: SAN_ROQUE_ORG })
    .where(eq(municipalities.id, sanRoqueId));
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
});

describe("the flag store is unavailable (§35, ADR-0010)", () => {
  it("answers the request instead of failing it", async () => {
    await signIn();

    const response = await withStoreUnavailable(read);

    // Not a 500: an operator sees an outage degrade capability, not break the
    // application.
    expect(response.status).toBe(200);
  });

  it("reports every declared capability as off, with no configuration", async () => {
    // Genuinely on, and genuinely on with parameters, right up until the store
    // becomes unreadable.
    await db.insert(featureFlags).values({
      key: "household_registry",
      municipalityId: sanRoqueId,
      environment: ENVIRONMENT,
      enabled: true,
      config: { defaultView: "table" } as never,
    });

    await signIn();

    const body = (await (await withStoreUnavailable(read)).json()) as ApiBody;
    const flags = body.data?.flags ?? [];

    // Every declared key, derived from §88's registry rather than counted
    // by hand, so a key added there is covered by being declared (#92).
    expect(flags).toHaveLength(FEATURE_FLAG_KEYS.length);
    // §35's safe default, for every key: a capability that cannot be proven on
    // is off, and a typo or an outage cannot activate anything.
    expect(flags.every((flag) => flag.enabled === false && flag.config === null)).toBe(true);
  });

  it("logs the failure once for the whole request, with its technical detail", async () => {
    await signIn();

    await withStoreUnavailable(read);

    // Five keys, ten evaluations, one read and one line — under the id the
    // rest of the request is logged under (§86, CODING_STANDARDS 7.3).
    expect(failureLines()).toHaveLength(1);
    expect(failureLines()[0]).toMatchObject({
      level: "error",
      correlationId: CORRELATION_ID,
      environment: ENVIRONMENT,
      municipalityId: sanRoqueId,
    });
    // The safe SQLSTATE identifies the missing-store failure without SQL or
    // resident parameters from the driver's message (#13, §73).
    expect(failureLines()[0]).toMatchObject({ errorCategory: "database", diagnosticCode: "42P01" });
    expect(failureLines()[0]).not.toHaveProperty("stack");
    expect(failureLines()[0]?.errorMessage).toBe("A database operation failed");
  });

  it("answers normally again once the store is back", async () => {
    await db.insert(featureFlags).values({
      key: "household_registry",
      municipalityId: sanRoqueId,
      environment: ENVIRONMENT,
      enabled: true,
    });

    await signIn();
    await withStoreUnavailable(read);

    await signIn();
    const recovered = (await (await read()).json()) as ApiBody;

    // The capability comes back with the store, and the failure was logged
    // once for the request that met the outage rather than once per
    // evaluation. That the outage is not *cached* for a TTL is
    // `tests/unit/feature-flag-observability.test.ts`'s to prove:
    // `.env.test` sets the lifetime to zero, so nothing here is cached across
    // requests at all.
    expect(
      recovered.data?.flags.find((flag) => flag.key === "household_registry")?.enabled,
    ).toBe(true);
    expect(failureLines()).toHaveLength(1);
  });
});
