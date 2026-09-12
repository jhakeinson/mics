import { NextRequest } from "next/server";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { auditLogs, featureFlags, municipalities, systemSettings } from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";
import { ROLE_TARGETING_KEY } from "@/lib/feature-flags/targeting";

/**
 * Ticket #54 end to end (PRD §29, §33, §63): gating a capability on a flag,
 * on the real route handler over the real provider over real rows.
 *
 * Two properties, and they are the two halves of §33 that the rest of the
 * platform leans on:
 *
 * * A capability the tenant does not have is *unavailable* — the endpoint
 *   answers as though it were not there, for the municipality it is off for,
 *   while the other municipality is untouched.
 * * A capability the tenant *does* have grants nothing. The flag being on
 *   leaves every refusal above it exactly as it was: an actor without the
 *   permission is denied, and an actor with no data scope is denied
 *   (CODING_STANDARDS 1.5, 1.3, 1.4, 8.2).
 *
 * **The endpoint is incidental and should read as incidental.** What is under
 * test is §33's order — tenant, then permission, then scope, then capability —
 * and not §44's queue, which `tests/integration/duplicate-review-queue.test.ts`
 * owns. The endpoints here are `/api/duplicates` and
 * `/api/duplicates/[id]/decision` because they are gated on
 * `duplicate_detection` end to end and were authorized before that gate
 * existed — which is the point: the flag was added *beside* their
 * authorization, not in place of it.
 *
 * Until #102 this file was written against `/api/audit-logs`, which is now
 * ungated (ADR-0023): the proof moved to a capability that is still gated
 * rather than being weakened to fit. The page-level half of #54's
 * demonstration did not move — `tests/e2e/feature-flag-gating.spec.ts` still
 * browses `/reports`, still behind `advanced_reports`.
 *
 * `duplicate_detection` carries two properties this needs and keeps: it is the
 * registry's `delegable: true`, so §36's administration can switch it on for
 * one municipality and leave it off for the next, and it defaults `false`
 * (CODING_STANDARDS 5.2), so "off" is the seeded state rather than a fixture.
 *
 * Clerk is the one thing faked, the shape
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
const { DUPLICATE_DETECTION_FLAG } = await import("@/modules/duplicates");
const { GET } = await import("@/app/api/duplicates/route");
const { POST: DECIDE } = await import("@/app/api/duplicates/[id]/decision/route");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";

const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";

const MUNICIPAL_ADMIN = "org:municipal_admin";
const MUNICIPAL_EMPLOYEE = "org:municipal_employee";
const BARANGAY_EMPLOYEE = "org:barangay_employee";

const DUPLICATE_READ = "org:duplicate:read";
const DUPLICATE_REVIEW = "org:duplicate:review";

/** `.env.test` declares this deployment as `test` (§30). */
const ENVIRONMENT = "test";

const PATH = "/api/duplicates";

/** An id no candidate has. Nothing here reaches a lookup, by design. */
const SOME_CANDIDATE = "0192f0e1-4c2a-7f3b-8a11-0000000000a1";

const DECISION_PATH = `${PATH}/${SOME_CANDIDATE}/decision`;

let sanRoqueId = "";
let exampleCityId = "";

type ApiBody = {
  data?: { candidates: { id: string }[]; total: number; limit: number; offset: number };
  error?: { code: string; message: string; correlationId: string };
};

function beginRequest(host: string): void {
  const raw = new Headers({
    host,
    "user-agent": "vitest",
    "x-forwarded-for": "203.0.113.7",
  });
  const headers = trustedRequestHeaders(
    new NextRequest(`http://${host}${PATH}`, { headers: raw }),
  );

  headers.set(CORRELATION_HEADER, CORRELATION_ID);

  request.scope = {};
  request.headers = headers;
}

/**
 * One signed-in member of the hostname's municipality, holding whichever role
 * and whichever §21.3 permissions.
 */
async function signInAt(
  host: string,
  orgId: string,
  { role = MUNICIPAL_ADMIN, permissions = [DUPLICATE_READ, DUPLICATE_REVIEW] } = {},
): Promise<void> {
  beginRequest(host);
  clerk.session = {
    userId: "user_2admin",
    orgId,
    orgRole: role,
    orgPermissions: permissions,
  };

  // The mirror row behind the membership Clerk asserts: session resolution
  // names its actor from `users`, and a tenant request with no row is refused
  // before this surface (§16.2, #59).
  await mirrorMembership(db, {
    clerkOrgId: orgId,
    clerkUserId: "user_2admin",
    role,
  });
}

/** The URL a request arrives at, carrying ADR-0004's scope key. */
async function urlFor(path: string): Promise<URL> {
  const url = new URL(`http://${request.headers.get("host")}${path}`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return url;
}

/** Opening §44's queue. */
const read = async () => GET(new Request(await urlFor(PATH)));

/**
 * Recording a decision against a candidate — the second path into the same
 * capability, behind a second permission.
 *
 * The id and the body are always the same because nothing here reaches either:
 * every refusal this file asserts on this route happens before they are
 * parsed, which is the ordering under test (§33, CODING_STANDARDS 7.2).
 */
const decide = async () =>
  DECIDE(
    new Request(await urlFor(DECISION_PATH), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "CONFIRMED_DUPLICATE" }),
    }),
    { params: Promise.resolve({ id: SOME_CANDIDATE }) },
  );

const bodyOf = async (response: Response) => (await response.json()) as ApiBody;

/**
 * The gated capability's state for one municipality, written as §29's override
 * row. §36's administration API is the surface an administrator uses, and the
 * browser suite drives it; here the row is the fixture.
 */
function override(municipalityId: string, enabled: boolean, config: unknown = null) {
  return db.insert(featureFlags).values({
    key: DUPLICATE_DETECTION_FLAG,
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

describe("the flag decides whether the endpoint is there (§33)", () => {
  it("answers the authorized reader once the capability is on", async () => {
    await override(sanRoqueId, true);

    await signInAt(SAN_ROQUE_HOST, SAN_ROQUE_ORG);

    const response = await read();

    expect(response.status).toBe(200);
    expect((await bodyOf(response)).data?.candidates).toEqual([]);
  });

  it("is unavailable for the municipality it is off for, and unchanged for the other", async () => {
    // On for San Roque, and left at the seeded platform-wide default — off —
    // for Example City. The same signed-in reader, the same route, the same
    // method: the only difference between the two requests is the hostname
    // (§14, CODING_STANDARDS 1.1).
    await override(sanRoqueId, true);

    await signInAt(SAN_ROQUE_HOST, SAN_ROQUE_ORG);
    expect((await read()).status).toBe(200);

    await signInAt(EXAMPLE_CITY_HOST, EXAMPLE_CITY_ORG);
    const refused = await read();

    // A 404, whose message is word for word what a record that does not exist
    // is answered with: a capability a tenant does not have reads as one that
    // was never there (§33, CODING_STANDARDS 7.2).
    expect(refused.status).toBe(404);
    expect((await bodyOf(refused)).error?.code).toBe("FEATURE_DISABLED");
  });

  it("is unavailable when a municipality's own override switches it off", async () => {
    // The platform-wide row on, this tenant's override off: §29's layering,
    // and the layer that decides is the tenant's (#49).
    await db
      .update(featureFlags)
      .set({ enabled: true })
      .where(eq(featureFlags.key, DUPLICATE_DETECTION_FLAG));
    await override(sanRoqueId, false);

    await signInAt(SAN_ROQUE_HOST, SAN_ROQUE_ORG);

    expect((await read()).status).toBe(404);
  });

  it("takes the whole capability with it, not only the list (§62)", async () => {
    // Every path into the queue goes through one of `authorize.ts`'s
    // authorizers, so a capability that is absent is absent for the decision
    // as well. A write that stayed reachable while its list was gone would be
    // the gap the seam exists to close.
    await signInAt(SAN_ROQUE_HOST, SAN_ROQUE_ORG);

    const response = await decide();

    // The capability is checked before the id and the body are parsed, so the
    // refusal cannot depend on either (CODING_STANDARDS 7.2).
    expect(response.status).toBe(404);
    expect((await bodyOf(response)).error?.code).toBe("FEATURE_DISABLED");
  });

  it("refuses without a session, whatever the flag says (§63)", async () => {
    await override(sanRoqueId, true);

    beginRequest(SAN_ROQUE_HOST);

    expect((await GET(new Request(`http://${SAN_ROQUE_HOST}${PATH}`))).status).toBe(401);
  });
});

describe("the flag grants nothing (§33, CODING_STANDARDS 1.5)", () => {
  beforeEach(async () => {
    // On for this municipality for every test below. Every refusal that
    // follows is one the flag did not lift.
    await override(sanRoqueId, true);
  });

  it("still denies an actor who does not hold org:duplicate:read", async () => {
    await signInAt(SAN_ROQUE_HOST, SAN_ROQUE_ORG, { permissions: [] });

    const response = await read();

    // `FORBIDDEN`, not the capability's 404: the actor is a member of this
    // municipality and already knows it exists, so telling them they may not
    // do this discloses nothing (CODING_STANDARDS 7.2).
    expect(response.status).toBe(403);
    expect((await bodyOf(response)).error?.code).toBe("FORBIDDEN");
  });

  it("still denies an actor holding a neighbouring permission", async () => {
    // Administering the flags is not using the queue, and holding both
    // feature-flag grants is not holding `org:duplicate:read` (§21.3).
    await signInAt(SAN_ROQUE_HOST, SAN_ROQUE_ORG, {
      permissions: ["org:feature_flag:read", "org:feature_flag:update"],
    });

    expect((await read()).status).toBe(403);
  });

  it("still denies the decision to a municipal employee the queue is open to", async () => {
    // §21.3's sharpest statement that the flag grants nothing: a municipal
    // employee holds `org:duplicate:read` and not `org:duplicate:review`
    // (`src/lib/authorization/role-matrix.ts`), so with the capability fully
    // on for this municipality the *same actor on the same pair* reads the
    // queue and is refused the judgement. One capability, two permissions, and
    // the flag decides neither.
    await signInAt(SAN_ROQUE_HOST, SAN_ROQUE_ORG, {
      role: MUNICIPAL_EMPLOYEE,
      permissions: [DUPLICATE_READ],
    });

    expect((await read()).status).toBe(200);

    const response = await decide();

    expect(response.status).toBe(403);
    expect((await bodyOf(response)).error?.code).toBe("FORBIDDEN");
  });

  it("still denies an actor whose role reaches no rows (CODING_STANDARDS 1.4)", async () => {
    // A barangay role holds no barangay until Phase 5 assigns one (§22.1,
    // §56.1), so its scope is absent — and absent denies. The flag being on
    // does not widen it.
    await signInAt(SAN_ROQUE_HOST, SAN_ROQUE_ORG, {
      role: BARANGAY_EMPLOYEE,
      permissions: [DUPLICATE_READ, DUPLICATE_REVIEW],
    });

    expect((await read()).status).toBe(403);
  });

  it("still refuses a member of another municipality on this hostname (§20.1)", async () => {
    await signInAt(SAN_ROQUE_HOST, EXAMPLE_CITY_ORG);

    const response = await read();

    expect(response.status).toBe(404);
    expect((await bodyOf(response)).error?.code).toBe("NOT_FOUND");
  });

  it("denies the unauthorized actor identically whether the capability is on or off", async () => {
    // What an actor without the permission is told must not depend on the
    // rollout: otherwise the refusal is a probe for which municipalities have
    // the capability.
    await signInAt(SAN_ROQUE_HOST, SAN_ROQUE_ORG, { permissions: [] });
    const whileOn = await read();

    await signInAt(EXAMPLE_CITY_HOST, EXAMPLE_CITY_ORG, { permissions: [] });
    const whileOff = await read();

    expect(whileOn.status).toBe(whileOff.status);
    expect((await bodyOf(whileOn)).error?.code).toBe((await bodyOf(whileOff)).error?.code);
  });
});

describe("§27's targeting narrows the capability, never the permission", () => {
  it("makes the endpoint unavailable to a role the rollout leaves out", async () => {
    // On for the municipality, targeted at the administrator alone. The
    // employee holds `org:duplicate:read` and is refused because the capability
    // is not there for them — not because of anything about their permissions.
    await override(sanRoqueId, true, { [ROLE_TARGETING_KEY]: [MUNICIPAL_ADMIN] });

    await signInAt(SAN_ROQUE_HOST, SAN_ROQUE_ORG, { role: MUNICIPAL_ADMIN });
    expect((await read()).status).toBe(200);

    await signInAt(SAN_ROQUE_HOST, SAN_ROQUE_ORG, { role: MUNICIPAL_EMPLOYEE });
    const refused = await read();

    expect(refused.status).toBe(404);
    expect((await bodyOf(refused)).error?.code).toBe("FEATURE_DISABLED");
  });
});
