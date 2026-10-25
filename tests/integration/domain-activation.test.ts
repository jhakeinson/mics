import { NextRequest } from "next/server";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  auditLogs,
  municipalities,
  municipalityBranding,
  municipalityDomains,
  systemSettings,
  users,
} from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

/**
 * Ticket #139 end to end (PRD §8.3, §12, §87): the moment a domain is proven it
 * is registered with the host, becomes active, and **starts serving its
 * municipality**.
 *
 * At the route handler seam, against the local Postgres, through the real
 * handlers — so the §62 pipeline, `org:domain:verify`, the tenant predicate,
 * the transaction the audit row shares with its write (§84) and the error
 * contract (§85) are all the production ones. Two things are faked and they are
 * the two boundaries: the DNS lookup (#138's) and the provider (#139's). Both
 * count their calls, which is how "a retry activates the domain without a
 * second DNS lookup" is asserted at all (criterion 6) and how the activation
 * floor is proven by the provider *not* being called.
 *
 * **The resolver assertions are the point of this file, not its coverage.**
 * Whether a hostname serves a tenant is asked of `resolveTenant` — the reader
 * every request goes through (§13) — rather than of the row the handler just
 * wrote, which would only prove an update happened. Criterion 4 is the
 * comparison against the platform subdomain: same municipality, same branding,
 * from the same lookup.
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

/** #138's DNS boundary, driven so a domain can be proven without a zone. */
const dns = vi.hoisted(() => ({
  answer: { kind: "NO_DOMAIN" } as Record<string, unknown>,
  names: [] as string[],
}));

vi.mock("@/modules/domains/dns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/domains/dns")>();

  return {
    ...actual,
    resolveTxtRecords: async (name: string) => {
      dns.names.push(name);

      return dns.answer;
    },
  };
});

/**
 * **The provider boundary**, and the whole reason #139 insists there is exactly
 * one.
 *
 * Mocked at `selectDomainRegistrar` rather than at the Vercel client, so what is
 * replaced is the *selection* — which is the seam the route actually holds, and
 * which leaves `vercelDomainRegistrar` unreachable from this file by
 * construction. `configuration` is captured so the cases below can assert what
 * the route decided the environment was, and `hostnames` is what criterion 6's
 * retry floor is proven with: an attempt that answered from the stored result
 * left it untouched.
 */
const provider = vi.hoisted(() => ({
  outcome: { kind: "REGISTERED" } as Record<string, unknown>,
  hostnames: [] as string[],
  configuration: null as Record<string, unknown> | null,
  /** When set, the selection itself refuses — production with no credentials. */
  refusal: null as Error | null,
  /**
   * When set, the **real** `selectDomainRegistrar` answers instead of the stub
   * below, so a request runs against whatever provider this environment
   * genuinely selects. Criterion 10 asks for the no-op provider at the route
   * handler seam, and a stub standing where the selection is cannot prove which
   * provider a credentialless deployment gets — only that a test injected one.
   */
  passthrough: false,
}));

vi.mock("@/modules/domains/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/domains/provider")>();

  return {
    ...actual,
    selectDomainRegistrar: (
      configuration: Parameters<typeof actual.selectDomainRegistrar>[0],
      logger: Parameters<typeof actual.selectDomainRegistrar>[1],
    ) => {
      provider.configuration = configuration as unknown as Record<string, unknown>;

      if (provider.passthrough) {
        return actual.selectDomainRegistrar(configuration, logger);
      }

      return async (hostname: string) => {
        provider.hostnames.push(hostname);

        if (provider.refusal !== null) {
          throw provider.refusal;
        }

        return provider.outcome;
      };
    },
  };
});

const { db, closeClient, transactionalDb } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { trustedRequestHeaders } = await import("@/proxy");
const { GET: LIST, POST: REGISTER } = await import("@/app/api/domains/route");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { POST: VERIFY } = await import("@/app/api/domains/[id]/verify/route");
const { resolveTenant } = await import("@/modules/tenants/resolution");
const { tenantCacheTag } = await import("@/lib/api/tenant-cache");
const { MINIMUM_ACTIVATION_INTERVAL_MS } = await import("@/modules/domains");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "8c4e1f60-2a77-4b19-8f03-6de2b5c1a940";

const SAN_ROQUE_ORG = "org_2sanroque";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";

const HOSTNAME_CONFIG = {
  platformHostnames: ["localhost:3000"],
  rootDomain: "localhost",
};

const DOMAIN_VERIFIER = ["org:domain:read", "org:domain:create", "org:domain:verify"];

const CUSTOM_HOSTNAME = "mis.sanroque.gov.ph";

let sanRoqueId = "";
let exampleCityId = "";

type DomainData = {
  id: string;
  hostname: string;
  domainType: "PLATFORM_SUBDOMAIN" | "CUSTOM_DOMAIN";
  status: "PENDING_VERIFICATION" | "VERIFIED" | "ACTIVE";
  isVerified: boolean;
  isActive: boolean;
  verificationFailureReason: string | null;
  activationAttemptedAt: string | null;
  activationFailureReason: string | null;
  activationFailureDetail: string | null;
  activationRequiredRecords: { type: string; name: string; value: string; purpose: string }[];
  dnsRecords: { type: string; name: string; value: string; purpose: string }[];
};

type ApiBody = {
  data?: DomainData;
  error?: { code: string; message: string; correlationId: string };
};

function beginRequest(host: string): void {
  const raw = new Headers({
    host,
    "user-agent": "vitest",
    "x-forwarded-for": "203.0.113.7",
  });
  const headers = trustedRequestHeaders(
    new NextRequest(`http://${host}/api/domains`, { headers: raw }),
  );

  headers.set(CORRELATION_HEADER, CORRELATION_ID);

  request.scope = {};
  request.headers = headers;
}

async function signInAtSanRoque(orgPermissions: string[] = DOMAIN_VERIFIER): Promise<void> {
  beginRequest(SAN_ROQUE_HOST);
  clerk.session = {
    userId: "user_2admin",
    orgId: SAN_ROQUE_ORG,
    orgRole: "org:municipal_admin",
    orgPermissions,
  };

  await mirrorMembership(db, {
    municipalityId: sanRoqueId,
    clerkOrgId: SAN_ROQUE_ORG,
    clerkUserId: "user_2admin",
    role: "org:municipal_admin",
  });
}

const register = (hostname: string) =>
  REGISTER(
    new Request(`http://${request.headers.get("host")}/api/domains`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hostname }),
    }),
  );

const verify = (id: string) =>
  VERIFY(
    new Request(`http://${request.headers.get("host")}/api/domains/${id}/verify`, {
      method: "POST",
    }),
    { params: Promise.resolve({ id }) } as RouteContext<"/api/domains/[id]/verify">,
  );

/** The URL a read arrives at, carrying ADR-0004's scope key. */
async function readUrl(): Promise<URL> {
  const url = new URL(`http://${request.headers.get("host")}/api/domains`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return url;
}

const list = async () => LIST(new Request(await readUrl()));

const bodyOf = async (response: Response) => (await response.json()) as ApiBody;
const oneOf = async (response: Response) => (await bodyOf(response)).data as DomainData;

const rowById = async (id: string) => {
  const [row] = await db.select().from(municipalityDomains).where(eq(municipalityDomains.id, id));

  return row!;
};

const auditRowsFor = (municipalityId: string) =>
  db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.municipalityId, municipalityId))
    .orderBy(auditLogs.createdAt, auditLogs.id);

/** The TXT answer a correctly-configured zone gives. */
const published = (...values: string[]) => ({ kind: "RECORDS", values });

/**
 * A registered custom domain whose DNS proof passes — the state every case here
 * starts from.
 *
 * Registered and verified through the real handlers rather than inserted, so
 * the row this acts on is one #137 and #138's own code wrote, token included.
 * The provider is what each case then varies.
 */
async function provenDomain(hostname = CUSTOM_HOSTNAME): Promise<string> {
  const created = await oneOf(await register(hostname));
  const row = await rowById(created.id);

  dns.answer = published(row.verificationToken!);

  return created.id;
}

beforeAll(async () => {
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
});

/** The structured log, silenced but readable — criterion 3's half of the proof. */
let logLines: string[] = [];

const logRecords = (): Record<string, unknown>[] =>
  logLines.map((line) => JSON.parse(line) as Record<string, unknown>);

beforeEach(async () => {
  logLines = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    logLines.push(String(line));
  });

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings} cascade`,
  );
  await seed(db);

  clerk.session = { userId: null, orgId: undefined, orgRole: undefined, orgPermissions: undefined };
  clerk.publicMetadata = {};
  clerk.memberships = [];
  cache.revalidated = [];
  dns.answer = { kind: "NO_DOMAIN" };
  dns.names = [];
  provider.outcome = { kind: "REGISTERED" };
  provider.hostnames = [];
  provider.configuration = null;
  provider.refusal = null;
  provider.passthrough = false;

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
      [exampleCityId, "org_2examplecity"],
    ].map(([id, clerkOrgId]) =>
      db.update(municipalities).set({ clerkOrgId }).where(eq(municipalities.id, id!)),
    ),
  );
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

describe("a verified domain becomes active and starts serving (criterion 4)", () => {
  it("registers the hostname with the host and turns it on in the same request", async () => {
    await signInAtSanRoque();
    const id = await provenDomain();

    const data = await oneOf(await verify(id));

    expect(provider.hostnames).toEqual([CUSTOM_HOSTNAME]);
    expect(data).toMatchObject({
      status: "ACTIVE",
      isVerified: true,
      // Both columns the resolver reads, together and in one request.
      isActive: true,
      activationFailureReason: null,
    });
  });

  /**
   * **The ticket's central rule.** Asked of `resolveTenant`, before and after,
   * rather than of the row — a hostname that 404s and a hostname that is the
   * tenant are two answers from the reader every request goes through (§13).
   */
  it("resolves no tenant before activation and the municipality after it", async () => {
    await signInAtSanRoque();
    const id = await provenDomain();

    const before = await resolveTenant(db, CUSTOM_HOSTNAME, HOSTNAME_CONFIG);

    expect(before).toMatchObject({ kind: "NO_TENANT", reason: "UNKNOWN_HOSTNAME" });

    await verify(id);

    const after = await resolveTenant(db, CUSTOM_HOSTNAME, HOSTNAME_CONFIG);

    expect(after).toMatchObject({
      kind: "TENANT",
      tenant: { municipalityId: sanRoqueId, hostname: CUSTOM_HOSTNAME },
    });
  });

  /**
   * Criterion 4's "branding, sign-in and tenant-scoped data identical to the
   * platform subdomain".
   *
   * One assertion covers all three, because all three are decided by what
   * `resolveTenant` returns: the municipality the request is scoped to, the
   * Clerk organization its session is reconciled against (§20), and the branding
   * the layout renders (§64.1) come from the same lookup. Everything but the
   * hostname the tenant was *found* by must be identical — so the comparison is
   * the whole tenant with that one field set aside, which is stronger than
   * listing the fields that matter and cannot go stale when §19 gains a column.
   */
  it("serves the same tenant and the same branding as the platform subdomain", async () => {
    await signInAtSanRoque();
    // Branding, so "identical branding" is a comparison of something rather
    // than of two nulls.
    await db
      .insert(municipalityBranding)
      .values({
        municipalityId: sanRoqueId,
        appName: "San Roque Resident Portal",
        primaryColor: "#0f4c81",
        headerText: "Serbisyong totoo",
      })
      .onConflictDoUpdate({
        target: municipalityBranding.municipalityId,
        set: {
          appName: "San Roque Resident Portal",
          primaryColor: "#0f4c81",
          headerText: "Serbisyong totoo",
        },
      });

    const id = await provenDomain();

    await verify(id);

    const custom = await resolveTenant(db, CUSTOM_HOSTNAME, HOSTNAME_CONFIG);
    const subdomain = await resolveTenant(db, SAN_ROQUE_HOST, HOSTNAME_CONFIG);

    expect(custom).toMatchObject({ kind: "TENANT" });
    expect(subdomain).toMatchObject({ kind: "TENANT" });

    const { hostname: customHostname, ...customTenant } = (
      custom as { tenant: Record<string, unknown> }
    ).tenant;
    const { hostname: subdomainHostname, ...subdomainTenant } = (
      subdomain as { tenant: Record<string, unknown> }
    ).tenant;

    expect(customTenant).toEqual(subdomainTenant);
    expect(customTenant.branding).toMatchObject({
      appName: "San Roque Resident Portal",
      primaryColor: "#0f4c81",
      headerText: "Serbisyong totoo",
    });
    // The two hostnames are the one thing that differs, and each is its own.
    expect(customHostname).toBe(CUSTOM_HOSTNAME);
    expect(subdomainHostname).toBe("sanroque.localhost");
  });

  /** Criterion 5: the platform subdomain keeps resolving, unchanged. */
  it("leaves the platform subdomain resolving exactly as it did", async () => {
    await signInAtSanRoque();
    const before = await resolveTenant(db, SAN_ROQUE_HOST, HOSTNAME_CONFIG);
    const id = await provenDomain();

    await verify(id);

    expect(await resolveTenant(db, SAN_ROQUE_HOST, HOSTNAME_CONFIG)).toEqual(before);
  });

  /** Criterion 8. */
  it("writes an audit entry naming the actor and the columns that moved", async () => {
    await signInAtSanRoque();
    const id = await provenDomain();

    await verify(id);

    const entries = await auditRowsFor(sanRoqueId);
    const activation = entries.filter(
      (entry) => entry.action === "municipality_domain.activated",
    );

    const [actor] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.clerkUserId, "user_2admin"));

    expect(activation).toHaveLength(1);
    expect(activation[0]).toMatchObject({
      entityType: "municipality_domain",
      entityId: id,
      // The mirror's own id for the signed-in administrator (§16.3), which is
      // what the trail names — an entry nobody can be traced through is not an
      // audit entry.
      actorId: actor!.id,
      correlationId: CORRELATION_ID,
    });
    // The column tenant resolution reads second is what changed, and the trail
    // says so — an auditor's question is "when did this start serving".
    expect(activation[0]!.changedFields).toContain("isActive");
    expect(activation[0]!.newValues).toMatchObject({ isActive: true, status: "ACTIVE" });
  });

  it("flushes the tenant's cached reads once the row is serving", async () => {
    await signInAtSanRoque();
    const id = await provenDomain();

    await verify(id);

    expect(cache.revalidated).toContain(tenantCacheTag(sanRoqueId));
  });
});

describe("the provider could not be reached (criterion 6)", () => {
  beforeEach(() => {
    provider.outcome = { kind: "UNAVAILABLE", detail: "TimeoutError: signal timed out" };
  });

  it("leaves the domain verified, dark, and carrying the reason", async () => {
    await signInAtSanRoque();
    const id = await provenDomain();

    const data = await oneOf(await verify(id));

    expect(data).toMatchObject({
      status: "VERIFIED",
      isVerified: true,
      isActive: false,
      activationFailureReason: "PROVIDER_UNAVAILABLE",
      // The DNS proof stands: this is not a verification failure, and telling
      // the administrator it was would send them to re-read a correct record.
      verificationFailureReason: null,
    });
    expect(data.activationAttemptedAt).toEqual(expect.any(String));
    expect(await resolveTenant(db, CUSTOM_HOSTNAME, HOSTNAME_CONFIG)).toMatchObject({
      kind: "NO_TENANT",
    });
  });

  /**
   * An outage's detail names *our* failure to reach a third party and stays in
   * the log (CODING_STANDARDS 7.1). The administrator is told which of the
   * three outcomes it was and nothing about our socket.
   */
  it("keeps the outage's detail out of the payload and in the log", async () => {
    await signInAtSanRoque();
    const id = await provenDomain();

    const data = await oneOf(await verify(id));

    expect(data.activationFailureDetail).toBeNull();
    expect(data.activationRequiredRecords).toEqual([]);
    expect(logRecords()).toContainEqual(
      expect.objectContaining({
        level: "error",
        message: "Domain activation could not be performed",
        detail: "TimeoutError: signal timed out",
        hostname: CUSTOM_HOSTNAME,
      }),
    );
  });

  /**
   * **Criterion 6's second half**, and the reason `activateVerifiedDomain` is a
   * named function rather than a branch inside the verify: the retry reaches
   * the provider call alone.
   *
   * The clock is moved past the activation floor rather than the floor being
   * waived — `MINIMUM_ACTIVATION_INTERVAL_MS` is #138's number, and an
   * administrator pressing twice in a second must not drive Vercel twice. What
   * criterion 6 asks for is that the retry needs no second DNS lookup, and
   * `dns.names` is the proof: one entry, from the check that proved it.
   */
  it("retries the provider alone and activates, with no second DNS lookup", async () => {
    await signInAtSanRoque();
    const id = await provenDomain();

    await verify(id);

    expect(dns.names).toEqual([`_vercel.${CUSTOM_HOSTNAME}`]);
    expect(provider.hostnames).toEqual([CUSTOM_HOSTNAME]);

    // The host comes back, and the next caller asks again.
    provider.outcome = { kind: "REGISTERED" };
    vi.setSystemTime(new Date(Date.now() + MINIMUM_ACTIVATION_INTERVAL_MS + 1_000));

    try {
      const data = await oneOf(await verify(id));

      expect(data).toMatchObject({
        status: "ACTIVE",
        isActive: true,
        activationFailureReason: null,
      });
      // The whole point: the provider was asked twice and DNS once. The proof
      // was already stored and still true, so nothing re-proved it.
      expect(provider.hostnames).toEqual([CUSTOM_HOSTNAME, CUSTOM_HOSTNAME]);
      expect(dns.names).toEqual([`_vercel.${CUSTOM_HOSTNAME}`]);
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * And the floor itself: a second press inside the minute answers from the
   * stored result and asks nobody. Asserted by the boundary not being called,
   * which is only possible because there is exactly one of it.
   */
  it("asks the provider nothing again inside the minimum interval", async () => {
    await signInAtSanRoque();
    const id = await provenDomain();

    await verify(id);
    provider.outcome = { kind: "REGISTERED" };

    const data = await oneOf(await verify(id));

    expect(provider.hostnames).toEqual([CUSTOM_HOSTNAME]);
    expect(data).toMatchObject({ status: "VERIFIED", isActive: false });
  });

  /**
   * An outage does not retract an instruction.
   *
   * The provider rejected first and named a record to publish; the host is then
   * unreachable. The reason becomes the outage — that is the current state — but
   * the record the administrator is midway through publishing must survive it:
   * not reaching the host says nothing about what the host demands, and blanking
   * the list would leave their screen showing a failure with nothing to do about
   * it. Only an answer supersedes an answer.
   */
  it("keeps a record the provider demanded when a later attempt cannot reach it", async () => {
    provider.outcome = {
      kind: "REJECTED",
      reason: "OWNED_ELSEWHERE",
      detail: "Another account already holds this domain",
      records: [
        {
          type: "TXT",
          name: "_vercel",
          value: "vc-domain-verify=portal.example.gov.ph,abc123",
          purpose: "Proves the domain may be served here.",
        },
      ],
    };

    await signInAtSanRoque();
    const id = await provenDomain();

    const rejected = await oneOf(await verify(id));

    expect(rejected.activationRequiredRecords).toHaveLength(1);

    // The host goes away, and the next caller past the floor finds nothing.
    provider.outcome = { kind: "UNAVAILABLE", detail: "TimeoutError: signal timed out" };
    vi.setSystemTime(new Date(Date.now() + MINIMUM_ACTIVATION_INTERVAL_MS + 1_000));

    try {
      const outage = await oneOf(await verify(id));

      expect(outage.activationFailureReason).toBe("PROVIDER_UNAVAILABLE");
      // Ours, and not shown: an outage's detail names our own failure to reach a
      // third party (CODING_STANDARDS 7.1).
      expect(outage.activationFailureDetail).toBeNull();
      // Theirs, and still outstanding.
      expect(outage.activationRequiredRecords).toEqual(rejected.activationRequiredRecords);
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes the failure to the trail as its own action, not a verification failure", async () => {
    await signInAtSanRoque();
    const id = await provenDomain();

    await verify(id);

    const actions = (await auditRowsFor(sanRoqueId)).map((entry) => entry.action);

    expect(actions).toContain("municipality_domain.activation_failed");
    expect(actions).toContain("municipality_domain.verified");
    expect(actions).not.toContain("municipality_domain.verification_failed");
  });
});

describe("the provider answered and refused (criterion 7)", () => {
  /**
   * A demand for the host's own record: another account holds the domain, so
   * Vercel wants its `_vercel` challenge published before it will serve it.
   */
  it("records a demand for the host's own record, with the record to publish", async () => {
    provider.outcome = {
      kind: "REJECTED",
      reason: "OWNED_ELSEWHERE",
      detail: "Domain is already in use by another Vercel account",
      records: [
        {
          type: "TXT",
          name: "_vercel.mis",
          value: "vc-domain-verify=mis.sanroque.gov.ph,9f8e7d6c",
          purpose: "Add it alongside the existing _vercel value — do not replace it.",
        },
      ],
    };

    await signInAtSanRoque();
    const id = await provenDomain();

    const data = await oneOf(await verify(id));

    expect(data).toMatchObject({
      status: "VERIFIED",
      isVerified: true,
      isActive: false,
      activationFailureReason: "OWNED_ELSEWHERE",
      // The provider's own words, which is what makes this actionable rather
      // than a code the administrator has to ring us about.
      activationFailureDetail: "Domain is already in use by another Vercel account",
    });
    expect(data.activationRequiredRecords).toEqual([
      expect.objectContaining({ type: "TXT", value: "vc-domain-verify=mis.sanroque.gov.ph,9f8e7d6c" }),
    ]);
  });

  /** Misconfigured DNS: a different state, and a different record to create. */
  it("records misconfigured DNS as its own reason, distinct from the demand", async () => {
    provider.outcome = {
      kind: "REJECTED",
      reason: "MISCONFIGURED_DNS",
      detail: "The hostname does not resolve to the hosting provider yet.",
      records: [
        {
          type: "CNAME",
          name: "mis",
          value: "d1d4fc829fe7bc7c.vercel-dns-017.com",
          purpose: "Points the hostname at the hosting provider so it can serve it.",
        },
      ],
    };

    await signInAtSanRoque();
    const id = await provenDomain();

    const data = await oneOf(await verify(id));

    expect(data.activationFailureReason).toBe("MISCONFIGURED_DNS");
    expect(data.activationRequiredRecords).toEqual([
      expect.objectContaining({ type: "CNAME", name: "mis" }),
    ]);
    // And still not #138's "your DNS is wrong": our TXT proof passed, which is
    // a statement about `_vercel.<hostname>`, and this is a statement about the
    // record at the hostname itself. Three states, all distinguishable.
    expect(data.verificationFailureReason).toBeNull();
    expect(data.isVerified).toBe(true);
  });

  it("logs a rejection at warn — the municipality's to fix, not ours", async () => {
    provider.outcome = {
      kind: "REJECTED",
      reason: "PROVIDER_REFUSED",
      detail: "You don't have access to the domain you are adding",
      records: [],
    };

    await signInAtSanRoque();
    const id = await provenDomain();

    await verify(id);

    expect(logRecords()).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: "The hosting provider refused to serve a verified domain",
        reason: "PROVIDER_REFUSED",
        hostname: CUSTOM_HOSTNAME,
      }),
    );
  });
});

describe("the no-op provider (criteria 2 and 3)", () => {
  /**
   * The environment this suite runs in has no credentials and is not
   * production, which is exactly the shape `.github/workflows/e2e.yml` runs in
   * (#142). Asserted against what the *route* handed the selection, so a change
   * that started reading `NODE_ENV` — `production` for every `next start`,
   * including that workflow's — fails here.
   */
  it("is selected from the environment the route reads, which is not production", async () => {
    await signInAtSanRoque();
    const id = await provenDomain();

    await verify(id);

    expect(provider.configuration).toMatchObject({
      isProduction: false,
      apiToken: undefined,
      projectId: undefined,
    });
  });

  /**
   * The no-op itself, unmocked: it activates the row and logs that nobody was
   * called. Driven through `selectDomainRegistrar`'s real implementation rather
   * than the stub above, because criterion 3 is a statement about what that
   * function *chooses*, not about what a test injected.
   */
  it("activates the row and logs that no provider call was made", async () => {
    const { noOpDomainRegistrar, selectDomainRegistrar } = await vi.importActual<
      typeof import("@/modules/domains/provider")
    >("@/modules/domains/provider");

    const lines: { message: string; fields: Record<string, unknown> }[] = [];
    const registrar = selectDomainRegistrar(
      { isProduction: false, apiToken: undefined, projectId: undefined, teamId: undefined },
      { warn: (message, fields) => lines.push({ message, fields }) },
    );

    expect(await registrar(CUSTOM_HOSTNAME)).toEqual({ kind: "REGISTERED" });
    expect(lines).toEqual([
      {
        message: "Activating a domain without registering it with a provider",
        fields: expect.objectContaining({ hostname: CUSTOM_HOSTNAME }),
      },
    ]);

    // And it is the same function, rather than a lookalike the selection built:
    // criterion 3 is about which provider a credentialless deployment gets.
    expect(await noOpDomainRegistrar({ warn: () => {} })(CUSTOM_HOSTNAME)).toEqual({
      kind: "REGISTERED",
    });
  });

  /**
   * Criterion 2. Production with no credentials is a broken deployment rather
   * than an outcome of an activation, so it is loud: nothing is activated, the
   * caller gets §85's generic answer with a correlation id, and the reason is in
   * the log for the operator.
   */
  it("fails loudly in production with no credentials, and activates nothing", async () => {
    const { selectDomainRegistrar } = await vi.importActual<
      typeof import("@/modules/domains/provider")
    >("@/modules/domains/provider");

    const registrar = selectDomainRegistrar(
      { isProduction: true, apiToken: undefined, projectId: undefined, teamId: undefined },
      { warn: () => {} },
    );

    // Not `UNAVAILABLE`: that is "ask again later", and a missing credential is
    // not retryable. Nothing about this may look like an intermittent host.
    await expect(registrar(CUSTOM_HOSTNAME)).rejects.toThrow();
  });

  /**
   * **Criterion 3 at the route handler seam**, which criterion 10 asks for by
   * name.
   *
   * The two cases above prove what `selectDomainRegistrar` *chooses* by calling
   * it directly; this one lets the real selection answer a real request, with
   * the environment the suite actually runs in — no credentials, not production,
   * which is `.github/workflows/e2e.yml`'s shape too (#142). Nothing is
   * injected, so what activates the row is the no-op provider itself.
   *
   * This is the case that would catch a route that stopped consulting the
   * selection, or a selection that started refusing without credentials outside
   * production — neither of which a stub standing in the seam can see.
   */
  it("activates the row through a request, and says nobody was called", async () => {
    provider.passthrough = true;

    await signInAtSanRoque();
    const id = await provenDomain();

    const data = await oneOf(await verify(id));

    // The hostname is the tenant, reached through the provider this deployment
    // genuinely has rather than one the test handed it.
    expect(data).toMatchObject({ isVerified: true, isActive: true, status: "ACTIVE" });
    expect(await resolveTenant(db, CUSTOM_HOSTNAME, HOSTNAME_CONFIG)).toMatchObject({
      kind: "TENANT",
      tenant: { municipalityId: sanRoqueId, hostname: CUSTOM_HOSTNAME },
    });

    // And it said so. A hostname that went live without the host being told is
    // correct here and serious anywhere else, so the line is at `warn`.
    expect(logRecords()).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: "Activating a domain without registering it with a provider",
        hostname: CUSTOM_HOSTNAME,
        reason: "No provider credentials are configured outside production",
      }),
    );
  });

  /**
   * Criterion 2's other half, at the route rather than at the function: what a
   * request *does* when the boundary refuses.
   *
   * The refusal injected is the real one — taken from
   * `selectDomainRegistrar({ isProduction: true })` rather than written here —
   * so this case cannot keep passing against an error the production path
   * stopped throwing. `VERCEL_ENV` cannot be driven through the route directly:
   * `serverEnv()` memoizes its parse on first read, and this suite has already
   * read it.
   */
  it("leaves the domain verified and dark when the boundary refuses", async () => {
    const { selectDomainRegistrar } = await vi.importActual<
      typeof import("@/modules/domains/provider")
    >("@/modules/domains/provider");
    const production = selectDomainRegistrar(
      { isProduction: true, apiToken: undefined, projectId: undefined, teamId: undefined },
      { warn: () => {} },
    );

    provider.refusal = await production(CUSTOM_HOSTNAME).then(
      () => new Error("the production boundary did not refuse"),
      (cause: Error) => cause,
    );

    await signInAtSanRoque();
    const id = await provenDomain();

    const response = await verify(id);

    expect(response.status).toBe(500);

    // The DNS proof committed before any provider call was made, so it stands —
    // and the hostname serves nobody, which is the half of criterion 2 that
    // matters.
    const row = await rowById(id);

    expect(row).toMatchObject({ isVerified: true, isActive: false, status: "VERIFIED" });
    expect(await resolveTenant(db, CUSTOM_HOSTNAME, HOSTNAME_CONFIG)).toMatchObject({
      kind: "NO_TENANT",
    });

    // The proof committed before the refusal travelled, so the row *moved* —
    // and the tenant's cached reads have to be flushed on the way out even
    // though the request is answering §85's 500. Without this the next screen
    // shows a domain still pending against a database that has it verified.
    expect(cache.revalidated).toContain(tenantCacheTag(sanRoqueId));
  });
});

describe("only custom domains take part (criterion 9)", () => {
  /**
   * Stronger than #138's version of the same rule: a platform subdomain row is
   * not read, written **or re-registered** by this path. The provider having
   * been asked nothing is the half that is #139's.
   */
  it("never reads, writes or registers the municipality's platform subdomain", async () => {
    await signInAtSanRoque();

    const [subdomain] = await db
      .select()
      .from(municipalityDomains)
      .where(eq(municipalityDomains.domainType, "PLATFORM_SUBDOMAIN"))
      .limit(1);

    const before = await rowById(subdomain!.id);
    const response = await verify(subdomain!.id);

    // The same neutral refusal an id belonging to nobody gets (§15, §79).
    expect(response.status).toBe(404);
    expect((await bodyOf(response)).error?.code).toBe("NOT_FOUND");
    expect(provider.hostnames).toEqual([]);
    expect(await rowById(subdomain!.id)).toEqual(before);
  });

  /**
   * And the same rule as a property of the exported function rather than of the
   * route that calls it — #140 hands `activateVerifiedDomain` rows it selected
   * itself, so "the provider is never asked about a platform subdomain" has to
   * hold for a caller that did not go through `findTenantCustomDomain`.
   */
  it("asks the provider nothing for a row that is not a verified custom domain", async () => {
    const { activateVerifiedDomain } = await import("@/modules/domains");

    await signInAtSanRoque();

    const [subdomain] = await db
      .select()
      .from(municipalityDomains)
      .where(eq(municipalityDomains.domainType, "PLATFORM_SUBDOMAIN"))
      .limit(1);

    const context = {
      municipalityId: sanRoqueId,
      actorId: "irrelevant",
      actorRole: "org:municipal_admin",
      correlationId: CORRELATION_ID,
      ipAddress: null,
      userAgent: null,
    } as Parameters<typeof activateVerifiedDomain>[0];

    const asked: string[] = [];
    const given = {
      ...subdomain!,
      activationRequiredRecords: null,
    } as Parameters<typeof activateVerifiedDomain>[2];

    const result = await activateVerifiedDomain(context, db, given, {
      register: async (hostname) => {
        asked.push(hostname);

        return { kind: "REGISTERED" };
      },
    });

    expect(asked).toEqual([]);
    // Returned by reference, which is `DomainActivator`'s "wrote nothing"
    // signal — an activator that rebuilt the row would flush the whole tenant.
    expect(result).toBe(given);
  });

  /** And an activation of one municipality's domain touches no other tenant's. */
  it("activates only the row it was asked about", async () => {
    await signInAtSanRoque();
    const id = await provenDomain();

    await verify(id);

    const others = await db
      .select()
      .from(municipalityDomains)
      .where(eq(municipalityDomains.municipalityId, exampleCityId));

    expect(others.every((row) => row.activationAttemptedAt === null)).toBe(true);
    expect(provider.hostnames).toEqual([CUSTOM_HOSTNAME]);
  });
});

describe("what the administrator's screen is handed", () => {
  it("carries the host's answer on the list as well as on the verify", async () => {
    provider.outcome = {
      kind: "REJECTED",
      reason: "OWNED_ELSEWHERE",
      detail: "Domain is already in use by another Vercel account",
      records: [
        {
          type: "TXT",
          name: "_vercel.mis",
          value: "vc-domain-verify=mis.sanroque.gov.ph,9f8e7d6c",
          purpose: "Add it alongside the existing _vercel value — do not replace it.",
        },
      ],
    };

    await signInAtSanRoque();
    const id = await provenDomain();

    await verify(id);

    const listed = ((await (await list()).json()) as { data: DomainData[] }).data;
    const custom = listed.find((domain) => domain.id === id)!;

    expect(custom).toMatchObject({
      activationFailureReason: "OWNED_ELSEWHERE",
      activationFailureDetail: "Domain is already in use by another Vercel account",
    });
    expect(custom.activationRequiredRecords).toHaveLength(1);
    // The platform subdomain has nothing to say about a host it never reached.
    const subdomain = listed.find((domain) => domain.domainType === "PLATFORM_SUBDOMAIN")!;

    expect(subdomain).toMatchObject({
      activationAttemptedAt: null,
      activationFailureReason: null,
      activationRequiredRecords: [],
    });
  });
});
