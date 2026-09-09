import { NextRequest } from "next/server";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  auditLogs,
  municipalities,
  municipalityBranding,
  systemSettings,
} from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

/**
 * Ticket #39 (PRD §17.2, §19, §46, §62): the branding read and update surface.
 *
 * It runs against the local Postgres through the real route handlers, so the
 * §62 pipeline, the two `org:branding:*` permissions, the tenant predicate,
 * the transaction the audit row shares with its mutation (§84) and the error
 * contract (§85) are all the production ones. Clerk is the one thing faked —
 * there is no Clerk instance in the test environment — the same shape
 * `tenant-isolation.test.ts` uses.
 *
 * Every refusal case is here as well as the approvals: an approval-only test
 * proves nothing about authorization (CODING_STANDARDS 8.2).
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

/**
 * The tags a save invalidates (#40, ADR-0004).
 *
 * `next/cache` needs a request store this suite has no way to provide, and the
 * tag is the only observable half of the invalidation anyway — the fetch cache
 * it evicts from does not exist here. Modelled the same way
 * `tests/unit/server-api-fetch.test.ts` models it.
 */
const cache = vi.hoisted(() => ({ revalidated: [] as string[] }));

vi.mock("next/cache", () => ({
  revalidateTag: (tag: string) => {
    cache.revalidated.push(tag);
  },
}));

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

/**
 * The one failure this suite injects: an audit row that cannot be written.
 *
 * §84 and CODING_STANDARDS 4.2 ask for the mutation and its audit row to
 * commit or roll back *together*, and only half of that is observable from a
 * successful save. The writer itself is the real one whenever this is unset —
 * the rest of the file runs against the production path.
 */
const audit = vi.hoisted(() => ({ failure: null as Error | null }));

vi.mock("@/modules/audit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/audit")>();

  return {
    ...actual,
    writeAuditLog: async (...args: Parameters<typeof actual.writeAuditLog>) => {
      if (audit.failure !== null) {
        throw audit.failure;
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
const { GET, PATCH } = await import("@/app/api/branding/route");
const { tenantCacheTag } = await import("@/lib/api/tenant-cache");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";

const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";

const BRANDING_READER = ["org:branding:read"];
const BRANDING_EDITOR = ["org:branding:read", "org:branding:update"];

let sanRoqueId = "";
let exampleCityId = "";

type BrandingData = {
  appName: string | null;
  logoUrl: string | null;
  faviconUrl: string | null;
  primaryColor: string | null;
  secondaryColor: string | null;
  accentColor: string | null;
  headerText: string | null;
  footerText: string | null;
  updatedAt: string;
};

type ApiBody = {
  data?: BrandingData | null;
  error?: { code: string; message: string; correlationId: string };
};

/**
 * Starts a fresh request, built the way a real one arrives: the raw inbound
 * headers go through `src/proxy.ts`, so anything a client sent under a name we
 * set for ourselves is already gone before a handler sees it (§80,
 * CODING_STANDARDS 2.2).
 */
function beginRequest(host: string, inbound: Record<string, string> = {}): void {
  const raw = new Headers({
    host,
    "user-agent": "vitest",
    "x-forwarded-for": "203.0.113.7",
    ...inbound,
  });
  const headers = trustedRequestHeaders(
    new NextRequest(`http://${host}/api/branding`, { headers: raw }),
  );

  headers.set(CORRELATION_HEADER, CORRELATION_ID);

  request.scope = {};
  request.headers = headers;
}

async function signIn(session: {
  userId: string;
  orgId?: string;
  orgRole?: string;
  orgPermissions?: string[];
}): Promise<void> {
  clerk.session = {
    userId: session.userId,
    orgId: session.orgId,
    orgRole: session.orgRole,
    orgPermissions: session.orgPermissions,
  };

  // The mirror row behind the membership Clerk asserts: session resolution
  // names its actor from `users`, and a tenant request with no row is refused
  // before this surface (§16.2, #59).
  if (session.orgId) {
    await mirrorMembership(db, {
      municipalityId: session.orgId === SAN_ROQUE_ORG ? sanRoqueId : exampleCityId,
      clerkOrgId: session.orgId,
      clerkUserId: session.userId,
      role: session.orgRole ?? "org:municipal_employee",
    });
  }
}

/** A San Roque municipal administrator, holding whichever grants a case needs. */
async function signInAtSanRoque(
  orgPermissions: string[],
  orgRole = "org:municipal_admin",
): Promise<void> {
  beginRequest(SAN_ROQUE_HOST);
  await signIn({ userId: "user_2admin", orgId: SAN_ROQUE_ORG, orgRole, orgPermissions });
}

/**
 * The URL a read arrives at, carrying ADR-0004's scope key — the one
 * `serverApiFetch` would have appended, computed the same way from the same
 * resolved context. A write is not cached and carries none.
 */
async function readUrl(): Promise<URL> {
  const url = new URL(`http://${request.headers.get("host")}/api/branding`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return url;
}

const read = async () => GET(new Request(await readUrl()));

const update = (patch: unknown) =>
  PATCH(
    new Request(`http://${request.headers.get("host")}/api/branding`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }),
  );

const bodyOf = async (response: Response) => (await response.json()) as ApiBody;

const brandingRow = async (municipalityId: string) => {
  const [row] = await db
    .select()
    .from(municipalityBranding)
    .where(eq(municipalityBranding.municipalityId, municipalityId));

  return row;
};

const auditRowsFor = (municipalityId: string) =>
  db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.municipalityId, municipalityId))
    .orderBy(auditLogs.createdAt, auditLogs.id);

const SEEDED_SAN_ROQUE = DEMO_MUNICIPALITIES[0]!.branding!;

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
});

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings} cascade`,
  );
  await seed(db);

  clerk.session = { userId: null, orgId: undefined, orgRole: undefined, orgPermissions: undefined };
  clerk.publicMetadata = {};
  clerk.memberships = [];
  audit.failure = null;
  cache.revalidated = [];

  const [sanRoque, exampleCity] = await Promise.all(
    DEMO_MUNICIPALITIES.map(async (demo) => {
      const [row] = await db
        .select({ id: municipalities.id })
        .from(municipalities)
        .where(eq(municipalities.psgcCode, demo.municipality.psgcCode!));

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
  await closeClient(transactionalDb());
});

describe("reading the tenant's branding", () => {
  it("answers the hostname's own branding to an actor holding org:branding:read", async () => {
    await signInAtSanRoque(BRANDING_READER);

    const response = await read();

    expect(response.status).toBe(200);
    expect((await bodyOf(response)).data).toMatchObject({
      appName: SEEDED_SAN_ROQUE.appName!,
      primaryColor: SEEDED_SAN_ROQUE.primaryColor!,
    });
  });

  it("refuses an actor who does not hold org:branding:read", async () => {
    await signInAtSanRoque(["org:resident:read"]);

    const response = await read();

    expect(response.status).toBe(403);
    expect((await bodyOf(response)).error?.code).toBe("FORBIDDEN");
  });

  it("answers a tenant with no branding row with nothing, not an error", async () => {
    await db
      .delete(municipalityBranding)
      .where(eq(municipalityBranding.municipalityId, sanRoqueId));

    await signInAtSanRoque(BRANDING_READER);

    const response = await read();

    expect(response.status).toBe(200);
    expect((await bodyOf(response)).data).toBeNull();
  });

  it("never answers another municipality's branding, whatever the body or query says", async () => {
    await signInAtSanRoque(BRANDING_READER);

    const url = await readUrl();

    url.searchParams.set("municipalityId", exampleCityId);

    const response = await GET(new Request(url));

    expect((await bodyOf(response)).data).toMatchObject({
      appName: SEEDED_SAN_ROQUE.appName!,
    });
  });
});

describe("updating the tenant's branding", () => {
  it("requires org:branding:update, which reading does not grant", async () => {
    await signInAtSanRoque(BRANDING_READER);

    const response = await update({ appName: "San Roque Portal" });

    expect(response.status).toBe(403);
    expect((await bodyOf(response)).error?.code).toBe("FORBIDDEN");
    expect(await brandingRow(sanRoqueId)).toMatchObject({
      appName: SEEDED_SAN_ROQUE.appName!,
    });
  });

  it("persists what the patch names and leaves the rest alone", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    const response = await update({ appName: "San Roque Portal", primaryColor: "#0e7490" });

    expect(response.status).toBe(200);
    expect(await brandingRow(sanRoqueId)).toMatchObject({
      appName: "San Roque Portal",
      primaryColor: "#0e7490",
      secondaryColor: SEEDED_SAN_ROQUE.secondaryColor!,
      footerText: SEEDED_SAN_ROQUE.footerText!,
    });
  });

  it("writes the branding row and its audit row in one transaction (§84)", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    await update({ headerText: "Municipality of San Roque, Northern Samar" });

    const events = await auditRowsFor(sanRoqueId);
    const updated = events.at(-1);

    expect(events.map((event) => event.action)).toEqual(["branding.updated"]);
    expect(updated).toMatchObject({
      entityType: "branding",
      municipalityId: sanRoqueId,
      actorRole: "org:municipal_admin",
      correlationId: CORRELATION_ID,
      ipAddress: "203.0.113.7",
      userAgent: "vitest",
    });
  });

  it("rolls the branding row back when its audit row cannot be written (§84)", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);
    audit.failure = new Error("the audit row could not be written");

    const response = await update({ appName: "San Roque Portal" });

    expect(response.status).toBe(500);
    // Neither half survived: the save the administrator saw fail really did
    // not happen, and there is no unattributed visual change (story 16).
    expect(await brandingRow(sanRoqueId)).toMatchObject({
      appName: SEEDED_SAN_ROQUE.appName!,
    });
    expect(await auditRowsFor(sanRoqueId)).toEqual([]);
  });

  it("rolls back the row it created for a tenant that had no branding", async () => {
    await db
      .delete(municipalityBranding)
      .where(eq(municipalityBranding.municipalityId, sanRoqueId));

    await signInAtSanRoque(BRANDING_EDITOR);
    audit.failure = new Error("the audit row could not be written");

    await update({ appName: "San Roque Portal" });

    expect(await brandingRow(sanRoqueId)).toBeUndefined();
  });

  it("records the before and after values of what changed (story 16)", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    // `footerText` is re-sent unchanged on purpose: a field the administrator
    // retyped identically is not a change, and must not appear in the trail.
    await update({
      primaryColor: "#0e7490",
      footerText: SEEDED_SAN_ROQUE.footerText,
    });

    const updated = (await auditRowsFor(sanRoqueId)).at(-1);

    expect(updated!.changedFields).toEqual(["primaryColor"]);
    expect(updated!.previousValues).toEqual({ primaryColor: SEEDED_SAN_ROQUE.primaryColor });
    expect(updated!.newValues).toEqual({ primaryColor: "#0e7490" });
  });

  it("rejects an unreadable colour and writes neither row (story 7)", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    const response = await update({ primaryColor: "#767676" });

    expect(response.status).toBe(422);
    expect((await bodyOf(response)).error?.code).toBe("VALIDATION_FAILED");
    expect(await brandingRow(sanRoqueId)).toMatchObject({
      primaryColor: SEEDED_SAN_ROQUE.primaryColor!,
    });
    expect(await auditRowsFor(sanRoqueId)).toEqual([]);
  });

  it("rejects a colour crafted to escape the style declaration", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    const response = await update({
      accentColor: "#0e7490; background-image: url(https://evil.example/x)",
    });

    expect(response.status).toBe(422);
    expect(await brandingRow(sanRoqueId)).toMatchObject({
      accentColor: SEEDED_SAN_ROQUE.accentColor!,
    });
  });

  it("refuses a patch that names no field at all", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    const response = await update({});

    expect(response.status).toBe(422);
    expect(await auditRowsFor(sanRoqueId)).toEqual([]);
  });

  it("creates the row for a tenant that has never had branding", async () => {
    await db
      .delete(municipalityBranding)
      .where(eq(municipalityBranding.municipalityId, sanRoqueId));

    await signInAtSanRoque(BRANDING_EDITOR);

    const response = await update({ appName: "San Roque Portal" });

    expect(response.status).toBe(200);
    expect(await brandingRow(sanRoqueId)).toMatchObject({ appName: "San Roque Portal" });
    // The before value is the absence, which is what the trail should say.
    expect((await auditRowsFor(sanRoqueId)).at(-1)!.previousValues).toEqual({ appName: null });
  });

  it("clears a colour back to the platform theme when the patch sends null", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    await update({ primaryColor: null });

    expect(await brandingRow(sanRoqueId)).toMatchObject({ primaryColor: null });
  });
});

describe("a save reaching the application's rendering", () => {
  /**
   * Ticket #40's fourth acceptance criterion. The editor page reads
   * `/api/branding` through `serverApiFetch`, which caches a tenant's read
   * under the tenant's tag (ADR-0004) — so without this the administrator
   * saves a palette and is handed back the one they replaced.
   */
  it("invalidates the tenant's cached reads once the save has committed", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    await update({ primaryColor: "#0e7490" });

    expect(cache.revalidated).toContain(tenantCacheTag(sanRoqueId));
  });

  it("invalidates nothing when the save was refused", async () => {
    await signInAtSanRoque(BRANDING_READER);

    await update({ primaryColor: "#0e7490" });

    expect(cache.revalidated).toEqual([]);
  });

  it("invalidates nothing when the transaction rolled back", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);
    audit.failure = new Error("the audit row could not be written");

    await update({ primaryColor: "#0e7490" });

    // A flush after a rollback would replace a correct cached read with a
    // fresh read of the row the save did not change — harmless, but it would
    // also say the write happened.
    expect(cache.revalidated).toEqual([]);
  });

  it("never invalidates another municipality's reads", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    await update({ primaryColor: "#0e7490" });

    expect(cache.revalidated.every((tag) => tag.includes(sanRoqueId))).toBe(true);
  });
});

describe("an update naming another municipality", () => {
  it("changes the hostname's tenant, never the id in the body (§14)", async () => {
    await signInAtSanRoque(BRANDING_EDITOR);

    await update({ municipalityId: exampleCityId, appName: "Not Example City" });

    expect(await brandingRow(sanRoqueId)).toMatchObject({ appName: "Not Example City" });
    expect(await brandingRow(exampleCityId)).toMatchObject({
      appName: DEMO_MUNICIPALITIES[1]!.branding!.appName!,
    });
  });

  it("is refused on the other tenant's hostname, disclosing nothing about it", async () => {
    // A San Roque administrator who reaches Example City's hostname: a member
    // of neither the organization nor the municipality there.
    beginRequest(EXAMPLE_CITY_HOST);
    await signIn({
      userId: "user_2admin",
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:municipal_admin",
      orgPermissions: BRANDING_EDITOR,
    });

    const refused = await update({ appName: "Not Example City" });

    // The same answer a hostname that names no municipality at all gets
    // (§15, CODING_STANDARDS 7.2).
    beginRequest("nowhere.localhost:3000");
    await signIn({ userId: "user_2admin", orgId: SAN_ROQUE_ORG, orgRole: "org:municipal_admin" });

    const unknown = await update({ appName: "Not Anywhere" });

    expect(refused.status).toBe(404);
    expect(await refused.text()).toBe(await unknown.text());
    expect(await brandingRow(exampleCityId)).toMatchObject({
      appName: DEMO_MUNICIPALITIES[1]!.branding!.appName!,
    });
  });
});

describe("an actor whose scope reaches no municipality-wide row", () => {
  it("is refused even holding the permission (CODING_STANDARDS 1.3, 1.4)", async () => {
    // A barangay role holds no barangay until Phase 5 assigns one (§56.1), so
    // its scope is absent — and an absent scope denies rather than widens.
    await signInAtSanRoque(BRANDING_EDITOR, "org:barangay_admin");

    const response = await update({ appName: "San Roque Portal" });

    expect(response.status).toBe(403);
    expect(await auditRowsFor(sanRoqueId)).toEqual([]);
  });
});
