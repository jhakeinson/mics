import { NextRequest } from "next/server";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  auditLogs,
  DOMAIN_STATUS_BOOLEANS,
  municipalities,
  municipalityDomains,
  systemSettings,
  users,
} from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

/**
 * Ticket #141's removal, end to end (PRD §12, §87): a municipality retires an
 * address, and the row and its audit trail are retained.
 *
 * At the route handler seam, against the local Postgres, through the real
 * handlers — so the §62 pipeline, `org:domain:remove`, the tenant predicate,
 * the transaction the audit row shares with its write (§84) and the error
 * contract (§85) are the production ones. One thing is faked and it is the
 * boundary: #141's half of the provider, mocked at `selectDomainReleaser` so
 * what is replaced is the *selection* — which leaves `vercelDomainReleaser`
 * unreachable from this file by construction.
 *
 * **Two assertions are the point of this file rather than its coverage.**
 *
 * - Criterion 8's *ordering*. The releaser this file injects reads the row
 *   while it is being called, so "the hostname stops resolving before the
 *   provider is asked" is an executable fact rather than a claim about the
 *   order of two statements. It asks `resolveTenant` — the reader every request
 *   goes through (§13) — rather than reading the columns.
 * - Criterion 9's tolerance. A provider that refuses, and one that cannot be
 *   reached, both leave the row deactivated and the removal successful.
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

/**
 * **The provider boundary's release half**, and the whole reason #139 and #141
 * insist there is exactly one place either call is made.
 *
 * Mocked at `selectDomainReleaser` rather than at the Vercel client, so what is
 * replaced is the *selection* — the seam the route actually holds. `observed`
 * is what proves criterion 8's ordering: the stub is handed a reader, so each
 * case can record what the database said about the hostname **at the moment the
 * provider was called**, which is the only way to tell "deactivate then call"
 * from "call then deactivate" without asserting on statement order.
 */
const provider = vi.hoisted(() => ({
  outcome: { kind: "RELEASED" } as Record<string, unknown>,
  hostnames: [] as string[],
  configuration: null as Record<string, unknown> | null,
  /** Filled by the stub, from a read taken inside the provider call. */
  resolvedDuringCall: [] as unknown[],
  /**
   * Hostnames the *registering* half was asked about. Separate from
   * `hostnames`, because the one case that needs it is asking whether a removed
   * domain can be handed back to the host — and "the releaser was not called
   * again" is not an answer to that.
   */
  registered: [] as string[],
  observe: null as null | (() => Promise<unknown>),
  /**
   * When set, the **real** `selectDomainReleaser` answers instead of the stub,
   * so a request runs against whatever releaser this environment genuinely
   * selects — which is how "a credentialless deployment takes the no-op path"
   * is proven at the route handler seam rather than asserted of a stub.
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
      if (provider.passthrough) {
        return actual.selectDomainRegistrar(configuration, logger);
      }

      return async (hostname: string) => {
        provider.registered.push(hostname);

        return { kind: "REGISTERED" as const };
      };
    },
    selectDomainReleaser: (
      configuration: Parameters<typeof actual.selectDomainReleaser>[0],
      logger: Parameters<typeof actual.selectDomainReleaser>[1],
    ) => {
      provider.configuration = configuration as unknown as Record<string, unknown>;

      if (provider.passthrough) {
        return actual.selectDomainReleaser(configuration, logger);
      }

      return async (hostname: string) => {
        provider.hostnames.push(hostname);

        if (provider.observe !== null) {
          provider.resolvedDuringCall.push(await provider.observe());
        }

        return provider.outcome;
      };
    },
  };
});

const { db, closeClient, transactionalDb } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { trustedRequestHeaders } = await import("@/proxy");
const { DELETE: REMOVE } = await import("@/app/api/domains/[id]/route");
const { POST: REGISTER } = await import("@/app/api/domains/route");
const { POST: VERIFY } = await import("@/app/api/domains/[id]/verify/route");
const { POST: PROMOTE } = await import("@/app/api/domains/[id]/primary/route");
const { GET: LIST } = await import("@/app/api/domains/route");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { resolveTenant } = await import("@/modules/tenants/resolution");
const { tenantCacheTag } = await import("@/lib/api/tenant-cache");
const { MUNICIPALITY_DOMAIN_REMOVED, MUNICIPALITY_DOMAIN_ENTITY_TYPE } = await import(
  "@/modules/domains"
);
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "1d5c9a20-4b31-4c77-9f2e-73a0c8e51b64";

const SAN_ROQUE_ORG = "org_2sanroque";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const SAN_ROQUE_SUBDOMAIN = "sanroque.localhost";
const CUSTOM_HOSTNAME = "mis.sanroque.gov.ph";

const HOSTNAME_CONFIG = {
  platformHostnames: ["localhost:3000"],
  rootDomain: "localhost",
};

/** §21.3's grants a remover holds, and the one that decides this route. */
const DOMAIN_REMOVER = ["org:domain:read", "org:domain:update", "org:domain:remove"];

let sanRoqueId = "";
let exampleCityId = "";

type DomainData = {
  id: string;
  hostname: string;
  isPrimary: boolean;
  isVerified: boolean;
  isActive: boolean;
  status: string;
  removedAt: string | null;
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

async function signInAtSanRoque(orgPermissions: string[] = DOMAIN_REMOVER): Promise<void> {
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

const remove = (id: string) =>
  REMOVE(
    new Request(`http://${request.headers.get("host")}/api/domains/${id}`, {
      method: "DELETE",
    }),
    { params: Promise.resolve({ id }) } as RouteContext<"/api/domains/[id]">,
  );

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

const promote = (id: string) =>
  PROMOTE(
    new Request(`http://${request.headers.get("host")}/api/domains/${id}/primary`, {
      method: "POST",
    }),
    { params: Promise.resolve({ id }) } as RouteContext<"/api/domains/[id]/primary">,
  );

async function readUrl(): Promise<URL> {
  const url = new URL(`http://${request.headers.get("host")}/api/domains`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return url;
}

const list = async () =>
  ((await (await LIST(new Request(await readUrl()))).json()) as { data: DomainData[] }).data;

const bodyOf = async (response: Response) => (await response.json()) as ApiBody;

const rowById = async (id: string) => {
  const [row] = await db
    .select()
    .from(municipalityDomains)
    .where(eq(municipalityDomains.id, id));

  return row!;
};

const rowByHostname = async (hostname: string) => {
  const [row] = await db
    .select()
    .from(municipalityDomains)
    .where(eq(municipalityDomains.hostname, hostname));

  return row!;
};

/** The mirror row for the signed-in Clerk user, which is what an entry names. */
const actorRowId = async () => {
  const [row] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.clerkUserId, "user_2admin"));

  return row!.id;
};

const auditRowsFor = (entityId: string) =>
  db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.entityId, entityId))
    .orderBy(auditLogs.createdAt, auditLogs.id);

/**
 * An active, verified custom domain for San Roque, inserted rather than driven
 * through registration, verification and activation.
 *
 * This file is about what removal does; reaching the serving state through two
 * boundaries it has nothing to say about would make every case below depend on
 * them. The columns are exactly the ones `DOMAIN_STATUS_BOOLEANS.ACTIVE` names,
 * so the row is the one an activation produces.
 */
async function serving(hostname = CUSTOM_HOSTNAME): Promise<string> {
  const [row] = await db
    .insert(municipalityDomains)
    .values({
      municipalityId: sanRoqueId,
      hostname,
      domainType: "CUSTOM_DOMAIN",
      status: "ACTIVE",
      isVerified: true,
      isActive: true,
      verifiedAt: new Date(),
      verificationToken: "mics-verify-0123456789abcdef",
    })
    .returning();

  return row!.id;
}

/** A registered claim that never proved anything (#137's first write). */
async function claimed(hostname = CUSTOM_HOSTNAME): Promise<string> {
  const [row] = await db
    .insert(municipalityDomains)
    .values({
      municipalityId: sanRoqueId,
      hostname,
      domainType: "CUSTOM_DOMAIN",
      status: "PENDING_VERIFICATION",
      isVerified: false,
      isActive: false,
      verificationToken: "mics-verify-fedcba9876543210",
    })
    .returning();

  return row!.id;
}

/** The structured log, silenced but readable — criterion 9's half of the proof. */
let logLines: string[] = [];

const logRecords = (): Record<string, unknown>[] =>
  logLines.map((line) => JSON.parse(line) as Record<string, unknown>);

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
});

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
  provider.outcome = { kind: "RELEASED" };
  provider.hostnames = [];
  provider.configuration = null;
  provider.resolvedDuringCall = [];
  provider.registered = [];
  provider.observe = null;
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

describe("a removed domain stops resolving, before the provider is called (criterion 8)", () => {
  it("answers the same neutral nothing an unknown hostname does", async () => {
    await signInAtSanRoque();
    const id = await serving();

    const before = await resolveTenant(db, CUSTOM_HOSTNAME, HOSTNAME_CONFIG);

    expect(before).toMatchObject({ kind: "TENANT", tenant: { municipalityId: sanRoqueId } });

    const response = await remove(id);

    expect(response.status).toBe(200);

    const after = await resolveTenant(db, CUSTOM_HOSTNAME, HOSTNAME_CONFIG);
    const unknown = await resolveTenant(db, "never.registered.example", HOSTNAME_CONFIG);

    // The *same* answer, not merely a failing one: which of the two a visitor
    // met would otherwise say whether the address had ever existed (§15,
    // CODING_STANDARDS 7.2). Compared without the `hostname` each carries,
    // which is the caller's own input echoed back rather than anything we know.
    const withoutHostname = (resolution: unknown) => {
      const { hostname, ...rest } = resolution as Record<string, unknown>;

      return { ...rest, echoed: hostname };
    };

    expect(withoutHostname(after)).toEqual({
      ...withoutHostname(unknown),
      echoed: CUSTOM_HOSTNAME,
    });
    expect(after).toMatchObject({ kind: "NO_TENANT", reason: "UNKNOWN_HOSTNAME" });
  });

  /**
   * The ordering, as an executable fact. The releaser reads the resolver while
   * it is being called; what it finds is what a visitor would have found at
   * that moment.
   */
  it("has already committed the deactivation when the provider is asked", async () => {
    await signInAtSanRoque();
    const id = await serving();

    provider.observe = () => resolveTenant(db, CUSTOM_HOSTNAME, HOSTNAME_CONFIG);

    await remove(id);

    expect(provider.hostnames).toEqual([CUSTOM_HOSTNAME]);
    expect(provider.resolvedDuringCall).toEqual([
      { kind: "NO_TENANT", reason: "UNKNOWN_HOSTNAME", hostname: CUSTOM_HOSTNAME },
    ]);
  });

  /** Nothing redirects: a removed hostname is not a forwarding address. */
  it("leaves the municipality's platform subdomain resolving (criterion 11)", async () => {
    await signInAtSanRoque();
    const id = await serving();

    // The removed one is the *primary*, which is the case criterion 11 names.
    await promote(id);
    expect((await rowById(id)).isPrimary).toBe(true);

    await remove(id);

    expect(await resolveTenant(db, SAN_ROQUE_SUBDOMAIN, HOSTNAME_CONFIG)).toMatchObject({
      kind: "TENANT",
      tenant: { municipalityId: sanRoqueId, hostname: SAN_ROQUE_SUBDOMAIN },
    });
  });

  /**
   * And the flag does not go with it. A deactivated row still holding
   * `is_primary` would make `tenantOrigin` compose the tenant's canonical URL
   * from a hostname that deliberately no longer resolves.
   */
  it("clears the primary flag rather than leaving it on a dark hostname", async () => {
    await signInAtSanRoque();
    const id = await serving();

    await promote(id);
    await remove(id);

    expect(await rowById(id)).toMatchObject({ isPrimary: false, isActive: false });
    // Zero primaries is legal; nothing is promoted on the municipality's
    // behalf, because that is the administrator's act (story 6).
    expect((await rowByHostname(SAN_ROQUE_SUBDOMAIN)).isPrimary).toBe(false);
  });
});

describe("the provider is asked to release it, and may fail (criterion 9)", () => {
  it("asks the provider for the hostname that was removed", async () => {
    await signInAtSanRoque();

    await remove(await serving());

    expect(provider.hostnames).toEqual([CUSTOM_HOSTNAME]);
  });

  it.each([
    ["refused", { kind: "NOT_RELEASED", detail: "The project is currently being transferred" }],
    ["unreachable", { kind: "NOT_RELEASED", detail: "TimeoutError: the request timed out" }],
  ])("succeeds and leaves the row deactivated when the provider is %s", async (_, outcome) => {
    await signInAtSanRoque();
    const id = await serving();

    provider.outcome = outcome;

    const response = await remove(id);

    // The municipality asked for the address to go, and it has gone. A third
    // party's state is not something they are blocked by or told about.
    expect(response.status).toBe(200);
    expect((await bodyOf(response)).data).toMatchObject({
      isActive: false,
      isPrimary: false,
      removedAt: expect.any(String),
    });
    expect(await rowById(id)).toMatchObject({ isActive: false });
    expect(await resolveTenant(db, CUSTOM_HOSTNAME, HOSTNAME_CONFIG)).toMatchObject({
      kind: "NO_TENANT",
    });
  });

  /** Story 16: the operator reads the reconciliation they have to perform. */
  it("logs the failure at error, with the hostname and nothing secret", async () => {
    await signInAtSanRoque();

    provider.outcome = { kind: "NOT_RELEASED", detail: "403 forbidden" };

    await remove(await serving());

    expect(logRecords()).toContainEqual(
      expect.objectContaining({
        level: "error",
        message: "Domain removed, but the hosting provider still holds it",
        hostname: CUSTOM_HOSTNAME,
        municipalityId: sanRoqueId,
        errorCategory: "provider",
        remediation: "Detach the hostname from the hosting project by hand",
      }),
    );
    expect(JSON.stringify(logRecords())).not.toContain("403 forbidden");
  });

  /**
   * Criterion 9's other half, and #139's third decision read for a removal: a
   * deployment with no credentials takes the no-op path rather than refusing.
   * `passthrough` makes the *real* selection run, so this is a statement about
   * which releaser a credentialless deployment gets rather than about a stub.
   */
  it("removes the domain where no provider is configured at all", async () => {
    await signInAtSanRoque();
    provider.passthrough = true;

    const response = await remove(await serving());

    expect(response.status).toBe(200);
    expect(provider.configuration).toMatchObject({ apiToken: undefined, projectId: undefined });
    expect(logRecords()).toContainEqual(
      expect.objectContaining({
        level: "warn",
        message: "Removing a domain without releasing it from a provider",
        hostname: CUSTOM_HOSTNAME,
        reason: "No provider credentials are configured outside production",
      }),
    );
  });
});

describe("the row and its history are retained (criterion 10)", () => {
  it("keeps the row readable, marked removed rather than deleted", async () => {
    await signInAtSanRoque();
    const id = await serving();

    await remove(id);

    expect(await rowById(id)).toMatchObject({
      hostname: CUSTOM_HOSTNAME,
      isActive: false,
      isPrimary: false,
      // Proven, deliberately no longer serving. No fourth status: `removed_at`
      // is what says the municipality decided this rather than the host.
      status: "VERIFIED",
      isVerified: true,
    });
    expect((await rowById(id)).removedAt).toBeInstanceOf(Date);
  });

  it("returns an unproven claim to PENDING_VERIFICATION rather than inventing a state", async () => {
    await signInAtSanRoque();
    const id = await claimed();

    await remove(id);

    expect(await rowById(id)).toMatchObject({
      status: "PENDING_VERIFICATION",
      isVerified: false,
      isActive: false,
    });
  });

  it("keeps the audit history, which is what a hostname's entries are named by", async () => {
    await signInAtSanRoque();
    const id = await serving();

    await promote(id);
    await remove(id);

    const entries = await auditRowsFor(id);

    // Both of this ticket's entries survive the removal, and the row they are
    // resolved to a hostname through survives with them.
    expect(entries.map((entry) => entry.action)).toEqual([
      "municipality_domain.made_primary",
      MUNICIPALITY_DOMAIN_REMOVED,
    ]);
  });

  /** Criterion 12: an entry naming the actor and the hostname. */
  it("writes one entry for the removal, naming the actor and the domain", async () => {
    await signInAtSanRoque();
    const id = await serving();

    await remove(id);

    const entries = await auditRowsFor(id);

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      municipalityId: sanRoqueId,
      entityType: MUNICIPALITY_DOMAIN_ENTITY_TYPE,
      // The hostname is named by `entity_id`, which `subjects.ts` resolves
      // against the row this removal deliberately did not delete.
      entityId: id,
      actorId: await actorRowId(),
      actorRole: "org:municipal_admin",
      action: MUNICIPALITY_DOMAIN_REMOVED,
    });
    expect(entries[0]!.changedFields).toEqual(
      expect.arrayContaining(["isActive", "removedAt"]),
    );
  });

  it("still lists the removed domain to its own municipality", async () => {
    await signInAtSanRoque();
    const id = await serving();

    await remove(id);

    const domains = await list();

    expect(domains.find((domain) => domain.id === id)).toMatchObject({
      hostname: CUSTOM_HOSTNAME,
      isActive: false,
      removedAt: expect.any(String),
    });
  });
});

describe("what a removal refuses", () => {
  it("refuses a caller without `org:domain:remove` (criterion 1)", async () => {
    // Holding every *other* domain grant, so what is proven is the separation
    // rather than the absence of authorization altogether.
    await signInAtSanRoque([
      "org:domain:read",
      "org:domain:create",
      "org:domain:verify",
      "org:domain:update",
    ]);
    const id = await serving();

    const response = await remove(id);

    expect(response.status).toBe(403);
    expect(await rowById(id)).toMatchObject({ isActive: true, removedAt: null });
    // And the provider was never asked about a hostname nobody was allowed to
    // remove.
    expect(provider.hostnames).toEqual([]);
  });

  /**
   * A platform subdomain is the address §21.4 gave the municipality and the one
   * criterion 11 requires still resolving. A tenant-side control that could take
   * it down would be a municipality able to make itself unreachable.
   */
  it("refuses the municipality's own platform subdomain", async () => {
    await signInAtSanRoque();
    const subdomain = await rowByHostname(SAN_ROQUE_SUBDOMAIN);

    const response = await remove(subdomain.id);

    expect(response.status).toBe(404);
    expect(await resolveTenant(db, SAN_ROQUE_SUBDOMAIN, HOSTNAME_CONFIG)).toMatchObject({
      kind: "TENANT",
    });
    expect(provider.hostnames).toEqual([]);
  });

  it("refuses another municipality's domain as the same neutral 404", async () => {
    await signInAtSanRoque();
    const [theirs] = await db
      .select({ id: municipalityDomains.id })
      .from(municipalityDomains)
      .where(eq(municipalityDomains.municipalityId, exampleCityId));

    const response = await remove(theirs!.id);

    expect(response.status).toBe(404);
    expect((await bodyOf(response)).error?.code).toBe("NOT_FOUND");
    expect((await rowById(theirs!.id)).isActive).toBe(true);
  });

  /** A second removal is not a second audit entry and not a second release. */
  it("refuses a domain that is already removed, writing and calling nothing", async () => {
    await signInAtSanRoque();
    const id = await serving();

    await remove(id);
    const first = await rowById(id);

    provider.hostnames = [];

    const response = await remove(id);

    expect(response.status).toBe(404);
    expect(provider.hostnames).toEqual([]);
    // The timestamp is not re-stamped: the address went when it went.
    expect((await rowById(id)).removedAt).toEqual(first.removedAt);
    expect(await auditRowsFor(id)).toHaveLength(1);
  });
});

/**
 * A retired address leaves §87's lifecycle and does not come back.
 *
 * The hazard is not obvious and was found in review. A removed *verified*
 * domain is `(verified, not serving)` — indistinguishable, by the two booleans
 * alone, from a domain the host refused — so a verify arriving from a stale
 * screen would fall straight through to #139's activator and offer the hostname
 * back to the host that this removal had just detached it from. The write would
 * then match nothing, which is not the protection it looks like: the call would
 * already have been made, and `activation_attempted_at` would never advance, so
 * nothing would throttle the next press either.
 *
 * `removed_at IS NULL` is therefore in `findTenantCustomDomain` — the read the
 * whole lifecycle starts from — and in `activateVerifiedDomain`'s own guard,
 * which is #140's entry point and takes a row it did not read itself.
 */
describe("a removed domain is not put back by a later verify", () => {
  it("refuses the verify and never asks the provider about it again", async () => {
    await signInAtSanRoque([...DOMAIN_REMOVER, "org:domain:verify"]);
    const id = await serving();

    await remove(id);
    provider.hostnames = [];

    const response = await verify(id);

    expect(response.status).toBe(404);
    // Nothing reached the host: not the releaser, and — the point of the case —
    // not the **registrar**, which is what would have put the hostname back.
    expect(provider.registered).toEqual([]);
    expect(provider.hostnames).toEqual([]);
    expect(await rowById(id)).toMatchObject({
      isActive: false,
      activationAttemptedAt: null,
      verificationCheckedAt: null,
    });
    expect(await resolveTenant(db, CUSTOM_HOSTNAME, HOSTNAME_CONFIG)).toMatchObject({
      kind: "NO_TENANT",
    });
  });
});

/**
 * The status a removal writes is derived from the row's own proof, and the read
 * it is derived from is taken **inside** the transaction under `FOR UPDATE`.
 *
 * Also found in review. A verification committing between a pre-transaction
 * read and the write would leave `is_verified` true — the removal does not
 * touch that column — under a status computed from `false`, which is
 * `PENDING_VERIFICATION` on a `(verified, not serving)` row: the one
 * disagreement `DOMAIN_STATUS_BOOLEANS` exists to make impossible.
 */
describe("the status and the booleans beneath it describe one moment", () => {
  it.each([
    ["a proven domain", true, "VERIFIED"],
    ["an unproven claim", false, "PENDING_VERIFICATION"],
  ])("agrees for %s", async (_, isVerified, status) => {
    await signInAtSanRoque();
    const id = isVerified ? await serving() : await claimed();

    await remove(id);

    const row = await rowById(id);

    expect(row).toMatchObject({ status, isVerified, isActive: false });
    // The agreement itself, asserted of the row rather than of the constant:
    // `tests/unit/domain-status-agreement.test.ts` lists both of these pairs
    // under #141, and this is the write producing them.
    expect(DOMAIN_STATUS_BOOLEANS[row.status]).toEqual({
      isVerified: row.isVerified,
      isActive: row.isActive,
    });
  });
});

/**
 * **A known limitation, pinned so it is not rediscovered from a support ticket
 * — not a desired behaviour (#143).**
 *
 * Removal retains the row (criterion 10) and `municipality_domains.hostname` is
 * `UNIQUE` across the whole table (§12, §60), so a municipality that retires an
 * address by mistake cannot claim it again: they meet the same deliberately
 * holder-less `CONFLICT` they would meet if another tenant held it. #141
 * decided none of this and no criterion asks for it — the ticket's "freed for
 * re-registration" is about the provider — and #143 is where reviving a
 * municipality's own removed row is designed.
 *
 * **Implementing that revival means deliberately changing this test**, and the
 * two things that look like alternatives are not. Loosening `UNIQUE(hostname)`
 * trades the phase's central guarantee for an ergonomics problem, and
 * special-casing the refusal for a self-owned removed row makes the refusal
 * branch on who holds a hostname, which is the disclosure it exists to prevent.
 */
describe("a removed hostname cannot be re-registered — known limitation (#143)", () => {
  it("refuses the municipality's own retired address, saying no more than that", async () => {
    await signInAtSanRoque([...DOMAIN_REMOVER, "org:domain:create"]);
    const id = await serving();

    await remove(id);

    const response = await register(CUSTOM_HOSTNAME);

    expect(response.status).toBe(409);
    // Holder-less, as it is for a hostname another municipality holds: the
    // message does not say that this tenant is the one in the way, because a
    // refusal that told them would be a refusal that tells anybody.
    expect((await bodyOf(response)).error?.code).toBe("CONFLICT");
    // And the retired row is untouched by the attempt.
    expect(await rowById(id)).toMatchObject({ isActive: false });
    expect((await rowById(id)).removedAt).toBeInstanceOf(Date);
  });
});

describe("the cache", () => {
  it("flushes the tenant's cached reads, after the transaction", async () => {
    await signInAtSanRoque();

    await remove(await serving());

    expect(cache.revalidated).toContain(tenantCacheTag(sanRoqueId));
  });
});
