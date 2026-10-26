import { NextRequest } from "next/server";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { auditLogs, municipalities, municipalityDomains, systemSettings } from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

/**
 * Ticket #138 end to end (PRD §8.3, §12, §87; story 4): a municipal
 * administrator asks the platform to check the TXT record, and the answer is
 * the record or nothing.
 *
 * At the route handler seam, against the local Postgres, through the real
 * handlers — so the §62 pipeline, `org:domain:verify`, the tenant predicate,
 * the transaction the audit row shares with its write (§84) and the error
 * contract (§85) are all the production ones. **The DNS lookup is the one thing
 * faked**, at the single injected boundary #138's second criterion asks for, and
 * the fake counts its calls: that is how "a second verify inside the minimum
 * interval performs no lookup" is asserted at all (criterion 6), and it is only
 * possible because nothing else in the module can reach a resolver
 * (`tests/unit/domain-dns-boundary.test.ts`).
 *
 * Whether a verified hostname resolves is asked of `resolveTenant` — the reader
 * every request goes through (§13) — rather than of the row this test just
 * wrote, which would only prove the update happened.
 *
 * **#139's provider seam is held inert here** — see the mock of
 * `providerActivation` below — so every case is about the DNS proof and nothing
 * else. What happens once a host has been asked is
 * `tests/integration/domain-activation.test.ts`.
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
 * **The DNS boundary**, and the whole reason #138 insists there is exactly one.
 *
 * Every answer a resolver can give is driven from here — the record, a wrong
 * record, NXDOMAIN, a name with no TXT, a resolver that will not answer — none
 * of which could be produced against a real zone inside a test. `names` is what
 * criterion 6 is asserted with: an interval that returned the stored result
 * leaves it untouched.
 */
const dns = vi.hoisted(() => ({
  answer: { kind: "NO_DOMAIN" } as Record<string, unknown>,
  names: [] as string[],
  /**
   * Runs while the lookup is in flight, which is the only place a second
   * request can be interleaved deterministically: everything before it has read
   * the row and everything after it writes. Used to stage the check-versus-check
   * race below.
   */
  duringLookup: null as null | (() => Promise<void>),
}));

vi.mock("@/modules/domains/dns", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/domains/dns")>();

  return {
    ...actual,
    resolveTxtRecords: async (name: string) => {
      dns.names.push(name);

      await dns.duringLookup?.();

      return dns.answer;
    },
  };
});

/**
 * **#139's provider seam, held inert.**
 *
 * The route now resolves a real activator, and outside production with no
 * credentials that one *activates* — so without this every check below that
 * passes would leave a serving hostname and this file would be testing #139.
 * Replacing `providerActivation` with `noProviderActivation` restores exactly
 * the world #138 is about: the seam exists, nothing fills it, and a verified
 * domain is verified and dark.
 *
 * That is not a convenience. `noProviderActivation`'s own docblock says it is
 * "not a stub to be deleted — it is the honest behaviour of a deployment with
 * no provider registration, and it is what #138's own tests assert against",
 * and this is where that sentence is made true. What it buys is a separation of
 * concerns between two files: everything below is about whether the **DNS
 * proof** is right, and nothing below can be broken by a change to what a host
 * answers.
 *
 * Criterion 5 here — "a verified hostname still resolves no tenant" — therefore
 * still reads as it always did, and still says the thing that matters: proof is
 * not permission to serve, and `is_active` is a second column somebody else has
 * to write. That somebody is `tests/integration/domain-activation.test.ts`,
 * which drives the real seam and proves the other half — that once it *is*
 * written, the hostname is the tenant.
 */
vi.mock("@/modules/domains/activation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/domains/activation")>();
  const { noProviderActivation } = await import("@/modules/domains/verification");

  return { ...actual, providerActivation: () => noProviderActivation };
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
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { trustedRequestHeaders } = await import("@/proxy");
const { POST: REGISTER } = await import("@/app/api/domains/route");
const { POST: VERIFY } = await import("@/app/api/domains/[id]/verify/route");
const { resolveTenant } = await import("@/modules/tenants/resolution");
const { tenantCacheTag } = await import("@/lib/api/tenant-cache");
const { MINIMUM_VERIFICATION_INTERVAL_MS } = await import("@/modules/domains");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "8c4e1f60-2a77-4b19-8f03-6de2b5c1a940";

const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";

const HOSTNAME_CONFIG = {
  platformHostnames: ["localhost:3000"],
  rootDomain: "localhost",
};

const DOMAIN_REGISTRAR = ["org:domain:read", "org:domain:create"];
const DOMAIN_VERIFIER = [...DOMAIN_REGISTRAR, "org:domain:verify"];

const CUSTOM_HOSTNAME = "mis.sanroque.gov.ph";

/** An id of the right shape that names nothing, for §79's comparisons. */
const ABSENT_ID = "0199c2f0-1a2b-7c3d-8e4f-5a6b7c8d9e0f";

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
  verificationCheckedAt: string | null;
  verificationFailureReason: string | null;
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

async function signInAtSanRoque(
  orgPermissions: string[] = DOMAIN_VERIFIER,
  orgRole = "org:municipal_admin",
): Promise<void> {
  beginRequest(SAN_ROQUE_HOST);
  await signIn({ userId: "user_2admin", orgId: SAN_ROQUE_ORG, orgRole, orgPermissions });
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

/**
 * A registered, pending custom domain and the token its TXT record must carry.
 *
 * Registered through the real `POST /api/domains` rather than inserted, so
 * every case below starts from a row #137's own code wrote — including the
 * token, which is the thing being proved.
 */
async function registerCustomDomain(
  hostname = CUSTOM_HOSTNAME,
): Promise<{ id: string; token: string }> {
  const data = await oneOf(await register(hostname));
  const row = await rowById(data.id);

  return { id: row.id, token: row.verificationToken! };
}

/** The TXT answer a correctly-configured zone gives. */
const published = (...values: string[]) => ({ kind: "RECORDS", values });

beforeAll(async () => {
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
});

/** The structured log, silenced but readable — story 16's half of criterion 10. */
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
  audit.failure = null;
  cache.revalidated = [];
  dns.answer = { kind: "NO_DOMAIN" };
  dns.names = [];
  dns.duringLookup = null;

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

describe("a check that finds the record (criterion 3)", () => {
  it("moves the row to verified, stamps verified_at and moves status with it", async () => {
    await signInAtSanRoque();
    const { id, token } = await registerCustomDomain();

    dns.answer = published(token);

    const response = await verify(id);
    const data = await oneOf(response);

    expect(response.status).toBe(200);
    expect(data).toMatchObject({
      status: "VERIFIED",
      isVerified: true,
      // The two columns the resolver reads, together: proven, and deliberately
      // not yet serving (criterion 4 — a verify writes no activation).
      isActive: false,
      verificationFailureReason: null,
    });
    expect(data.verifiedAt).toEqual(expect.any(String));
    expect(data.verificationCheckedAt).toEqual(expect.any(String));
  });

  it("looks the token up at the name the instructions asked for", async () => {
    await signInAtSanRoque();
    const { id, token } = await registerCustomDomain();

    dns.answer = published(token);
    await verify(id);

    // `_vercel.<hostname>`, which is the TXT record `GET /api/domains` hands
    // the municipality's IT team. A check that looked somewhere else would
    // never pass for anybody, and nothing in either file would look wrong.
    expect(dns.names).toEqual([`_vercel.${CUSTOM_HOSTNAME}`]);
  });

  it("finds the token among the other records a zone publishes", async () => {
    await signInAtSanRoque();
    const { id, token } = await registerCustomDomain();

    // Vercel's own challenge lands at this very name, and an SPF record is at
    // the apex of every real government zone.
    dns.answer = published("v=spf1 -all", "vc-domain-verify=x,9f8e7d6c", token);

    expect((await oneOf(await verify(id))).status).toBe("VERIFIED");
  });

  /**
   * Criterion 5, and the phase's central rule: verification is proof, not
   * permission to serve. `findTenantByHostname` requires `is_verified AND
   * is_active`, and #139 is what writes the second one.
   */
  it("leaves the hostname resolving no tenant — the same neutral answer as an unknown one", async () => {
    await signInAtSanRoque();
    const { id, token } = await registerCustomDomain();

    dns.answer = published(token);
    await verify(id);

    const verified = await resolveTenant(db, CUSTOM_HOSTNAME, HOSTNAME_CONFIG);
    const unknown = await resolveTenant(db, "nobody.example.gov.ph", HOSTNAME_CONFIG);

    expect(verified).toEqual({ ...unknown, hostname: CUSTOM_HOSTNAME });
    expect(verified).toMatchObject({ kind: "NO_TENANT", reason: "UNKNOWN_HOSTNAME" });
  });

  it("writes no activation: is_active is untouched and absent from the trail", async () => {
    await signInAtSanRoque();
    const { id, token } = await registerCustomDomain();

    dns.answer = published(token);
    await verify(id);

    const row = await rowById(id);
    const event = (await auditRowsFor(sanRoqueId)).at(-1);

    expect(row.isActive).toBe(false);
    // The column the resolver reads second is not among what changed — stated
    // against the trail as well as the row, because the trail is what an
    // auditor is shown.
    expect(event!.changedFields).not.toContain("isActive");
  });

  /**
   * The pass is logged at `info` — "when did this domain become verifiable" is
   * the other half of diagnosing a stuck onboarding — and `.env.test` sets
   * `LOG_LEVEL=warn`, so that line is below this environment's threshold and is
   * deliberately not asserted here. What *is* asserted is the half that matters
   * to an operator's filter: a check that passed raises nothing for anyone to
   * act on.
   */
  it("raises nothing at operator level when the check passed", async () => {
    await signInAtSanRoque();
    const { id, token } = await registerCustomDomain();

    dns.answer = published(token);
    await verify(id);

    expect(logRecords().filter((line) => line.level === "warn" || line.level === "error")).toEqual(
      [],
    );
  });
});

describe("a check that does not (criterion 4)", () => {
  it.each([
    ["nothing published at the name", { kind: "NO_DOMAIN" }, "NO_DNS_RECORD"],
    ["a name with no TXT record", { kind: "NO_RECORDS" }, "NO_TXT_RECORD"],
    [
      "a TXT record that is not the token",
      { kind: "RECORDS", values: ["v=spf1 -all"] },
      "TOKEN_MISMATCH",
    ],
    [
      "a resolver that would not answer",
      { kind: "LOOKUP_FAILED", detail: "ETIMEOUT" },
      "LOOKUP_FAILED",
    ],
  ])("leaves the row pending with a reason for %s", async (_case, answer, reason) => {
    await signInAtSanRoque();
    const { id } = await registerCustomDomain();

    dns.answer = answer;

    const data = await oneOf(await verify(id));

    expect(data).toMatchObject({
      status: "PENDING_VERIFICATION",
      isVerified: false,
      isActive: false,
      verifiedAt: null,
      verificationFailureReason: reason,
    });
    expect(data.verificationCheckedAt).toEqual(expect.any(String));
  });

  it("still resolves no tenant, and records the check against the row", async () => {
    await signInAtSanRoque();
    const { id } = await registerCustomDomain();

    dns.answer = { kind: "NO_DOMAIN" };
    await verify(id);

    const row = await rowById(id);

    expect(row).toMatchObject({
      isVerified: false,
      isActive: false,
      verifiedAt: null,
      verificationFailureReason: "NO_DNS_RECORD",
      // The count #140's give-up is bounded by, and the column its backoff
      // shares with #138's interval.
      verificationAttempts: 1,
    });
    expect(await resolveTenant(db, CUSTOM_HOSTNAME, HOSTNAME_CONFIG)).toMatchObject({
      kind: "NO_TENANT",
    });
  });

  /**
   * Criterion 10, and story 16: an operator diagnosing a stuck onboarding reads
   * the hostname and the reason out of the log.
   */
  it("logs the hostname and the reason at warn — the municipality's DNS to fix", async () => {
    await signInAtSanRoque();
    const { id } = await registerCustomDomain();

    dns.answer = { kind: "RECORDS", values: ["not-the-token"] };
    await verify(id);

    expect(logRecords()).toContainEqual(
      expect.objectContaining({
        level: "warn",
        hostname: CUSTOM_HOSTNAME,
        reason: "TOKEN_MISMATCH",
        recordName: `_vercel.${CUSTOM_HOSTNAME}`,
        correlationId: CORRELATION_ID,
      }),
    );
  });

  it("logs a resolver failure at error instead — that one is ours", async () => {
    await signInAtSanRoque();
    const { id } = await registerCustomDomain();

    dns.answer = { kind: "LOOKUP_FAILED", detail: "ESERVFAIL" };
    await verify(id);

    const record = logRecords().find((line) => line.level === "error");

    expect(record).toMatchObject({
      hostname: CUSTOM_HOSTNAME,
      reason: "LOOKUP_FAILED",
      errorCategory: "dns",
    });
  });

  it("keeps the resolver's detail out of the response", async () => {
    await signInAtSanRoque();
    const { id } = await registerCustomDomain();

    dns.answer = { kind: "LOOKUP_FAILED", detail: "ESERVFAIL 203.0.113.53" };

    const body = await bodyOf(await verify(id));

    // The reason is the administrator's to see — it is a fact about their own
    // zone — and the resolver's technical detail is the operator's
    // (CODING_STANDARDS 7.1).
    expect(JSON.stringify(body)).toContain("LOOKUP_FAILED");
    expect(JSON.stringify(body)).not.toContain("203.0.113.53");
  });
});

describe("the minimum interval (#138's decision, criterion 6)", () => {
  it("answers a second check from the stored result and performs no lookup", async () => {
    await signInAtSanRoque();
    const { id } = await registerCustomDomain();

    dns.answer = { kind: "NO_DOMAIN" };

    const first = await oneOf(await verify(id));

    // The record lands between the two presses — and is deliberately not seen,
    // because no lookup happens at all.
    dns.answer = published((await rowById(id)).verificationToken!);

    const second = await oneOf(await verify(id));

    // The assertion criterion 6 names: the boundary was called once.
    expect(dns.names).toHaveLength(1);
    expect(second).toEqual(first);
    expect(second.status).toBe("PENDING_VERIFICATION");
  });

  it("writes nothing on the second check — no attempt, no audit entry", async () => {
    await signInAtSanRoque();
    const { id } = await registerCustomDomain();

    dns.answer = { kind: "NO_DOMAIN" };
    await verify(id);

    const afterFirst = await rowById(id);
    const entriesAfterFirst = (await auditRowsFor(sanRoqueId)).length;

    await verify(id);

    expect(await rowById(id)).toEqual(afterFirst);
    expect(await auditRowsFor(sanRoqueId)).toHaveLength(entriesAfterFirst);
  });

  it("lets the check through once the interval has passed", async () => {
    await signInAtSanRoque();
    const { id } = await registerCustomDomain();

    dns.answer = { kind: "NO_DOMAIN" };
    await verify(id);

    // The clock moved rather than the guard being bypassed: **nothing in #138
    // bypasses it**, and a forced check for a given-up domain is #140's.
    await db
      .update(municipalityDomains)
      .set({
        verificationCheckedAt: new Date(Date.now() - MINIMUM_VERIFICATION_INTERVAL_MS - 1_000),
      })
      .where(eq(municipalityDomains.id, id));

    dns.answer = published((await rowById(id)).verificationToken!);

    const data = await oneOf(await verify(id));

    expect(dns.names).toHaveLength(2);
    expect(data.status).toBe("VERIFIED");
    expect((await rowById(id)).verificationAttempts).toBe(2);
  });

  /**
   * The interval guards the *lookup*, and a verified domain has nothing left to
   * look up — its DNS is proved, and what is missing is #139's provider
   * registration, which is retried without re-proving anything (#140's own
   * decision). The seam `verifyDomain` hands it to is a no-op in this tree, so
   * what is observable here is the absence of a second query.
   */
  it("never re-proves DNS for a domain that is already verified", async () => {
    await signInAtSanRoque();
    const { id, token } = await registerCustomDomain();

    dns.answer = published(token);
    await verify(id);

    await db
      .update(municipalityDomains)
      .set({ verificationCheckedAt: new Date(Date.now() - 86_400_000) })
      .where(eq(municipalityDomains.id, id));

    const data = await oneOf(await verify(id));

    expect(dns.names).toHaveLength(1);
    expect(data).toMatchObject({ status: "VERIFIED", isVerified: true, isActive: false });
  });
});

describe("a check racing another check", () => {
  /**
   * The failure path may not un-verify a domain, and step 2's early return is
   * not on its own enough to guarantee that.
   *
   * Two requests can both read the row as pending and both clear the minimum
   * interval, because neither has written `verification_checked_at` yet — an
   * administrator double-clicking "Check again" is all it takes. If one finds
   * the record and the other's resolver merely times out, the loser would
   * otherwise commit `PENDING_VERIFICATION` over a proof that had just landed,
   * and from #139 on the same overwrite would take a serving hostname dark.
   * `recordVerificationCheck`'s predicate is what forbids it: a write clearing
   * `is_verified` matches only a row where it is already false.
   *
   * Staged by verifying the row from inside the loser's own lookup, which is
   * the one point where the interleaving is deterministic.
   */
  it("cannot un-verify a domain that a concurrent check just proved", async () => {
    await signInAtSanRoque();
    const { id } = await registerCustomDomain();

    dns.answer = { kind: "LOOKUP_FAILED", detail: "ETIMEOUT" };
    dns.duringLookup = async () => {
      // The winner, landing while this request is still waiting on its resolver.
      await db
        .update(municipalityDomains)
        .set({
          status: "VERIFIED",
          isVerified: true,
          verifiedAt: new Date(),
          verificationFailureReason: null,
        })
        .where(eq(municipalityDomains.id, id));
    };

    const data = await oneOf(await verify(id));

    // The loser reports the domain as it actually stands, not the outcome of a
    // check that was refused.
    expect(data).toMatchObject({ status: "VERIFIED", isVerified: true });

    const row = await rowById(id);

    expect(row.isVerified).toBe(true);
    expect(row.verifiedAt).not.toBeNull();
    expect(row.verificationFailureReason).toBeNull();
    // Nothing was written, so no failure was recorded against the trail either.
    expect((await auditRowsFor(sanRoqueId)).map((event) => event.action)).toEqual([
      "municipality_domain.registered",
    ]);
  });
});

describe("only a custom domain is reachable by this transition (criterion 8)", () => {
  /**
   * #12's comment names this as the phase's standing hazard. A platform
   * subdomain is `is_verified: true` with a **null `verified_at`** — verified by
   * construction, because the platform owns the zone — and anything in this
   * lifecycle that touched one would clear the flag on every tenant's subdomain
   * at once, which reads as a resolver bug rather than a data change.
   */
  it("refuses a platform subdomain's id, leaving the row untouched and still resolving", async () => {
    await signInAtSanRoque();

    const [subdomain] = await db
      .select()
      .from(municipalityDomains)
      .where(eq(municipalityDomains.domainType, "PLATFORM_SUBDOMAIN"));

    const before = subdomain!;
    const response = await verify(before.id);

    expect(response.status).toBe(404);
    // Not read, not written, and not looked up: the predicate is in the query.
    expect(dns.names).toEqual([]);
    expect(await rowById(before.id)).toEqual(before);
    expect(await resolveTenant(db, before.hostname, HOSTNAME_CONFIG)).toMatchObject({
      kind: "TENANT",
    });
  });

  it("leaves every seeded platform subdomain resolving after a verification elsewhere", async () => {
    await signInAtSanRoque();
    const { id, token } = await registerCustomDomain();

    dns.answer = published(token);
    await verify(id);

    for (const demo of DEMO_MUNICIPALITIES) {
      expect(await resolveTenant(db, demo.domain.hostname!, HOSTNAME_CONFIG)).toMatchObject({
        kind: "TENANT",
      });
    }
  });
});

describe("the permission the route requires (§21.3, criterion 1)", () => {
  it("refuses a holder of read and create who lacks org:domain:verify", async () => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);
    const { id } = await registerCustomDomain();

    const response = await verify(id);

    expect(response.status).toBe(403);
    expect((await bodyOf(response)).error?.code).toBe("FORBIDDEN");
    // Refused before anything reached the outside world, and before anything
    // was written — the registration's own entry is the only one in the trail.
    expect(dns.names).toEqual([]);
    expect((await auditRowsFor(sanRoqueId)).map((event) => event.action)).toEqual([
      "municipality_domain.registered",
    ]);
  });

  it("refuses a barangay-scoped actor even holding the permission", async () => {
    await signInAtSanRoque(DOMAIN_VERIFIER);
    const { id } = await registerCustomDomain();

    await signInAtSanRoque(DOMAIN_VERIFIER, "org:barangay_admin");

    expect((await verify(id)).status).toBe(403);
    expect(dns.names).toEqual([]);
  });
});

describe("an id this municipality may not verify (§15, §79)", () => {
  it("answers another tenant's domain exactly as it answers one that exists nowhere", async () => {
    beginRequest(EXAMPLE_CITY_HOST);
    await signIn({
      userId: "user_2other",
      orgId: EXAMPLE_CITY_ORG,
      orgRole: "org:municipal_admin",
      orgPermissions: DOMAIN_VERIFIER,
    });

    const { id: othersId } = await registerCustomDomain();

    await signInAtSanRoque();

    const theirs = await verify(othersId);
    const nobodys = await verify(ABSENT_ID);

    expect(theirs.status).toBe(404);
    expect(await theirs.text()).toBe(await nobodys.text());
    expect(dns.names).toEqual([]);
  });

  it("refuses an id that is not a uuid without reaching the database", async () => {
    await signInAtSanRoque();

    expect((await verify("not-a-uuid")).status).toBe(422);
  });
});

describe("the audit entry a check writes (criterion 9, story 15)", () => {
  it("names the actor when the check passed", async () => {
    await signInAtSanRoque();
    const { id, token } = await registerCustomDomain();

    dns.answer = published(token);
    await verify(id);

    const event = (await auditRowsFor(sanRoqueId)).at(-1);

    expect(event).toMatchObject({
      entityType: "municipality_domain",
      action: "municipality_domain.verified",
      entityId: id,
      municipalityId: sanRoqueId,
      actorId: expect.any(String),
      actorRole: "org:municipal_admin",
      correlationId: CORRELATION_ID,
      ipAddress: "203.0.113.7",
      userAgent: "vitest",
    });
    expect(event!.newValues).toMatchObject({ status: "VERIFIED", isVerified: true });
  });

  it("names the actor when it did not, and records why", async () => {
    await signInAtSanRoque();
    const { id } = await registerCustomDomain();

    dns.answer = { kind: "NO_DOMAIN" };
    await verify(id);

    const event = (await auditRowsFor(sanRoqueId)).at(-1);

    expect(event).toMatchObject({
      action: "municipality_domain.verification_failed",
      entityId: id,
      actorId: expect.any(String),
      actorRole: "org:municipal_admin",
    });
    expect(event!.newValues).toMatchObject({ verificationFailureReason: "NO_DNS_RECORD" });
  });

  it("keeps the verification token out of the trail", async () => {
    await signInAtSanRoque();
    const { id, token } = await registerCustomDomain();

    dns.answer = published(token);
    await verify(id);

    // The trail is readable by every `org:audit:read` holder in the tenant
    // (§46); a credential does not belong in it.
    expect(JSON.stringify(await auditRowsFor(sanRoqueId))).not.toContain(token);
  });

  it("makes two identical failures two legible entries", async () => {
    await signInAtSanRoque();
    const { id } = await registerCustomDomain();

    dns.answer = { kind: "NO_DOMAIN" };
    await verify(id);
    await db
      .update(municipalityDomains)
      .set({ verificationCheckedAt: new Date(Date.now() - 86_400_000) })
      .where(eq(municipalityDomains.id, id));
    await verify(id);

    const failures = (await auditRowsFor(sanRoqueId)).filter(
      (event) => event.action === "municipality_domain.verification_failed",
    );

    expect(failures).toHaveLength(2);
    // The attempt count is what keeps the second entry from being an empty
    // diff — and is the bound #140's give-up is written against.
    expect(failures.map((event) => (event.newValues as { verificationAttempts: number }).verificationAttempts)).toEqual([1, 2]);
  });

  it("rolls the check back when its audit row cannot be written (§84)", async () => {
    await signInAtSanRoque();
    const { id, token } = await registerCustomDomain();
    const before = await rowById(id);

    dns.answer = published(token);
    audit.failure = new Error("the audit row could not be written");

    const response = await verify(id);

    expect(response.status).toBe(500);
    // Neither half survived: there is no domain verified with no record of who
    // verified it — not even the attempt count moved.
    expect(await rowById(id)).toEqual(before);
  });
});

describe("what a check invalidates (ADR-0004)", () => {
  it("flushes the tenant's cached reads once the write has committed", async () => {
    await signInAtSanRoque();
    const { id, token } = await registerCustomDomain();

    cache.revalidated = [];
    dns.answer = published(token);
    await verify(id);

    expect(cache.revalidated).toContain(tenantCacheTag(sanRoqueId));
    expect(cache.revalidated.every((tag) => tag.includes(sanRoqueId))).toBe(true);
  });

  it("invalidates nothing when the check was refused", async () => {
    await signInAtSanRoque(DOMAIN_REGISTRAR);
    const { id } = await registerCustomDomain();

    cache.revalidated = [];
    await verify(id);

    expect(cache.revalidated).toEqual([]);
  });

  /**
   * The minimum interval bounds the resolver; without this it would bound
   * nothing else. `revalidateTenantCache` is ADR-0004's *tenant-wide* flush —
   * it drops the municipality's residents, dashboard, duplicates and audit
   * reads — so a verifier holding the control down would invalidate the whole
   * municipality at request rate while performing no lookup at all.
   */
  it("invalidates nothing when the answer came from the stored result", async () => {
    await signInAtSanRoque();
    const { id } = await registerCustomDomain();

    dns.answer = { kind: "NO_DOMAIN" };
    await verify(id);

    cache.revalidated = [];
    await verify(id);

    expect(dns.names).toHaveLength(1);
    expect(cache.revalidated).toEqual([]);
  });

  it("invalidates nothing when the transaction rolled back", async () => {
    await signInAtSanRoque();
    const { id, token } = await registerCustomDomain();

    cache.revalidated = [];
    dns.answer = published(token);
    audit.failure = new Error("the audit row could not be written");
    await verify(id);

    expect(cache.revalidated).toEqual([]);
  });
});
