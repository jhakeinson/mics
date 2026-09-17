import { NextRequest } from "next/server";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  auditLogs,
  municipalities,
  municipalityDomains,
  systemSettings,
  users,
} from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

/**
 * Ticket #141's promotion, end to end (PRD §12): a municipality with more than
 * one address decides which one is theirs.
 *
 * At the route handler seam, against the local Postgres, through the real
 * handlers — so the §62 pipeline, `org:domain:update`, the tenant predicate,
 * the transaction the audit row shares with its write (§84) and the error
 * contract (§85) are the production ones. Nothing is faked but Clerk's session
 * and the cache, because a promotion calls no third party at all.
 *
 * **The resolver assertions are the point of this file rather than its
 * coverage.** Criterion 7 — a demoted platform subdomain keeps resolving, and
 * nothing redirects away from it — is asked of `resolveTenant`, the reader
 * every request goes through (§13), before and after the promotion. Asking the
 * row would only prove a column moved.
 *
 * The integration project runs `node-postgres` over a direct endpoint precisely
 * so transactions are assertable (`createClient`, and AGENTS.md's first trap),
 * which is what makes criteria 2 and 3 provable here: a promotion that fails
 * part-way leaves the previous primary in place, and two promotions racing
 * leave exactly one.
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
 * The audit writer, drivable into failing — criterion 2's "a failure part-way
 * leaves the previous primary in place".
 *
 * It is the right place to inject the failure rather than a convenient one: the
 * audit write is the last statement inside the promotion's transaction, so a
 * throw from it is the latest possible moment at which both the demotion and
 * the promotion have already been issued. If anything rolls back, everything
 * must.
 */
const audit = vi.hoisted(() => ({ failWith: null as Error | null }));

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
const { POST: PROMOTE } = await import("@/app/api/domains/[id]/primary/route");
const { GET: LIST } = await import("@/app/api/domains/route");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { resolveTenant } = await import("@/modules/tenants/resolution");
const { tenantCacheTag } = await import("@/lib/api/tenant-cache");
const { MUNICIPALITY_DOMAIN_MADE_PRIMARY, MUNICIPALITY_DOMAIN_ENTITY_TYPE } = await import(
  "@/modules/domains"
);
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "1d5c9a20-4b31-4c77-9f2e-73a0c8e51b64";

const SAN_ROQUE_ORG = "org_2sanroque";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const SAN_ROQUE_SUBDOMAIN = "sanroque.localhost";
const CUSTOM_HOSTNAME = "mis.sanroque.gov.ph";
const SECOND_HOSTNAME = "www.sanroque.gov.ph";

const HOSTNAME_CONFIG = {
  platformHostnames: ["localhost:3000"],
  rootDomain: "localhost",
};

/** §21.3's four grants a promoter holds, and the one that decides this route. */
const DOMAIN_PROMOTER = ["org:domain:read", "org:domain:update"];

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

async function signInAtSanRoque(orgPermissions: string[] = DOMAIN_PROMOTER): Promise<void> {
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

const rowByHostname = async (hostname: string) => {
  const [row] = await db
    .select()
    .from(municipalityDomains)
    .where(eq(municipalityDomains.hostname, hostname));

  return row!;
};

const primaryHostnamesOf = async (municipalityId: string) =>
  (
    await db
      .select({ hostname: municipalityDomains.hostname })
      .from(municipalityDomains)
      .where(
        and(
          eq(municipalityDomains.municipalityId, municipalityId),
          eq(municipalityDomains.isPrimary, true),
        ),
      )
  ).map((row) => row.hostname);

/** The mirror row for the signed-in Clerk user, which is what an entry names. */
const actorRowId = async () => {
  const [row] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.clerkUserId, "user_2admin"));

  return row!.id;
};

const promotionAudit = () =>
  db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.action, MUNICIPALITY_DOMAIN_MADE_PRIMARY))
    .orderBy(auditLogs.createdAt, auditLogs.id);

/**
 * An active, verified custom domain for San Roque, inserted rather than driven
 * through registration and verification.
 *
 * Deliberately inserted here where #139's own suite drives the handlers: this
 * file is about what `is_primary` does, and reaching that state through a DNS
 * proof and a provider call would make every case depend on two boundaries it
 * has nothing to say about. The columns written are exactly the ones
 * `DOMAIN_STATUS_BOOLEANS.ACTIVE` names, so the row is the one an activation
 * produces.
 */
async function serving(hostname: string): Promise<string> {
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

/** A registered claim: proven by nobody, serving nothing (#137's first write). */
async function claimed(hostname: string): Promise<string> {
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
  cache.revalidated = [];
  audit.failWith = null;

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

describe("promoting a domain demotes the one that held it (criterion 2)", () => {
  it("moves the flag in one transaction, leaving exactly one primary", async () => {
    await signInAtSanRoque();
    // The seeded platform subdomain is San Roque's primary to begin with.
    expect(await primaryHostnamesOf(sanRoqueId)).toEqual([SAN_ROQUE_SUBDOMAIN]);

    const custom = await serving(CUSTOM_HOSTNAME);
    const response = await promote(custom);

    expect(response.status).toBe(200);
    expect((await bodyOf(response)).data).toMatchObject({
      hostname: CUSTOM_HOSTNAME,
      isPrimary: true,
    });
    expect(await primaryHostnamesOf(sanRoqueId)).toEqual([CUSTOM_HOSTNAME]);
  });

  /**
   * Criterion 2's second half, and the reason the whole operation is inside one
   * transaction rather than two statements run in order. The audit write throws
   * at the latest possible moment — both updates have been issued — and what
   * the database is left holding is the state before either.
   */
  it("leaves the previous primary in place when the transaction fails part-way", async () => {
    await signInAtSanRoque();
    const custom = await serving(CUSTOM_HOSTNAME);

    audit.failWith = new Error("the audit row could not be written");

    const response = await promote(custom);

    expect(response.status).toBe(500);
    // Not "no primary", which is what a demotion committing alone would leave
    // — and which would be the tenant briefly having no canonical URL.
    expect(await primaryHostnamesOf(sanRoqueId)).toEqual([SAN_ROQUE_SUBDOMAIN]);
    expect((await rowByHostname(CUSTOM_HOSTNAME)).isPrimary).toBe(false);
  });

  /**
   * Criterion 3. Both requests read the same incumbent, both demote it, and
   * both try to take the slot it vacated; the partial unique index decides
   * which one survives. It is the backstop rather than the mechanism — a
   * promotion running alone never trips it — and what it must never do is let
   * both through.
   */
  it("leaves exactly one primary after two promotions race", async () => {
    await signInAtSanRoque();
    const first = await serving(CUSTOM_HOSTNAME);
    const second = await serving(SECOND_HOSTNAME);

    const responses = await Promise.all([promote(first), promote(second)]);
    const statuses = responses.map((response) => response.status).sort();

    // One of them may lose the race and be told so; neither may be a 500.
    expect(statuses.every((status) => status === 200 || status === 409)).toBe(true);
    expect(await primaryHostnamesOf(sanRoqueId)).toHaveLength(1);
  });

  /** Promoting the domain that is already primary is not an error. */
  it("is a no-op when the nominee already holds the flag", async () => {
    await signInAtSanRoque();
    const custom = await serving(CUSTOM_HOSTNAME);

    await promote(custom);
    const response = await promote(custom);

    expect(response.status).toBe(200);
    // Never through a moment with no primary: the demotion excludes the
    // nominee, so the second press does not take the flag off and put it back.
    expect(await primaryHostnamesOf(sanRoqueId)).toEqual([CUSTOM_HOSTNAME]);
  });

  /**
   * The state removal leaves — no primary at all — and the way back out of it.
   * `promoteDomainToPrimary` reads through `findTenantDomain` rather than
   * `findTenantCustomDomain` for exactly this: if the one hostname a
   * municipality is certain to still have could not be nominated, a
   * municipality that removed its primary would never have one again.
   */
  it("can nominate the platform subdomain, which is how a municipality recovers", async () => {
    await signInAtSanRoque();
    await promote(await serving(CUSTOM_HOSTNAME));
    expect(await primaryHostnamesOf(sanRoqueId)).toEqual([CUSTOM_HOSTNAME]);

    const subdomain = await rowByHostname(SAN_ROQUE_SUBDOMAIN);
    const response = await promote(subdomain.id);

    expect(response.status).toBe(200);
    expect(await primaryHostnamesOf(sanRoqueId)).toEqual([SAN_ROQUE_SUBDOMAIN]);
  });
});

describe("only a verified, serving domain may be nominated (criterion 4)", () => {
  it("refuses an unverified claim, and says no more than that", async () => {
    await signInAtSanRoque();
    const claim = await claimed(CUSTOM_HOSTNAME);

    const response = await promote(claim);

    expect(response.status).toBe(404);
    // The same neutral refusal an id belonging to nobody gets: which of the
    // four reasons applies is not something a caller is told (§15,
    // CODING_STANDARDS 7.2).
    expect((await bodyOf(response)).error?.code).toBe("NOT_FOUND");
    expect(await primaryHostnamesOf(sanRoqueId)).toEqual([SAN_ROQUE_SUBDOMAIN]);
  });

  it("refuses a verified domain the host is not serving", async () => {
    await signInAtSanRoque();
    const custom = await serving(CUSTOM_HOSTNAME);

    // What #139 leaves behind when the provider refuses: proven, still dark.
    await db
      .update(municipalityDomains)
      .set({ isActive: false, status: "VERIFIED" })
      .where(eq(municipalityDomains.id, custom));

    expect((await promote(custom)).status).toBe(404);
    expect(await primaryHostnamesOf(sanRoqueId)).toEqual([SAN_ROQUE_SUBDOMAIN]);
  });

  it("refuses another municipality's domain as the same neutral 404", async () => {
    await signInAtSanRoque();
    const [theirs] = await db
      .select({ id: municipalityDomains.id })
      .from(municipalityDomains)
      .where(eq(municipalityDomains.municipalityId, exampleCityId));

    expect((await promote(theirs!.id)).status).toBe(404);
    expect(await primaryHostnamesOf(exampleCityId)).toHaveLength(1);
  });

});

describe("§21.3's grant (criterion 1)", () => {
  it("refuses a caller without `org:domain:update`", async () => {
    // Holding every *other* domain grant, so what is being proven is the
    // separation rather than the absence of authorization altogether.
    await signInAtSanRoque([
      "org:domain:read",
      "org:domain:create",
      "org:domain:verify",
      "org:domain:remove",
    ]);
    const custom = await serving(CUSTOM_HOSTNAME);

    const response = await promote(custom);

    expect(response.status).toBe(403);
    expect(await primaryHostnamesOf(sanRoqueId)).toEqual([SAN_ROQUE_SUBDOMAIN]);
  });
});

describe("a demoted platform subdomain keeps resolving (criterion 7, story 8)", () => {
  /**
   * The ticket says this is unaffected and must be proven. It holds because
   * `findTenantByHostname` reads `is_active AND is_verified` and has never read
   * `is_primary` — so the assertion is made of the resolver rather than of the
   * row, before and after.
   */
  it("still resolves the municipality on the demoted hostname", async () => {
    await signInAtSanRoque();
    const custom = await serving(CUSTOM_HOSTNAME);

    const before = await resolveTenant(db, SAN_ROQUE_SUBDOMAIN, HOSTNAME_CONFIG);

    expect(before).toMatchObject({ kind: "TENANT", tenant: { municipalityId: sanRoqueId } });

    await promote(custom);

    const after = await resolveTenant(db, SAN_ROQUE_SUBDOMAIN, HOSTNAME_CONFIG);

    expect(after).toMatchObject({
      kind: "TENANT",
      // The same municipality, the same hostname, from the same lookup: an
      // existing bookmark keeps working and nothing sends it anywhere else.
      tenant: { municipalityId: sanRoqueId, hostname: SAN_ROQUE_SUBDOMAIN },
    });
  });

  it("leaves the demoted row serving, with only `is_primary` moved", async () => {
    await signInAtSanRoque();
    await promote(await serving(CUSTOM_HOSTNAME));

    expect(await rowByHostname(SAN_ROQUE_SUBDOMAIN)).toMatchObject({
      isPrimary: false,
      // The two columns the resolver reads, untouched.
      isVerified: true,
      isActive: true,
      status: "ACTIVE",
    });
  });
});

describe("the trail and the cache", () => {
  /** Criterion 12: an entry naming the actor and the hostname. */
  it("writes one audit entry, naming the actor and the domain it is about", async () => {
    await signInAtSanRoque();
    const custom = await serving(CUSTOM_HOSTNAME);

    await promote(custom);

    const entries = await promotionAudit();

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      municipalityId: sanRoqueId,
      entityType: MUNICIPALITY_DOMAIN_ENTITY_TYPE,
      // The hostname is named by `entity_id`, which `subjects.ts` resolves to
      // `municipality_domains.hostname` under the tenant predicate.
      entityId: custom,
      // The mirror's own row for the acting Clerk user (§16.3), which is what
      // `audit_logs.actor_id` references — never the `user_...` id itself.
      actorId: await actorRowId(),
      actorRole: "org:municipal_admin",
      action: MUNICIPALITY_DOMAIN_MADE_PRIMARY,
    });
    expect(entries[0]!.changedFields).toContain("isPrimary");
  });

  it("flushes the tenant's cached reads, after the transaction", async () => {
    await signInAtSanRoque();
    await promote(await serving(CUSTOM_HOSTNAME));

    expect(cache.revalidated).toContain(tenantCacheTag(sanRoqueId));
  });

  it("shows the new primary first in the tenant's own list", async () => {
    await signInAtSanRoque();
    await promote(await serving(CUSTOM_HOSTNAME));

    const domains = await list();

    // `listTenantDomains` orders primary first, so the canonical address is the
    // one the screen leads with.
    expect(domains[0]).toMatchObject({ hostname: CUSTOM_HOSTNAME, isPrimary: true });
  });
});
