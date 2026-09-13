import { NextRequest } from "next/server";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { auditLogs, featureFlags, municipalities, systemSettings } from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";
import { ROLE_TARGETING_KEY } from "@/lib/feature-flags/targeting";

/**
 * Ticket #49 end to end (PRD §29, §30, §31): the same signed-in actor, the
 * same request, two hostnames — and two different answers.
 *
 * It runs the real route handler over the real provider over real rows, so
 * §62's pipeline, §29's layering, the tenant predicate and §35's failsafe are
 * all the production ones. Clerk is the one thing faked, the same shape
 * `tests/integration/branding-route.test.ts` uses, because there is no Clerk
 * instance in the test environment.
 *
 * The demonstration the ticket asks for is the first case: `household_registry`
 * on for San Roque and off for Example City, with nothing between the two
 * requests but the `Host` header.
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
const { GET } = await import("@/app/api/feature-flags/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";

const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
const PLATFORM_HOST = "localhost:3000";

const MUNICIPAL_ADMIN = "org:municipal_admin";
const BARANGAY_EMPLOYEE = "org:barangay_employee";

/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT = "test";

let sanRoqueId = "";
let exampleCityId = "";

type FlagPayload = { key: string; enabled: boolean; config: unknown };

type ApiBody = {
  data?: { flags: FlagPayload[] };
  error?: { code: string; message: string; correlationId: string };
};

function beginRequest(host: string): void {
  const raw = new Headers({
    host,
    "user-agent": "vitest",
    "x-forwarded-for": "203.0.113.7",
  });
  const headers = trustedRequestHeaders(
    new NextRequest(`http://${host}/api/feature-flags`, { headers: raw }),
  );

  headers.set(CORRELATION_HEADER, CORRELATION_ID);

  request.scope = {};
  request.headers = headers;
}

/** One signed-in member of the hostname's municipality, holding whichever role. */
async function signInAt(
  host: string,
  orgId: string,
  orgRole = MUNICIPAL_ADMIN,
): Promise<void> {
  beginRequest(host);
  clerk.session = { userId: "user_2admin", orgId, orgRole, orgPermissions: [] };

  // The mirror row behind the membership Clerk asserts: session resolution
  // names its actor from `users`, and a tenant request with no row is refused
  // before this surface (§16.2, #59).
  await mirrorMembership(db, { clerkOrgId: orgId, clerkUserId: "user_2admin", role: orgRole });
}

/** The URL a read arrives at, carrying ADR-0004's scope key. */
async function readUrl(): Promise<URL> {
  const url = new URL(`http://${request.headers.get("host")}/api/feature-flags`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return url;
}

const read = async (url?: URL) => GET(new Request(url ?? (await readUrl())));

const bodyOf = async (response: Response) => (await response.json()) as ApiBody;

async function flagsOf(response: Response): Promise<Record<string, FlagPayload>> {
  const body = await bodyOf(response);

  return Object.fromEntries((body.data?.flags ?? []).map((flag) => [flag.key, flag]));
}

/** A municipality's override for one key, in the environment under test. */
function override(municipalityId: string, enabled: boolean, config: unknown = null) {
  return db.insert(featureFlags).values({
    key: "household_registry",
    municipalityId,
    environment: ENVIRONMENT,
    enabled,
    config: config as never,
  });
}

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
});

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings}, ${featureFlags} cascade`,
  );
  // The seed writes §29's platform-wide default for every declared key, in
  // every environment, and every one of them is off (CODING_STANDARDS 5.2).
  await seed(db);

  clerk.session = { userId: null, orgId: undefined, orgRole: undefined, orgPermissions: undefined };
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
});

afterAll(async () => {
  await closeClient(db);
});

describe("the hostname decides the answer (§29, §31)", () => {
  it("is on for the municipality it was switched on for and off for the other", async () => {
    await override(sanRoqueId, true);

    await signInAt(SAN_ROQUE_HOST, SAN_ROQUE_ORG);
    const atSanRoque = await flagsOf(await read());

    await signInAt(EXAMPLE_CITY_HOST, EXAMPLE_CITY_ORG);
    const atExampleCity = await flagsOf(await read());

    // The same user, the same route, the same method, the same everything but
    // the `Host` header.
    expect(atSanRoque.household_registry).toMatchObject({ enabled: true });
    expect(atExampleCity.household_registry).toMatchObject({ enabled: false });
  });

  it("answers the seeded global default for a tenant with no override", async () => {
    await signInAt(SAN_ROQUE_HOST, SAN_ROQUE_ORG);

    const flags = await flagsOf(await read());

    expect(Object.keys(flags).sort()).toEqual([
      "advanced_reports",
      "bulk_import",
      // §48's dashboard, which the platform switches on per municipality
      // (#116) — sorted, so it lands here rather than beside `new_dashboard`.
      "dashboard",
      // §42's matching, which a municipality switches on for itself (#92).
      "duplicate_detection",
      "household_registry",
      "new_dashboard",
      "resident_registry",
    ]);
    expect(Object.values(flags).every((flag) => flag.enabled === false)).toBe(true);
  });

  it("hands back §28's config as stored, for the feature to parse", async () => {
    await override(sanRoqueId, true, { defaultView: "table" });

    await signInAt(SAN_ROQUE_HOST, SAN_ROQUE_ORG);

    expect((await flagsOf(await read())).household_registry).toEqual({
      key: "household_registry",
      enabled: true,
      config: { defaultView: "table" },
    });
  });

  it("narrows a municipality-on flag by the actor's role (§27)", async () => {
    await override(sanRoqueId, true, { [ROLE_TARGETING_KEY]: [MUNICIPAL_ADMIN] });

    await signInAt(SAN_ROQUE_HOST, SAN_ROQUE_ORG, MUNICIPAL_ADMIN);
    expect((await flagsOf(await read())).household_registry!.enabled).toBe(true);

    await signInAt(SAN_ROQUE_HOST, SAN_ROQUE_ORG, BARANGAY_EMPLOYEE);
    expect((await flagsOf(await read())).household_registry!.enabled).toBe(false);
  });
});

describe("what crosses to the browser (§32)", () => {
  it("never publishes the rollout's role list", async () => {
    await override(sanRoqueId, true, {
      [ROLE_TARGETING_KEY]: [MUNICIPAL_ADMIN],
      defaultView: "table",
    });

    await signInAt(SAN_ROQUE_HOST, SAN_ROQUE_ORG, MUNICIPAL_ADMIN);

    // The capability is on for this actor and its parameters travel; who else
    // is in the rollout is the platform's business (§36), not theirs.
    expect((await flagsOf(await read())).household_registry).toEqual({
      key: "household_registry",
      enabled: true,
      config: { defaultView: "table" },
    });
  });

  it("publishes no configuration for a capability that is off", async () => {
    await override(sanRoqueId, false, { defaultView: "table" });

    await signInAt(SAN_ROQUE_HOST, SAN_ROQUE_ORG);

    expect((await flagsOf(await read())).household_registry).toEqual({
      key: "household_registry",
      enabled: false,
      config: null,
    });
  });

  it("reads only the environment this deployment declares (§30)", async () => {
    await db.insert(featureFlags).values({
      key: "household_registry",
      municipalityId: sanRoqueId,
      environment: "production",
      enabled: true,
    });

    await signInAt(SAN_ROQUE_HOST, SAN_ROQUE_ORG);

    // Development runs ahead of production, and a `production` row is not this
    // deployment's to read.
    expect((await flagsOf(await read())).household_registry!.enabled).toBe(false);
  });
});

describe("what the client sends takes no part (§14, CODING_STANDARDS 1.1)", () => {
  it("ignores a municipality id appended to the query string", async () => {
    await override(exampleCityId, true);

    await signInAt(SAN_ROQUE_HOST, SAN_ROQUE_ORG);

    const url = await readUrl();

    url.searchParams.set("municipalityId", exampleCityId);

    // The other tenant's override genuinely exists and is genuinely on. Naming
    // it changes nothing: the tenant comes from the hostname.
    expect((await flagsOf(await read(url))).household_registry!.enabled).toBe(false);
  });

  it("ignores a municipality id sent as a header", async () => {
    await override(exampleCityId, true);

    beginRequest(SAN_ROQUE_HOST);
    // `src/proxy.ts` has already deleted the inbound copy (§80,
    // CODING_STANDARDS 2.2); this asserts the outcome rather than the deletion.
    request.headers.set("x-mics-municipality-id", exampleCityId);
    clerk.session = {
      userId: "user_2admin",
      orgId: SAN_ROQUE_ORG,
      orgRole: MUNICIPAL_ADMIN,
      orgPermissions: [],
    };
    await mirrorMembership(db, {
      clerkOrgId: SAN_ROQUE_ORG,
      clerkUserId: "user_2admin",
      role: MUNICIPAL_ADMIN,
    });

    expect((await flagsOf(await read())).household_registry!.enabled).toBe(false);
  });
});

describe("refusals", () => {
  it("refuses a request with no session (§63)", async () => {
    beginRequest(SAN_ROQUE_HOST);

    const response = await GET(new Request(`http://${SAN_ROQUE_HOST}/api/feature-flags`));

    expect(response.status).toBe(401);
  });

  it("refuses a member of another municipality on this hostname (§20.1)", async () => {
    await override(sanRoqueId, true);

    // Signed in, active in Example City's organization, asking on San Roque's
    // hostname: the hostname wins, and they are not a member of it.
    await signInAt(SAN_ROQUE_HOST, EXAMPLE_CITY_ORG);

    const response = await read();

    // `NOT_FOUND`, not `FORBIDDEN`: an outsider is told what someone asking
    // for a record that does not exist is told, so the refusal discloses
    // nothing about San Roque (§15, CODING_STANDARDS 7.2).
    expect(response.status).toBe(404);
    expect((await bodyOf(response)).error?.code).toBe("NOT_FOUND");
  });

  it("refuses the platform hostname, which has no tenant to evaluate for (§20.2)", async () => {
    beginRequest(PLATFORM_HOST);
    clerk.session = { userId: "user_2admin", orgId: undefined, orgRole: undefined, orgPermissions: undefined };

    const response = await read();

    expect(response.status).toBe(404);
  });
});
