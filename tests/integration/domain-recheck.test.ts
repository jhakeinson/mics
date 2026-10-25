import { NextRequest } from "next/server";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  auditLogs,
  municipalities,
  municipalityDomains,
  systemSettings,
} from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

/**
 * Ticket #140 end to end (PRD §87): re-checks run on their own, backed off, and
 * give up visibly.
 *
 * At the route handler seam, against the local Postgres, through the real
 * handlers — so the `CRON_SECRET` gate, the tenant predicate, the transaction
 * each write shares with its audit entry (§84) and the error contract (§85) are
 * the production ones. Three things are faked: the DNS lookup (#138's
 * boundary), the provider (#139's), and Clerk — the last only to *set up* rows,
 * because the sweep itself has no session and is the point.
 *
 * **Two assertions here are the ones that matter, and neither is about a
 * column.**
 *
 * The first is `resolveTenant`: whether a hostname serves a municipality is
 * asked of the reader every request goes through (§13), before and after a run,
 * rather than of the row the job wrote — which would only prove an update
 * happened.
 *
 * The second is the platform subdomain. A `PLATFORM_SUBDOMAIN` carries
 * `is_verified: true` with a **null `verified_at`**, and a job that read that
 * null as "never verified" would clear the flag on every tenant in the
 * deployment at once. So a run is asserted to leave that row *byte-identical*
 * and its hostname still resolving. That is criterion 8, and it is the failure
 * #12's comment calls the worst in the phase.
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

/** #138's DNS boundary, counted: the backoff is proven by it *not* being called. */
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
 * #139's provider boundary, mocked at the *selection* for the reason that
 * ticket's own suite gives: what is replaced is the seam the route holds, which
 * leaves the real Vercel client unreachable from this file by construction.
 */
const provider = vi.hoisted(() => ({
  outcome: { kind: "REGISTERED" } as Record<string, unknown>,
  hostnames: [] as string[],
}));

vi.mock("@/modules/domains/provider", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/modules/domains/provider")>();

  return {
    ...actual,
    selectDomainRegistrar: () => async (hostname: string) => {
      provider.hostnames.push(hostname);

      return provider.outcome;
    },
  };
});

const { db, closeClient, transactionalDb } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { trustedRequestHeaders } = await import("@/proxy");
const { POST: REGISTER } = await import("@/app/api/domains/route");
const { POST: VERIFY } = await import("@/app/api/domains/[id]/verify/route");
const { GET: RECHECK } = await import("@/app/api/cron/domains/recheck/route");
const { resolveTenant } = await import("@/modules/tenants/resolution");
const { tenantCacheTag } = await import("@/lib/api/tenant-cache");
const { serverEnv } = await import("@/lib/env");
const { DOMAIN_RECHECK_MAX_ATTEMPTS, DOMAIN_RECHECK_PATH, DOMAIN_RECHECK_ACTION_LIMIT } =
  await import("@/modules/domains");
const { mirrorMembership } = await import("../helpers/mirror");

const CORRELATION_ID = "4f1d9b28-7a66-4c31-9e02-0b5d7c9a1f34";

const SAN_ROQUE_ORG = "org_2sanroque";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const SAN_ROQUE_SUBDOMAIN = "sanroque.localhost";

const HOSTNAME_CONFIG = {
  platformHostnames: ["localhost:3000"],
  rootDomain: "localhost",
};

const DOMAIN_VERIFIER = ["org:domain:read", "org:domain:create", "org:domain:verify"];

const CUSTOM_HOSTNAME = "mis.sanroque.gov.ph";

const MINUTE = 60 * 1_000;
const HOUR = 60 * MINUTE;

let sanRoqueId = "";

type Transition = {
  domainId: string;
  municipalityId: string;
  hostname: string;
  action: string;
  outcome: string;
  reason: string | null;
};

type RecheckBody = {
  data?: {
    startedAt: string;
    candidates: number;
    waiting: number;
    deferred: number;
    transitions: Transition[];
  };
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

async function signInAtSanRoque(): Promise<void> {
  beginRequest(SAN_ROQUE_HOST);
  clerk.session = {
    userId: "user_2admin",
    orgId: SAN_ROQUE_ORG,
    orgRole: "org:municipal_admin",
    orgPermissions: DOMAIN_VERIFIER,
  };

  await mirrorMembership(db, {
    municipalityId: sanRoqueId,
    clerkOrgId: SAN_ROQUE_ORG,
    clerkUserId: "user_2admin",
    role: "org:municipal_admin",
  });
}

/**
 * The scheduler's own request: a `GET` on the deployment URL carrying the
 * secret Vercel sends, and no session at all.
 *
 * `beginRequest` is called with the *platform* hostname rather than a tenant's,
 * because that is where a cron invocation lands — the deployment URL is not
 * anybody's municipality. The run must reach every tenant regardless, which is
 * part of what these cases prove.
 */
const recheck = (authorization?: string) => {
  beginRequest("localhost:3000");
  clerk.session = { userId: null, orgId: undefined, orgRole: undefined, orgPermissions: undefined };

  return RECHECK(
    new Request(`http://localhost:3000${DOMAIN_RECHECK_PATH}`, {
      headers: authorization === undefined ? {} : { authorization },
    }),
  );
};

const asScheduler = () => recheck(`Bearer ${serverEnv().CRON_SECRET}`);

const bodyOf = async (response: Response) => (await response.json()) as RecheckBody;
const reportOf = async (response: Response) => (await bodyOf(response)).data!;

const rowById = async (id: string) => {
  const [row] = await db.select().from(municipalityDomains).where(eq(municipalityDomains.id, id));

  return row!;
};

const rowByHostname = async (hostname: string) => {
  const [row] = await db
    .select()
    .from(municipalityDomains)
    .where(eq(municipalityDomains.hostname, hostname));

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
 * A registered custom domain, pending, with its token to hand.
 *
 * Registered through the real handler rather than inserted, so the row the
 * sweep acts on is one #137's own code wrote — token, status and booleans
 * included.
 */
async function pendingDomain(
  hostname = CUSTOM_HOSTNAME,
): Promise<{ id: string; token: string }> {
  const response = await REGISTER(
    new Request(`http://${SAN_ROQUE_HOST}/api/domains`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hostname }),
    }),
  );
  const created = (await response.json()) as { data: { id: string } };
  const row = await rowById(created.data.id);

  return { id: row.id, token: row.verificationToken! };
}

/** A domain #139 proved and the host then refused: verified, dark, retryable. */
async function darkDomain(): Promise<{ id: string; token: string }> {
  const domain = await pendingDomain();

  dns.answer = published(domain.token);
  provider.outcome = { kind: "UNAVAILABLE", detail: "socket hang up" };

  await VERIFY(
    new Request(`http://${SAN_ROQUE_HOST}/api/domains/${domain.id}/verify`, { method: "POST" }),
    { params: Promise.resolve({ id: domain.id }) } as RouteContext<
      "/api/domains/[id]/verify"
    >,
  );

  const row = await rowById(domain.id);

  expect(row.status).toBe("VERIFIED");
  expect(row.isActive).toBe(false);

  return domain;
}

/**
 * Moves a domain's scheduling columns back in time, which is how a case says
 * "this was last attempted N ago".
 *
 * The clock is not faked. `new Date()` inside the run is the real one and the
 * rows are written relative to it, so nothing here depends on a timer
 * implementation and the assertions read as the calendar an operator would see.
 */
const attempted = (
  id: string,
  columns: Partial<{
    verificationAttempts: number;
    verificationCheckedAt: Date | null;
    activationAttempts: number;
    activationAttemptedAt: Date | null;
  }>,
) => db.update(municipalityDomains).set(columns).where(eq(municipalityDomains.id, id));

const ago = (ms: number) => new Date(Date.now() - ms);

beforeAll(async () => {
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
  // The gate the whole ticket rests on has to be *configured* for these cases
  // to be about the caller rather than about our own environment.
  expect(serverEnv().CRON_SECRET).toBeDefined();
});

/** The structured log, silenced but readable — criterion 9's half of the proof. */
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

  const [sanRoque] = await db
    .select({ id: municipalities.id })
    .from(municipalities)
    .where(eq(municipalities.psgcCode, DEMO_MUNICIPALITIES[0]!.municipality.psgcCode!));

  sanRoqueId = sanRoque!.id;

  await db
    .update(municipalities)
    .set({ clerkOrgId: SAN_ROQUE_ORG })
    .where(eq(municipalities.id, sanRoqueId));

  await signInAtSanRoque();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

describe("the secret guards the endpoint (criterion 1)", () => {
  it("refuses a request carrying no authorization at all", async () => {
    const response = await recheck();

    expect(response.status).toBe(401);
    expect((await bodyOf(response)).error).toMatchObject({ code: "UNAUTHENTICATED" });
  });

  it("refuses a wrong secret, and says nothing about which part was wrong", async () => {
    const wrong = await bodyOf(await recheck("Bearer not-the-secret"));
    const absent = await bodyOf(await recheck());

    expect(wrong.error?.code).toBe("UNAUTHENTICATED");
    // Down to the message: a refusal that distinguished "no header" from "wrong
    // value" would be an oracle for an endpoint anybody can find in a
    // checked-in `vercel.json` (§15, §79, CODING_STANDARDS 7.2).
    expect(wrong.error?.message).toBe(absent.error?.message);
  });

  it("refuses the right secret under the wrong scheme", async () => {
    // Vercel sends `Bearer <secret>`, so the bare value is not what a real
    // invocation looks like and must not be accepted as one.
    const response = await recheck(serverEnv().CRON_SECRET!);

    expect(response.status).toBe(401);
  });

  it("checks nothing and writes nothing when it refuses", async () => {
    const domain = await pendingDomain();

    dns.answer = published(domain.token);

    await recheck();

    expect(dns.names).toEqual([]);
    expect(provider.hostnames).toEqual([]);
    expect(await rowById(domain.id)).toMatchObject({
      status: "PENDING_VERIFICATION",
      verificationAttempts: 0,
    });
  });

  it("carries §86's correlation id on the refusal", async () => {
    const response = await recheck();

    expect(response.headers.get(CORRELATION_HEADER)).toBe(CORRELATION_ID);
    expect((await bodyOf(response)).error?.correlationId).toBe(CORRELATION_ID);
  });

  it("answers the scheduler's own request", async () => {
    const response = await asScheduler();

    expect(response.status).toBe(200);
  });
});

describe("a run verifies and activates a now-passing domain (criterion 3)", () => {
  it("proves the DNS and registers the hostname with the host in one run", async () => {
    const domain = await pendingDomain();

    dns.answer = published(domain.token);

    const report = await reportOf(await asScheduler());

    expect(dns.names).toEqual(["_vercel.mis.sanroque.gov.ph"]);
    expect(provider.hostnames).toEqual([CUSTOM_HOSTNAME]);
    expect(report.transitions).toEqual([
      {
        domainId: domain.id,
        municipalityId: sanRoqueId,
        hostname: CUSTOM_HOSTNAME,
        action: "VERIFY",
        outcome: "ACTIVATED",
        reason: null,
      },
    ]);
    expect(await rowById(domain.id)).toMatchObject({
      status: "ACTIVE",
      isVerified: true,
      isActive: true,
      verificationFailureReason: null,
      activationFailureReason: null,
    });
  });

  /**
   * **The point of the ticket**, and asked of the resolver rather than the row:
   * a domain whose record landed overnight is serving its municipality by the
   * time anybody looks, with nobody having pressed anything.
   */
  it("resolves no tenant before the run and the municipality after it", async () => {
    const domain = await pendingDomain();

    dns.answer = published(domain.token);

    expect(await resolveTenant(db, CUSTOM_HOSTNAME, HOSTNAME_CONFIG)).toMatchObject({
      kind: "NO_TENANT",
      reason: "UNKNOWN_HOSTNAME",
    });

    await asScheduler();

    expect(await resolveTenant(db, CUSTOM_HOSTNAME, HOSTNAME_CONFIG)).toMatchObject({
      kind: "TENANT",
      tenant: { municipalityId: sanRoqueId, hostname: CUSTOM_HOSTNAME },
    });
  });

  it("leaves a domain whose record is still missing as a claim", async () => {
    const domain = await pendingDomain();

    const report = await reportOf(await asScheduler());

    expect(report.transitions[0]).toMatchObject({
      outcome: "PENDING",
      reason: "NO_DNS_RECORD",
    });
    expect(await rowById(domain.id)).toMatchObject({
      status: "PENDING_VERIFICATION",
      isVerified: false,
      isActive: false,
      verificationFailureReason: "NO_DNS_RECORD",
      verificationAttempts: 1,
    });
  });

  it("flushes the tenant's cached reads for a domain it changed (ADR-0004)", async () => {
    const domain = await pendingDomain();

    dns.answer = published(domain.token);
    cache.revalidated = [];

    await asScheduler();

    expect(cache.revalidated).toContain(tenantCacheTag(sanRoqueId));
  });
});

describe("a run retries a provider failure alone (criterion 4)", () => {
  it("calls the host again without a further DNS lookup", async () => {
    const domain = await darkDomain();

    // Due again: the first activation attempt was a moment ago, so move it back
    // past the first backoff step.
    await attempted(domain.id, { activationAttemptedAt: ago(2 * HOUR) });
    dns.names = [];
    provider.hostnames = [];
    provider.outcome = { kind: "REGISTERED" };

    const report = await reportOf(await asScheduler());

    // Criterion 4, and the whole of it: the proof is stored and still true, so
    // nothing looked anything up.
    expect(dns.names).toEqual([]);
    expect(provider.hostnames).toEqual([CUSTOM_HOSTNAME]);
    expect(report.transitions[0]).toMatchObject({
      action: "ACTIVATE",
      outcome: "ACTIVATED",
    });
    expect(await rowById(domain.id)).toMatchObject({ status: "ACTIVE", isActive: true });
  });

  it("records the host's answer and leaves the proof standing when it refuses again", async () => {
    const domain = await darkDomain();

    await attempted(domain.id, { activationAttemptedAt: ago(2 * HOUR) });
    dns.names = [];
    provider.outcome = {
      kind: "REJECTED",
      reason: "OWNED_ELSEWHERE",
      detail: "Domain is already in use by another project",
      records: [],
    };

    const report = await reportOf(await asScheduler());

    expect(dns.names).toEqual([]);
    expect(report.transitions[0]).toMatchObject({
      action: "ACTIVATE",
      outcome: "DARK",
      reason: "OWNED_ELSEWHERE",
    });
    expect(await rowById(domain.id)).toMatchObject({
      // The proof is not revoked. Nothing in this phase un-verifies a domain.
      status: "VERIFIED",
      isVerified: true,
      isActive: false,
      activationFailureReason: "OWNED_ELSEWHERE",
      verificationFailureReason: null,
    });
  });

  it("counts the two halves against their own columns", async () => {
    const domain = await darkDomain();

    await attempted(domain.id, {
      // Nine checks were needed to prove the DNS, which must not eat into the
      // host's budget: the two failures have nothing to do with each other.
      verificationAttempts: DOMAIN_RECHECK_MAX_ATTEMPTS - 1,
      activationAttemptedAt: ago(2 * HOUR),
    });
    provider.outcome = { kind: "REGISTERED" };

    const report = await reportOf(await asScheduler());

    expect(report.transitions[0]).toMatchObject({ action: "ACTIVATE", outcome: "ACTIVATED" });
  });
});

describe("attempts are backed off (criterion 5)", () => {
  it("leaves a domain checked inside its wait untouched, and looks nothing up", async () => {
    const domain = await pendingDomain();

    dns.answer = published(domain.token);
    await attempted(domain.id, {
      verificationAttempts: 1,
      verificationCheckedAt: ago(30 * MINUTE),
    });
    dns.names = [];

    const report = await reportOf(await asScheduler());

    // Proven by the boundary *not* being called rather than by reading a
    // column, which is how #138 and #139 prove their own floors.
    expect(dns.names).toEqual([]);
    expect(report).toMatchObject({ candidates: 1, waiting: 1, transitions: [] });
    expect(await rowById(domain.id)).toMatchObject({ verificationAttempts: 1 });
  });

  it("checks it once the wait has expired", async () => {
    const domain = await pendingDomain();

    dns.answer = published(domain.token);
    await attempted(domain.id, {
      verificationAttempts: 1,
      verificationCheckedAt: ago(2 * HOUR),
    });

    const report = await reportOf(await asScheduler());

    expect(report).toMatchObject({ candidates: 1, waiting: 0 });
    expect(dns.names).toEqual(["_vercel.mis.sanroque.gov.ph"]);
    expect(await rowById(domain.id)).toMatchObject({ status: "ACTIVE" });
  });

  it("waits longer after each failure", async () => {
    const domain = await pendingDomain();

    // Four attempts means an eight-hour wait, so six hours ago is still inside
    // it — where one attempt's hour would have been long expired.
    await attempted(domain.id, {
      verificationAttempts: 4,
      verificationCheckedAt: ago(6 * HOUR),
    });

    expect(await reportOf(await asScheduler())).toMatchObject({ waiting: 1, transitions: [] });

    await attempted(domain.id, { verificationCheckedAt: ago(9 * HOUR) });

    expect(await reportOf(await asScheduler())).toMatchObject({ waiting: 0 });
  });
});

describe("a domain that exhausts its attempts gives up visibly (criterion 6)", () => {
  it("moves the status, keeps the reason, and leaves the booleans alone", async () => {
    const domain = await pendingDomain();

    await attempted(domain.id, {
      verificationAttempts: DOMAIN_RECHECK_MAX_ATTEMPTS,
      verificationCheckedAt: ago(48 * HOUR),
    });
    await db
      .update(municipalityDomains)
      .set({ verificationFailureReason: "TOKEN_MISMATCH" })
      .where(eq(municipalityDomains.id, domain.id));

    const report = await reportOf(await asScheduler());

    expect(report.transitions[0]).toMatchObject({
      action: "GIVE_UP",
      outcome: "GAVE_UP",
      reason: "TOKEN_MISMATCH",
    });

    const row = await rowById(domain.id);

    expect(row).toMatchObject({
      // Distinguishable from pending, which is the whole of criterion 6.
      status: "VERIFICATION_ABANDONED",
      // And the last failure reason retained, so the thing they have to fix is
      // still on the row.
      verificationFailureReason: "TOKEN_MISMATCH",
      // The two columns tenant resolution reads have **not** moved. Giving up
      // is a fact about the schedule, not about the hostname.
      isVerified: false,
      isActive: false,
    });
    expect(row.verificationGivenUpAt).not.toBeNull();
    // No lookup: there was nothing left to ask.
    expect(dns.names).toEqual([]);
  });

  it("gives up on the activation half without revoking the proof", async () => {
    const domain = await darkDomain();

    await attempted(domain.id, {
      activationAttempts: DOMAIN_RECHECK_MAX_ATTEMPTS,
      activationAttemptedAt: ago(48 * HOUR),
    });
    provider.hostnames = [];

    const report = await reportOf(await asScheduler());

    expect(report.transitions[0]).toMatchObject({
      action: "GIVE_UP",
      outcome: "GAVE_UP",
      reason: "PROVIDER_UNAVAILABLE",
    });
    expect(provider.hostnames).toEqual([]);
    expect(await rowById(domain.id)).toMatchObject({
      status: "ACTIVATION_ABANDONED",
      // Proven, and still proven. Telling an administrator their verification
      // was abandoned when it succeeded is how they lose a day (#139).
      isVerified: true,
      isActive: false,
      activationFailureReason: "PROVIDER_UNAVAILABLE",
      verificationFailureReason: null,
    });
  });

  it("does not retry a given-up domain on a later run (criterion 7)", async () => {
    const domain = await pendingDomain();

    await attempted(domain.id, {
      verificationAttempts: DOMAIN_RECHECK_MAX_ATTEMPTS,
      verificationCheckedAt: ago(48 * HOUR),
    });
    await asScheduler();

    const before = await rowById(domain.id);

    dns.answer = published(domain.token);
    dns.names = [];
    provider.hostnames = [];

    const second = await reportOf(await asScheduler());

    // Not merely skipped — not selected at all.
    expect(second).toMatchObject({ candidates: 0, waiting: 0, transitions: [] });
    expect(dns.names).toEqual([]);
    expect(provider.hostnames).toEqual([]);
    expect(await rowById(domain.id)).toEqual(before);
  });

  it("writes one give-up however many runs race, and one audit entry", async () => {
    const domain = await pendingDomain();

    await attempted(domain.id, {
      verificationAttempts: DOMAIN_RECHECK_MAX_ATTEMPTS,
      verificationCheckedAt: ago(48 * HOUR),
    });

    await asScheduler();
    await asScheduler();

    const entries = (await auditRowsFor(sanRoqueId)).filter(
      (entry) => entry.action === "municipality_domain.verification_abandoned",
    );

    expect(entries).toHaveLength(1);
  });
});

describe("a forced check returns a given-up domain to the loop (criterion 7)", () => {
  const verify = (id: string) =>
    VERIFY(
      new Request(`http://${SAN_ROQUE_HOST}/api/domains/${id}/verify`, { method: "POST" }),
      { params: Promise.resolve({ id }) } as RouteContext<"/api/domains/[id]/verify">,
    );

  it("bypasses the minimum interval, clears the give-up, and restarts the count", async () => {
    const domain = await pendingDomain();

    await attempted(domain.id, {
      verificationAttempts: DOMAIN_RECHECK_MAX_ATTEMPTS,
      // A moment ago, so #138's sixty-second floor would ordinarily refuse to
      // look anything up. The give-up is the one exception (the ticket's second
      // decision).
      verificationCheckedAt: ago(MINUTE / 2),
    });
    await asScheduler();

    expect(await rowById(domain.id)).toMatchObject({ status: "VERIFICATION_ABANDONED" });

    await signInAtSanRoque();
    dns.names = [];

    await verify(domain.id);

    expect(dns.names).toEqual(["_vercel.mis.sanroque.gov.ph"]);
    expect(await rowById(domain.id)).toMatchObject({
      status: "PENDING_VERIFICATION",
      verificationGivenUpAt: null,
      // One, not eleven and not zero: this check is itself an attempt, and a
      // domain re-entering the loop on eleven would be given up on by the very
      // next sweep.
      verificationAttempts: 1,
    });
  });

  it("puts it back in front of the schedule, which checks it again", async () => {
    const domain = await pendingDomain();

    await attempted(domain.id, {
      verificationAttempts: DOMAIN_RECHECK_MAX_ATTEMPTS,
      verificationCheckedAt: ago(MINUTE / 2),
    });
    await asScheduler();

    await signInAtSanRoque();
    await verify(domain.id);

    // The record lands, and the next sweep is the one that finds it — nobody
    // presses anything again.
    dns.answer = published(domain.token);
    await attempted(domain.id, { verificationCheckedAt: ago(2 * HOUR) });

    const report = await reportOf(await asScheduler());

    expect(report).toMatchObject({ candidates: 1, waiting: 0 });
    expect(await rowById(domain.id)).toMatchObject({ status: "ACTIVE", isActive: true });
  });

  it("only spends the exception once", async () => {
    const domain = await darkDomain();

    await attempted(domain.id, {
      activationAttempts: DOMAIN_RECHECK_MAX_ATTEMPTS,
      activationAttemptedAt: ago(48 * HOUR),
    });
    await asScheduler();

    expect(await rowById(domain.id)).toMatchObject({ status: "ACTIVATION_ABANDONED" });

    await signInAtSanRoque();
    provider.outcome = { kind: "UNAVAILABLE", detail: "socket hang up" };
    provider.hostnames = [];

    // The forced attempt: the give-up is cleared and the host is asked.
    await verify(domain.id);

    expect(provider.hostnames).toEqual([CUSTOM_HOSTNAME]);
    expect(await rowById(domain.id)).toMatchObject({
      status: "VERIFIED",
      verificationGivenUpAt: null,
      activationAttempts: 1,
    });

    // A second press immediately afterwards is back under the ordinary floor,
    // so the control cannot be held down to drive the host's API.
    provider.hostnames = [];
    await verify(domain.id);

    expect(provider.hostnames).toEqual([]);
  });
});

describe("a platform subdomain takes no part in any of it (criterion 8)", () => {
  it("is byte-identical after a run", async () => {
    const before = await rowByHostname(SAN_ROQUE_SUBDOMAIN);

    // A custom domain beside it, so the run has real work to do rather than
    // finding nothing and trivially touching nothing.
    const domain = await pendingDomain();

    dns.answer = published(domain.token);

    await asScheduler();

    expect(await rowById(domain.id)).toMatchObject({ status: "ACTIVE" });
    expect(await rowByHostname(SAN_ROQUE_SUBDOMAIN)).toEqual(before);
  });

  /**
   * The hazard #12's comment names, stated as the thing it would actually look
   * like. A platform subdomain is `is_verified: true` with a **null
   * `verified_at`** — verified by construction, because the platform answers for
   * its own root domain — so a job that read that null as "never verified"
   * would take every tenant in the deployment off the air at once.
   */
  it("still has a null verified_at, and still resolves its tenant", async () => {
    const before = await rowByHostname(SAN_ROQUE_SUBDOMAIN);

    expect(before).toMatchObject({ isVerified: true, isActive: true });
    expect(before.verifiedAt).toBeNull();

    await asScheduler();
    await asScheduler();

    expect(await resolveTenant(db, SAN_ROQUE_SUBDOMAIN, HOSTNAME_CONFIG)).toMatchObject({
      kind: "TENANT",
      tenant: { municipalityId: sanRoqueId, hostname: SAN_ROQUE_SUBDOMAIN },
    });
  });

  it("is never even selected as a candidate", async () => {
    // Every municipality the seed creates has one, so a run with no custom
    // domains at all must find nothing rather than finding them.
    const report = await reportOf(await asScheduler());

    expect(report).toMatchObject({ candidates: 0, waiting: 0, transitions: [] });
  });

  it("is not given up on, whatever a would-be exhausted row says", async () => {
    // The columns are `CUSTOM_DOMAIN`'s and a platform subdomain should never
    // carry them. Written here anyway, because "the filter is in the predicate"
    // has to hold for a row somebody put in a strange state — that is the
    // difference between a filter and a comment.
    const before = await rowByHostname(SAN_ROQUE_SUBDOMAIN);

    await db
      .update(municipalityDomains)
      .set({ verificationAttempts: DOMAIN_RECHECK_MAX_ATTEMPTS, isActive: false })
      .where(eq(municipalityDomains.id, before.id));

    const report = await reportOf(await asScheduler());

    expect(report).toMatchObject({ candidates: 0, transitions: [] });
    expect(await rowByHostname(SAN_ROQUE_SUBDOMAIN)).toMatchObject({
      status: "ACTIVE",
      isVerified: true,
      verificationGivenUpAt: null,
    });
  });
});

describe("what a run records (criteria 9 and 10)", () => {
  /**
   * The suite runs at `LOG_LEVEL=warn` (`.env.test.example`), so what is
   * observable here is exactly the half of criterion 9 that matters to an
   * operator: the per-domain lines, at `warn` and `error`. The run's own
   * `started`/`finished` summary is `info` and is deliberately not asserted
   * against a level this suite does not emit — raising the level for one file
   * would make every other line in it noise.
   */
  it("logs the hostname it checked and why the failure failed", async () => {
    await pendingDomain();

    await asScheduler();

    expect(logRecords()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          level: "warn",
          message: "Scheduled re-check did not move a domain",
          hostname: CUSTOM_HOSTNAME,
          municipalityId: sanRoqueId,
          action: "VERIFY",
          outcome: "PENDING",
          reason: "NO_DNS_RECORD",
        }),
      ]),
    );
  });

  it("logs a resolver failure as ours, at error", async () => {
    await pendingDomain();
    dns.answer = { kind: "LOOKUP_FAILED", detail: "SERVFAIL" };

    await asScheduler();

    expect(logRecords()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          level: "error",
          message: "Scheduled re-check could not be performed for a domain",
          reason: "LOOKUP_FAILED",
        }),
      ]),
    );
  });

  it("shares one correlation id across everything a run did (§86)", async () => {
    await pendingDomain();
    await pendingDomain("portal.sanroque.gov.ph");
    logLines = [];

    await asScheduler();

    const runLines = logRecords().filter((line) =>
      String(line.message).startsWith("Scheduled"),
    );
    const ids = new Set(runLines.map((line) => line.correlationId));

    // Two domains, two lines, and **one** id — the invocation's, which the
    // proxy minted and the run carries through. That is what makes the sweep
    // readable as one thing across several tenants.
    expect(runLines).toHaveLength(2);
    expect([...ids]).toEqual([CORRELATION_ID]);
  });

  it("stamps the same id on the audit rows it wrote (§86)", async () => {
    const domain = await pendingDomain();

    dns.answer = published(domain.token);

    const response = await asScheduler();

    // The whole point of taking the id from the request rather than minting a
    // second one: the trail, the log and the response a person is holding all
    // quote the same id.
    expect(response.headers.get(CORRELATION_HEADER)).toBe(CORRELATION_ID);

    const entries = (await auditRowsFor(sanRoqueId)).filter(
      (entry) => entry.entityId === domain.id && entry.actorId === null,
    );

    expect(entries).not.toHaveLength(0);

    for (const entry of entries) {
      expect(entry.correlationId).toBe(CORRELATION_ID);
    }
  });

  it("audits its transitions with a null actor and the recorded role", async () => {
    const domain = await pendingDomain();

    dns.answer = published(domain.token);

    await asScheduler();

    const entries = (await auditRowsFor(sanRoqueId)).filter(
      (entry) => entry.entityId === domain.id && entry.actorId === null,
    );

    // The verify and the activation, both actor-less: §46 asks for the actor and
    // the capacity, and the honest answer to the first is nobody.
    expect(entries.map((entry) => entry.action)).toEqual([
      "municipality_domain.verified",
      "municipality_domain.activated",
    ]);

    for (const entry of entries) {
      expect(entry.actorId).toBeNull();
      expect(entry.actorRole).toBe("scheduled_job");
      expect(entry.municipalityId).toBe(sanRoqueId);
      // A background job has no client behind it, which `AuditRequestContext`
      // already allows in as many words.
      expect(entry.ipAddress).toBeNull();
      expect(entry.userAgent).toBeNull();
    }
  });

  it("files the give-up against the municipality, with the reason on both sides", async () => {
    const domain = await pendingDomain();

    await attempted(domain.id, {
      verificationAttempts: DOMAIN_RECHECK_MAX_ATTEMPTS,
      verificationCheckedAt: ago(48 * HOUR),
      });
    await db
      .update(municipalityDomains)
      .set({ verificationFailureReason: "NO_TXT_RECORD" })
      .where(eq(municipalityDomains.id, domain.id));

    await asScheduler();

    const [entry] = (await auditRowsFor(sanRoqueId)).filter(
      (one) => one.action === "municipality_domain.verification_abandoned",
    );

    expect(entry).toMatchObject({ actorId: null, actorRole: "scheduled_job" });
    // Exactly two columns moved, which is the entry's whole claim: the status
    // and the marker. `buildAuditDiff` records only what changed, so the
    // *absence* of the four columns below from `changed_fields` is the
    // assertion — a give-up that had touched `is_verified`, `is_active` or
    // either failure reason would name them here.
    expect(entry!.changedFields).toEqual(["status", "verificationGivenUpAt"]);
    expect(entry!.previousValues).toMatchObject({ status: "PENDING_VERIFICATION" });
    expect(entry!.newValues).toMatchObject({ status: "VERIFICATION_ABANDONED" });

    // And the reason is retained on the row, which is where criterion 6 asks
    // for it: the thing the municipality still has to fix did not move either.
    expect(await rowById(domain.id)).toMatchObject({
      verificationFailureReason: "NO_TXT_RECORD",
    });
  });
});

describe("a run reaches every tenant", () => {
  it("acts on two municipalities' domains under their own tenant predicates", async () => {
    const [, exampleCity] = DEMO_MUNICIPALITIES;
    const [other] = await db
      .select({ id: municipalities.id })
      .from(municipalities)
      .where(eq(municipalities.psgcCode, exampleCity!.municipality.psgcCode!));

    const mine = await pendingDomain();

    // The second tenant's row, inserted directly: what is being tested is that
    // the sweep reaches it and files its audit entry against *its* municipality,
    // not the registration path #137 already covers.
    await db.insert(municipalityDomains).values({
      municipalityId: other!.id,
      hostname: "mis.examplecity.gov.ph",
      domainType: "CUSTOM_DOMAIN",
      isPrimary: false,
      isVerified: false,
      isActive: false,
      status: "PENDING_VERIFICATION",
      verificationToken: "a-token-for-example-city",
    });

    const theirs = await rowByHostname("mis.examplecity.gov.ph");

    const report = await reportOf(await asScheduler());

    expect(
      report.transitions.map((one) => [one.hostname, one.municipalityId]).sort(),
    ).toEqual(
      [
        [CUSTOM_HOSTNAME, sanRoqueId],
        ["mis.examplecity.gov.ph", other!.id],
      ].sort(),
    );

    // Each entry against its own tenant, which is what the per-domain context
    // is for: one context reused across the run would have filed both here.
    const theirEntries = await auditRowsFor(other!.id);

    expect(theirEntries.map((entry) => entry.entityId)).toEqual([theirs.id]);
    expect((await auditRowsFor(sanRoqueId)).map((entry) => entry.entityId)).toContain(
      mine.id,
    );
  });
});

describe("a run that changes nothing invalidates nothing (ADR-0004)", () => {
  it("does not flush a tenant whose domain it only backed off", async () => {
    const domain = await pendingDomain();

    await attempted(domain.id, {
      verificationAttempts: 1,
      verificationCheckedAt: ago(30 * MINUTE),
    });
    cache.revalidated = [];

    await asScheduler();

    expect(cache.revalidated).toEqual([]);
  });

  /**
   * The case this file deliberately does **not** contain, written down so it is
   * not added later as a bug.
   *
   * A domain that reached #138's or #139's sixty-second floor and answered from
   * its stored result is a no-write the flush must skip, and the run's `wrote`
   * plumbing handles it — but **the sweep cannot produce one**. Its first
   * backoff step is an hour, so any domain it finds due was last attempted at
   * least an hour ago and is long past a sixty-second floor. Setting up that
   * scenario would mean a timestamp that is simultaneously over an hour old and
   * under a minute old.
   *
   * So the no-write conditioning is defensive rather than load-bearing on this
   * path, the reachable half of it is the backed-off case above, and the
   * relationship the argument rests on is pinned as arithmetic in
   * `tests/unit/domain-recheck-schedule.test.ts` ("is far above #138's
   * on-demand floor").
   */
  it("acts on no domain that is still inside the on-demand floor", async () => {
    const domain = await darkDomain();

    // A moment ago: inside both floors, and therefore also inside the sweep's
    // own backoff. The run must leave it entirely alone rather than reach it
    // and write nothing.
    await attempted(domain.id, {
      activationAttempts: 1,
      activationAttemptedAt: new Date(),
    });
    provider.hostnames = [];
    cache.revalidated = [];

    const report = await reportOf(await asScheduler());

    expect(provider.hostnames).toEqual([]);
    expect(report).toMatchObject({ candidates: 1, waiting: 1, transitions: [] });
    expect(cache.revalidated).toEqual([]);
  });

  it("flushes only the tenant it changed when two are candidates", async () => {
    const [, exampleCity] = DEMO_MUNICIPALITIES;
    const [other] = await db
      .select({ id: municipalities.id })
      .from(municipalities)
      .where(eq(municipalities.psgcCode, exampleCity!.municipality.psgcCode!));

    const mine = await pendingDomain();

    await db.insert(municipalityDomains).values({
      municipalityId: other!.id,
      hostname: "mis.examplecity.gov.ph",
      domainType: "CUSTOM_DOMAIN",
      isPrimary: false,
      isVerified: false,
      isActive: false,
      status: "PENDING_VERIFICATION",
      verificationToken: "a-token-for-example-city",
    });

    // The other tenant's domain is backed off; mine is due and passes.
    await db
      .update(municipalityDomains)
      .set({ verificationAttempts: 1, verificationCheckedAt: ago(MINUTE) })
      .where(eq(municipalityDomains.hostname, "mis.examplecity.gov.ph"));

    dns.answer = published((await rowById(mine.id)).verificationToken!);
    cache.revalidated = [];

    await asScheduler();

    expect(cache.revalidated).toContain(tenantCacheTag(sanRoqueId));
    expect(cache.revalidated).not.toContain(tenantCacheTag(other!.id));
  });
});

/**
 * The races the review found, each of which ends with a municipality's domain
 * in a state nobody can see or act on. Driven by writing the row into the state
 * the loser of the race would have read, then letting the real handler commit
 * over it — which is what the two predicates have to refuse.
 */
describe("a write never lands on a row that moved underneath it", () => {
  const verify = (id: string) =>
    VERIFY(
      new Request(`http://${SAN_ROQUE_HOST}/api/domains/${id}/verify`, { method: "POST" }),
      { params: Promise.resolve({ id }) } as RouteContext<"/api/domains/[id]/verify">,
    );

  /**
   * The one that takes a live portal dark.
   *
   * A passing check writes `DOMAIN_STATUS_BOOLEANS.VERIFIED`, whose `is_active`
   * is false. Two checks racing past `verifyDomain`'s early return — an
   * administrator's press beside a sweep, or the duplicated cron delivery
   * Vercel's own docs say to expect — let the winner activate the domain while
   * the loser is still in its lookup, and the loser must not then demote it.
   */
  it("a passing check does not demote a domain that is already serving", async () => {
    const domain = await pendingDomain();

    dns.answer = published(domain.token);

    // The winner: the sweep verifies and activates it.
    await asScheduler();

    const serving = await rowById(domain.id);

    expect(serving).toMatchObject({ status: "ACTIVE", isActive: true });
    expect(await resolveTenant(db, CUSTOM_HOSTNAME, HOSTNAME_CONFIG)).toMatchObject({
      kind: "TENANT",
    });

    // The loser, arriving late: put the row's clock back so the minimum
    // interval does not answer for it, and let the real handler run. It reads
    // the domain as verified-and-serving and has nothing to do — and even if it
    // did, the predicate refuses a write that would clear `is_active`.
    await attempted(domain.id, { verificationCheckedAt: ago(2 * HOUR) });
    await signInAtSanRoque();
    await verify(domain.id);

    expect(await rowById(domain.id)).toMatchObject({
      status: "ACTIVE",
      isVerified: true,
      isActive: true,
    });
    // Asked of the resolver, because that is what going dark means.
    expect(await resolveTenant(db, CUSTOM_HOSTNAME, HOSTNAME_CONFIG)).toMatchObject({
      kind: "TENANT",
      tenant: { municipalityId: sanRoqueId, hostname: CUSTOM_HOSTNAME },
    });
  });

  /**
   * The one that makes a domain invisible.
   *
   * A check decides whether it is the forced one from a row read *before* the
   * DNS lookup. If the sweep gives up in between, a write that left the marker
   * standing under `PENDING_VERIFICATION` would produce a row no later run ever
   * selects and whose screen says nothing is wrong.
   */
  it("a check that raced a give-up does not leave the marker under a pending status", async () => {
    const domain = await pendingDomain();

    await attempted(domain.id, {
      verificationAttempts: DOMAIN_RECHECK_MAX_ATTEMPTS,
      verificationCheckedAt: ago(48 * HOUR),
    });
    await asScheduler();

    const abandoned = await rowById(domain.id);

    expect(abandoned.status).toBe("VERIFICATION_ABANDONED");
    expect(abandoned.verificationGivenUpAt).not.toBeNull();

    // The loser's press now runs against the given-up row. It takes the forced
    // path — which is the *correct* resolution of this race — so the marker is
    // cleared and the status and the marker agree either way.
    await signInAtSanRoque();
    await verify(domain.id);

    const after = await rowById(domain.id);

    expect(after.status).toBe("PENDING_VERIFICATION");
    expect(after.verificationGivenUpAt).toBeNull();
    expect(after.verificationAttempts).toBe(1);

    // The property both halves of the race must end in: a row is either
    // given up on and says so, or is not and carries no marker. It is never
    // both, which is the state that hides a domain from every later run.
    expect(after.verificationGivenUpAt === null).toBe(
      after.status !== "VERIFICATION_ABANDONED" && after.status !== "ACTIVATION_ABANDONED",
    );

    // And it is back in the queue, which is what "invisible" would have cost.
    await attempted(domain.id, { verificationCheckedAt: ago(2 * HOUR) });

    expect(await reportOf(await asScheduler())).toMatchObject({ candidates: 1, waiting: 0 });
  });
});

describe("a run is bounded by its own invocation budget", () => {
  it("acts on no more than the action limit and reports what it deferred", async () => {
    const hostnames = Array.from(
      { length: DOMAIN_RECHECK_ACTION_LIMIT + 3 },
      (_unused, index) => `mis${index}.sanroque.gov.ph`,
    );

    for (const hostname of hostnames) {
      await pendingDomain(hostname);
    }

    const report = await reportOf(await asScheduler());

    expect(report.candidates).toBe(hostnames.length);
    expect(report.transitions).toHaveLength(DOMAIN_RECHECK_ACTION_LIMIT);
    expect(report.deferred).toBe(3);
    // Every DNS lookup the run made, and no more: the limit bounds the work
    // rather than only the report.
    expect(dns.names).toHaveLength(DOMAIN_RECHECK_ACTION_LIMIT);
  });

  /**
   * The starvation the review found, from the other direction: a backed-off
   * domain costs no I/O, so it must not consume an action slot. Otherwise a
   * handful of waiting domains fills every run and the due ones are never
   * reached.
   */
  it("does not let backed-off domains consume the budget", async () => {
    const waiting = Array.from(
      { length: DOMAIN_RECHECK_ACTION_LIMIT + 2 },
      (_unused, index) => `wait${index}.sanroque.gov.ph`,
    );

    for (const hostname of waiting) {
      const one = await pendingDomain(hostname);

      await attempted(one.id, {
        verificationAttempts: 1,
        verificationCheckedAt: ago(MINUTE),
      });
    }

    // One domain that is genuinely due, registered last so it sorts last by id
    // and would be cut off if the waiting rows had taken the slots.
    const due = await pendingDomain(CUSTOM_HOSTNAME);

    dns.answer = published(due.token);
    dns.names = [];

    const report = await reportOf(await asScheduler());

    expect(report.waiting).toBe(waiting.length);
    expect(report.deferred).toBe(0);
    expect(report.transitions).toHaveLength(1);
    expect(await rowById(due.id)).toMatchObject({ status: "ACTIVE" });
  });
});
