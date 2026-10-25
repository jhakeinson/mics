import { NextRequest } from "next/server";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { auditLogs, municipalities, municipalityDomains, systemSettings } from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

/**
 * Ticket #137 end to end (PRD §8.3, §12, §87): a municipal administrator
 * registers a hostname and is handed the DNS records to create.
 *
 * It runs against the local Postgres through the real route handlers, so the
 * §62 pipeline, the two `org:domain:*` permissions, the tenant predicate, the
 * transaction the audit row shares with its mutation (§84) and the error
 * contract (§85) are all the production ones. Clerk is the one thing faked —
 * there is no Clerk instance in the test environment — the same shape
 * `branding-route.test.ts` uses.
 *
 * That a registered hostname does or does not resolve is asserted through
 * `resolveTenant`, the reader every request goes through (§13), rather than by
 * re-reading the row this test just wrote — which would only prove the insert
 * happened.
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

/** The tags a registration invalidates (ADR-0004), modelled as `branding-route` models them. */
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

/** The one failure this suite injects: an audit row that cannot be written (§84). */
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
const { seed, DEMO_CUSTOM_DOMAIN, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { trustedRequestHeaders } = await import("@/proxy");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { GET, POST } = await import("@/app/api/domains/route");
const { resolveTenant } = await import("@/modules/tenants/resolution");
const { tenantCacheTag } = await import("@/lib/api/tenant-cache");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "5d1c0e2a-7b34-4f18-9a62-1c8e0d4b7a93";

const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";

/**
 * The deployment `resolveTenant` is asked about below — the same shape the
 * route reads out of `serverEnv()`, stated here so the assertions do not depend
 * on the test process's environment (ADR-0002).
 */
const HOSTNAME_CONFIG = {
  platformHostnames: ["localhost:3000"],
  rootDomain: "localhost",
};

const DOMAIN_READER = ["org:domain:read"];
const DOMAIN_REGISTRAR = ["org:domain:read", "org:domain:create"];

/** A government hostname no seeded row holds, and its apex. */
const CUSTOM_HOSTNAME = "mis.sanroque.gov.ph";
const APEX_HOSTNAME = "sanroque.gov.ph";

let sanRoqueId = "";
let exampleCityId = "";

type DomainData = {
  id: string;
  hostname: string;
  domainType: "PLATFORM_SUBDOMAIN" | "CUSTOM_DOMAIN";
  status: "PENDING_VERIFICATION" | "VERIFIED" | "ACTIVE";
  isPrimary: boolean;
  isVerified: boolean;
  isActive: boolean;
  verifiedAt: string | null;
  createdAt: string;
  dnsRecords: { type: string; name: string; value: string; purpose: string }[];
};

type ApiBody = {
  data?: DomainData | DomainData[];
  error?: { code: string; message: string; correlationId: string };
};

function beginRequest(host: string, inbound: Record<string, string> = {}): void {
  const raw = new Headers({
    host,
    "user-agent": "vitest",
    "x-forwarded-for": "203.0.113.7",
    ...inbound,
  });
  const headers = trustedRequestHeaders(
    new NextRequest(`http://${host}/api/domains`, { headers: raw }),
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

/** The URL a read arrives at, carrying ADR-0004's scope key. */
async function readUrl(): Promise<URL> {
  const url = new URL(`http://${request.headers.get("host")}/api/domains`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return url;
}

const read = async () => GET(new Request(await readUrl()));

const register = (body: unknown) =>
  POST(
    new Request(`http://${request.headers.get("host")}/api/domains`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

const bodyOf = async (response: Response) => (await response.json()) as ApiBody;
const oneOf = async (response: Response) => (await bodyOf(response)).data as DomainData;
const listOf = async (response: Response) => (await bodyOf(response)).data as DomainData[];

const domainRows = (municipalityId: string) =>
  db
    .select()
    .from(municipalityDomains)
    .where(eq(municipalityDomains.municipalityId, municipalityId));

const auditRowsFor = (municipalityId: string) =>
  db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.municipalityId, municipalityId))
    .orderBy(auditLogs.createdAt, auditLogs.id);

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
});

/**
 * The structured log, silenced but readable.
 *
 * `logger` writes one JSON line per record through `console.log`
 * (`src/lib/logging/logger.ts`), so spying on it is how a case asserts what
 * reached the log rather than only what reached the caller — which is both
 * halves of #137's ninth criterion.
 */
let logLines: string[] = [];

beforeEach(async () => {
  logLines = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    logLines.push(String(line));
  });

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings} cascade`,
  );
  await seed(db);
  // The seed's custom domain is the browser suite's fixture (#142), not this
  // suite's: every assertion here counts the custom domains *it* registered,
  // starting from a tenant holding only its platform subdomain.
  await db
    .delete(municipalityDomains)
    .where(eq(municipalityDomains.hostname, DEMO_CUSTOM_DOMAIN.hostname));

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

describe("the migration's backfill", () => {
  /**
   * #137's third acceptance criterion. The seed writes what an existing
   * deployment holds: platform subdomains that are verified and active with a
   * null `verified_at`. A backfill that had read that null as "never verified"
   * would have cleared the flag and stopped every tenant resolving — so this
   * asserts the resolution rather than the column.
   */
  it("leaves every seeded platform subdomain resolving its tenant", async () => {
    for (const demo of DEMO_MUNICIPALITIES) {
      const tenant = await resolveTenant(db, demo.domain.hostname!, HOSTNAME_CONFIG);

      expect(tenant.kind).toBe("TENANT");
    }
  });

  it("gives them the status their booleans describe, without rewriting either", async () => {
    const rows = await db.select().from(municipalityDomains);

    expect(rows.length).toBeGreaterThan(0);

    for (const row of rows) {
      expect(row).toMatchObject({
        status: "ACTIVE",
        isVerified: true,
        isActive: true,
        // Untouched: the backfill wrote the new column forward and read
        // nothing back into this one.
        verifiedAt: null,
      });
    }
  });
});

describe("registering a custom domain", () => {
  it("records the claim and answers the DNS records to create (story 2)", async () => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);

    const response = await register({ hostname: CUSTOM_HOSTNAME });
    const data = await oneOf(response);

    expect(response.status).toBe(201);
    expect(data).toMatchObject({
      hostname: CUSTOM_HOSTNAME,
      domainType: "CUSTOM_DOMAIN",
      status: "PENDING_VERIFICATION",
      isVerified: false,
      isActive: false,
      verifiedAt: null,
    });
    // A TXT carrying the token and a CNAME pointing the subdomain at us.
    expect(data.dnsRecords.map((record) => record.type)).toEqual(["TXT", "CNAME"]);
  });

  /**
   * #137's seventh acceptance criterion, and story 11: the whole point of the
   * claim being a claim.
   */
  it("makes the hostname resolve no tenant — the same neutral 404 as an unknown one", async () => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);
    await register({ hostname: CUSTOM_HOSTNAME });

    const claimed = await resolveTenant(db, CUSTOM_HOSTNAME, HOSTNAME_CONFIG);
    const unknown = await resolveTenant(db, "nobody.example.gov.ph", HOSTNAME_CONFIG);

    // The same verdict, down to the reason: the resolution echoes back the
    // hostname it was asked about, which is the one thing that differs and is
    // the caller's own input rather than anything about a row.
    expect(claimed).toEqual({ ...unknown, hostname: CUSTOM_HOSTNAME });
    expect(claimed).toMatchObject({ kind: "NO_TENANT", reason: "UNKNOWN_HOSTNAME" });
  });

  it("mints a token, and never publishes it beside the records that carry it", async () => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);

    const data = await oneOf(await register({ hostname: CUSTOM_HOSTNAME }));
    const [row] = await domainRows(sanRoqueId).then((rows) =>
      rows.filter((candidate) => candidate.hostname === CUSTOM_HOSTNAME),
    );

    expect(row!.verificationToken).toEqual(expect.any(String));
    // The secret reaches the administrator inside the TXT record's value, which
    // is where they need it, and nowhere else on the payload.
    expect(data.dnsRecords.find((record) => record.type === "TXT")!.value).toBe(
      row!.verificationToken,
    );
    expect(JSON.stringify(data)).not.toContain('"verificationToken"');
  });

  it("gives an apex domain an A record where a subdomain gets a CNAME", async () => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);

    const data = await oneOf(await register({ hostname: APEX_HOSTNAME }));

    expect(data.dnsRecords.map((record) => record.type)).toEqual(["TXT", "A"]);
  });

  it("mints a different token for every domain", async () => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);
    await register({ hostname: CUSTOM_HOSTNAME });
    await register({ hostname: APEX_HOSTNAME });

    const tokens = (await domainRows(sanRoqueId))
      .map((row) => row.verificationToken)
      .filter((token): token is string => token !== null);

    expect(new Set(tokens).size).toBe(2);
  });

  it("never makes an unverified claim the tenant's primary hostname", async () => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);

    // Demoted rather than deleted, so the request's own hostname still
    // resolves: the point is that a municipality with *no* primary still does
    // not get one from a hostname that resolves nothing.
    await db
      .update(municipalityDomains)
      .set({ isPrimary: false })
      .where(eq(municipalityDomains.municipalityId, sanRoqueId));

    const data = await oneOf(await register({ hostname: CUSTOM_HOSTNAME }));

    expect(data.isPrimary).toBe(false);
  });
});

describe("registering a hostname under the platform root domain", () => {
  /** #137's second decision and its eighth acceptance criterion. */
  it("stores a verified, active platform subdomain that resolves at once", async () => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);
    // The seeded one holds `sanroque.localhost`; this is a second name for the
    // same tenant, which §12 allows and story 8 requires.
    const response = await register({ hostname: "sanroque-portal.localhost" });
    const data = await oneOf(response);

    expect(response.status).toBe(201);
    expect(data).toMatchObject({
      hostname: "sanroque-portal.localhost",
      domainType: "PLATFORM_SUBDOMAIN",
      status: "ACTIVE",
      isVerified: true,
      isActive: true,
    });

    const tenant = await resolveTenant(db, "sanroque-portal.localhost", HOSTNAME_CONFIG);

    expect(tenant).toMatchObject({ kind: "TENANT", tenant: { municipalityId: sanRoqueId } });
  });

  it("mints no verification token and asks for no DNS records", async () => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);

    const data = await oneOf(await register({ hostname: "sanroque-portal.localhost" }));
    const [row] = (await domainRows(sanRoqueId)).filter(
      (candidate) => candidate.hostname === "sanroque-portal.localhost",
    );

    // A credential minted for a hostname nobody has to prove would be a secret
    // on a row for no reason — the platform already answers for its own zone.
    expect(row!.verificationToken).toBeNull();
    expect(data.dnsRecords).toEqual([]);
  });

  it("keeps the municipality's existing subdomain working (story 8)", async () => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);
    await register({ hostname: "sanroque-portal.localhost" });

    const original = await resolveTenant(db, "sanroque.localhost", HOSTNAME_CONFIG);

    expect(original).toMatchObject({ kind: "TENANT" });
  });
});

describe("a hostname that may not be claimed", () => {
  it.each([
    ["a malformed hostname", "https://sanroque.gov.ph"],
    ["a wildcard", "*.sanroque.gov.ph"],
    ["the platform's own hostname", "localhost:3000"],
    ["a reserved subdomain slug", "admin.localhost"],
  ])("refuses %s, writing nothing", async (_case, hostname) => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);

    const before = await domainRows(sanRoqueId);
    const response = await register({ hostname });

    expect(response.status).toBe(422);
    expect((await bodyOf(response)).error?.code).toBe("VALIDATION_FAILED");
    expect(await domainRows(sanRoqueId)).toHaveLength(before.length);
  });

  /**
   * #137's ninth criterion: "with the reason in the log and not in the
   * response" — both halves, because either one alone is satisfied by a
   * refusal that says nothing to anybody.
   */
  it.each([
    ["a malformed hostname", "https://sanroque.gov.ph", "MALFORMED_HOSTNAME"],
    ["a wildcard", "*.sanroque.gov.ph", "WILDCARD_HOSTNAME"],
    ["the platform's own hostname", "localhost:3000", "PLATFORM_HOSTNAME"],
    ["a reserved subdomain slug", "admin.localhost", "RESERVED_SUBDOMAIN"],
  ])("puts %s's reason in the log and not in the response", async (_case, hostname, reason) => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);

    const body = await bodyOf(await register({ hostname }));

    // In the log, against the request's correlation id, so an operator
    // diagnosing a stuck onboarding can read why (§85, §86, story 16).
    const refusal = logLines.find((line) => line.includes(CORRELATION_ID));

    expect(refusal).toBeDefined();
    expect(JSON.parse(refusal!)).toMatchObject({
      correlationId: CORRELATION_ID,
      refusalReason: reason,
      path: "/api/domains",
      method: "POST",
    });

    // And not in the response: the caller gets the code's own plain-language
    // message and a correlation id to quote, and no rule name at all.
    expect(JSON.stringify(body)).not.toContain(reason);
    expect(body.error?.correlationId).toBe(CORRELATION_ID);
  });

  it("refuses an empty hostname before anything opens a transaction", async () => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);

    expect((await register({ hostname: "   " })).status).toBe(422);
    expect((await register({})).status).toBe(422);
    expect(await auditRowsFor(sanRoqueId)).toEqual([]);
  });
});

describe("a hostname somebody already holds", () => {
  /** #137's tenth criterion, and story 12. */
  it("refuses one this municipality already registered, naming no holder", async () => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);
    await register({ hostname: CUSTOM_HOSTNAME });

    const response = await register({ hostname: CUSTOM_HOSTNAME });

    expect(response.status).toBe(409);
    expect((await bodyOf(response)).error?.code).toBe("CONFLICT");
  });

  it("refuses one another municipality holds, with the identical answer", async () => {
    // Example City registers it first.
    beginRequest(EXAMPLE_CITY_HOST);
    await signIn({
      userId: "user_2other",
      orgId: EXAMPLE_CITY_ORG,
      orgRole: "org:municipal_admin",
      orgPermissions: DOMAIN_REGISTRAR,
    });
    await register({ hostname: CUSTOM_HOSTNAME });

    await signInAtSanRoque(DOMAIN_REGISTRAR);
    const refusedToOther = await register({ hostname: CUSTOM_HOSTNAME });

    // And San Roque's own duplicate, for comparison: the two must be
    // indistinguishable, or the refusal answers "which municipality holds this
    // hostname" (§7.2, §15).
    await register({ hostname: APEX_HOSTNAME });
    const refusedToSelf = await register({ hostname: APEX_HOSTNAME });

    const other = await bodyOf(refusedToOther);
    const self = await bodyOf(refusedToSelf);

    expect(refusedToOther.status).toBe(refusedToSelf.status);
    expect(other.error?.code).toBe(self.error?.code);
    expect(other.error?.message).toBe(self.error?.message);
    expect(JSON.stringify(other)).not.toContain(exampleCityId);
    expect(JSON.stringify(other)).not.toContain("Example");
  });
});

describe("the permissions each route requires (§21.3)", () => {
  it("registers under org:domain:create", async () => {
    await signInAtSanRoque(DOMAIN_READER);

    const response = await register({ hostname: CUSTOM_HOSTNAME });

    expect(response.status).toBe(403);
    expect((await bodyOf(response)).error?.code).toBe("FORBIDDEN");
    expect(await domainRows(sanRoqueId)).toHaveLength(1);
  });

  it("lists under org:domain:read", async () => {
    await signInAtSanRoque(["org:resident:read"]);

    const response = await read();

    expect(response.status).toBe(403);
    expect((await bodyOf(response)).error?.code).toBe("FORBIDDEN");
  });

  it("refuses a barangay-scoped actor even holding the permission", async () => {
    // Where a municipality is served is not a barangay's decision, and a
    // barangay role holds no scope until one is assigned (§56.1) — an absent
    // scope denies rather than widens (CODING_STANDARDS 1.4).
    await signInAtSanRoque(DOMAIN_REGISTRAR, "org:barangay_admin");

    const response = await register({ hostname: CUSTOM_HOSTNAME });

    expect(response.status).toBe(403);
    expect(await auditRowsFor(sanRoqueId)).toEqual([]);
  });
});

describe("the tenant being the hostname's and never the caller's (§14, §80)", () => {
  it("lists only this municipality's own domains", async () => {
    await signInAtSanRoque(DOMAIN_READER);

    const domains = await listOf(await read());

    expect(domains.map((domain) => domain.hostname)).toEqual(["sanroque.localhost"]);
  });

  it("ignores a municipality id in the query string", async () => {
    await signInAtSanRoque(DOMAIN_READER);

    const url = await readUrl();

    url.searchParams.set("municipalityId", exampleCityId);

    const domains = (await bodyOf(await GET(new Request(url)))).data as DomainData[];

    expect(domains.map((domain) => domain.hostname)).toEqual(["sanroque.localhost"]);
  });

  it("registers against the hostname's tenant, never the id in the body", async () => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);

    await register({ municipalityId: exampleCityId, hostname: CUSTOM_HOSTNAME });

    expect((await domainRows(sanRoqueId)).map((row) => row.hostname)).toContain(
      CUSTOM_HOSTNAME,
    );
    expect((await domainRows(exampleCityId)).map((row) => row.hostname)).not.toContain(
      CUSTOM_HOSTNAME,
    );
  });

  it("ignores a municipality id a client sent under one of our own headers", async () => {
    // `src/proxy.ts` deletes an inbound copy of anything we set ourselves
    // (§80, CODING_STANDARDS 2.2); this is that path exercised end to end.
    beginRequest(SAN_ROQUE_HOST, { "x-mics-municipality-id": exampleCityId });
    await signIn({
      userId: "user_2admin",
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:municipal_admin",
      orgPermissions: DOMAIN_REGISTRAR,
    });

    await register({ hostname: CUSTOM_HOSTNAME });

    expect((await domainRows(exampleCityId)).map((row) => row.hostname)).not.toContain(
      CUSTOM_HOSTNAME,
    );
  });

  it("is refused on another tenant's hostname, disclosing nothing about it", async () => {
    beginRequest(EXAMPLE_CITY_HOST);
    await signIn({
      userId: "user_2admin",
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:municipal_admin",
      orgPermissions: DOMAIN_REGISTRAR,
    });

    const refused = await register({ hostname: CUSTOM_HOSTNAME });

    // The same answer a hostname that names no municipality at all gets
    // (§15, CODING_STANDARDS 7.2).
    beginRequest("nowhere.localhost:3000");
    await signIn({ userId: "user_2admin", orgId: SAN_ROQUE_ORG, orgRole: "org:municipal_admin" });

    const unknown = await register({ hostname: CUSTOM_HOSTNAME });

    expect(refused.status).toBe(404);
    expect(await refused.text()).toBe(await unknown.text());
    expect((await domainRows(exampleCityId)).map((row) => row.hostname)).not.toContain(
      CUSTOM_HOSTNAME,
    );
  });
});

describe("the audit entry a registration writes (story 15)", () => {
  it.each([
    ["a custom domain", CUSTOM_HOSTNAME, "CUSTOM_DOMAIN"],
    ["a platform subdomain", "sanroque-portal.localhost", "PLATFORM_SUBDOMAIN"],
  ])("names the actor and the hostname for %s", async (_case, hostname, domainType) => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);

    await register({ hostname });

    const event = (await auditRowsFor(sanRoqueId)).at(-1);

    expect(event).toMatchObject({
      entityType: "municipality_domain",
      action: "municipality_domain.registered",
      municipalityId: sanRoqueId,
      // The mirror row's own id, which is what §46 records as the actor: the
      // Clerk user id is the second system's name for them (§16.2, #59).
      actorId: expect.any(String),
      actorRole: "org:municipal_admin",
      correlationId: CORRELATION_ID,
      ipAddress: "203.0.113.7",
      userAgent: "vitest",
    });
    expect(event!.newValues).toMatchObject({ hostname, domainType });
  });

  it("keeps the verification token out of the trail", async () => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);
    await register({ hostname: CUSTOM_HOSTNAME });

    const event = (await auditRowsFor(sanRoqueId)).at(-1);
    const [row] = (await domainRows(sanRoqueId)).filter(
      (candidate) => candidate.hostname === CUSTOM_HOSTNAME,
    );

    // The trail is readable by every `org:audit:read` holder in the tenant
    // (§46); a credential does not belong in it.
    expect(JSON.stringify(event)).not.toContain(row!.verificationToken);
  });

  it("rolls the domain row back when its audit row cannot be written (§84)", async () => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);
    audit.failure = new Error("the audit row could not be written");

    const response = await register({ hostname: CUSTOM_HOSTNAME });

    expect(response.status).toBe(500);
    // Neither half survived: there is no hostname claimed with no record of
    // who claimed it.
    expect((await domainRows(sanRoqueId)).map((row) => row.hostname)).not.toContain(
      CUSTOM_HOSTNAME,
    );
    expect(await auditRowsFor(sanRoqueId)).toEqual([]);
  });
});

describe("what a registration invalidates (ADR-0004)", () => {
  it("flushes the tenant's cached reads once the write has committed", async () => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);

    await register({ hostname: CUSTOM_HOSTNAME });

    expect(cache.revalidated).toContain(tenantCacheTag(sanRoqueId));
  });

  it("invalidates nothing when the registration was refused", async () => {
    await signInAtSanRoque(DOMAIN_READER);

    await register({ hostname: CUSTOM_HOSTNAME });

    expect(cache.revalidated).toEqual([]);
  });

  it("invalidates nothing when the transaction rolled back", async () => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);
    audit.failure = new Error("the audit row could not be written");

    await register({ hostname: CUSTOM_HOSTNAME });

    expect(cache.revalidated).toEqual([]);
  });

  it("never invalidates another municipality's reads", async () => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);

    await register({ hostname: CUSTOM_HOSTNAME });

    expect(cache.revalidated.every((tag) => tag.includes(sanRoqueId))).toBe(true);
  });
});

describe("reading the tenant's domains back (story 3)", () => {
  it("returns the instructions built from the stored token", async () => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);
    await register({ hostname: CUSTOM_HOSTNAME });

    const listed = (await listOf(await read())).find(
      (domain) => domain.hostname === CUSTOM_HOSTNAME,
    );
    const [row] = (await domainRows(sanRoqueId)).filter(
      (candidate) => candidate.hostname === CUSTOM_HOSTNAME,
    );

    expect(listed!.dnsRecords.find((record) => record.type === "TXT")!.value).toBe(
      row!.verificationToken,
    );
  });

  it("puts the primary hostname first", async () => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);
    await register({ hostname: CUSTOM_HOSTNAME });

    const domains = await listOf(await read());

    expect(domains[0]).toMatchObject({ hostname: "sanroque.localhost", isPrimary: true });
  });

  it("reports a pending domain as pending, with nothing checked yet", async () => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);
    await register({ hostname: CUSTOM_HOSTNAME });

    const listed = (await listOf(await read())).find(
      (domain) => domain.hostname === CUSTOM_HOSTNAME,
    );

    expect(listed).toMatchObject({
      status: "PENDING_VERIFICATION",
      isVerified: false,
      isActive: false,
      verifiedAt: null,
      // #138 put these on the wire, because #138 is what writes into them: a
      // registration has been checked by nobody, so both are null and say so.
      verificationCheckedAt: null,
      verificationFailureReason: null,
      // #140 put this one on the wire, on the same principle and at the moment
      // the principle was satisfied: the give-up state stayed off it while
      // nothing could write one, and the scheduled re-check now can. Null here
      // is a real answer rather than a placeholder — nobody has given up on a
      // domain registered a moment ago (see `DomainPayload`).
      verificationGivenUpAt: null,
    });
    // Present, not merely null: `toMatchObject` would pass for an absent key,
    // and what changed in #140 is that the field exists at all.
    expect(listed).toHaveProperty("verificationGivenUpAt");
  });
});
