import { eq, sql } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  auditLogs,
  barangays,
  featureFlags,
  municipalities,
  municipalityDomains,
  pendingInvitations,
  systemSettings,
  users,
} from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

/**
 * Ticket #60 end to end (PRD §56.1, §21.3, §46, §85): a colleague joins by
 * email, and nobody hands anybody a password.
 *
 * It runs against the local Postgres through the real route handler, so §62's
 * pipeline, the permission and scope pairing (CODING_STANDARDS 1.3), the audit
 * row (§46) and the error contract (§85) are the production ones. Clerk is
 * faked at the SDK boundary (§16.1), in the shape
 * `tests/integration/barangay-administration.test.ts` uses, and the fake is
 * the *observed* Clerk rather than an idealized one — in particular it does
 * not refuse a second invitation for an address that already has one, because
 * the real API does not either. That is the whole reason
 * `clerk-invitations.ts` reads the pending list first.
 *
 * The audit module is faked too, and only for the case that needs it: §46's
 * row failing to write after Clerk has already accepted the invitation is a
 * two-system state no input to a healthy database produces.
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
  memberships: [] as {
    organization: { id: string };
    role: string;
    permissions: string[];
  }[],
  /**
   * The stand-in Clerk's organization state: who is in, and what is
   * outstanding. Keyed by organization, because the interesting question on
   * this surface is whether one municipality's invitation can touch another's.
   */
  members: new Map<string, Set<string>>(),
  invitations: [] as {
    id: string;
    organizationId: string;
    emailAddress: string;
    role: string;
    status: "pending" | "revoked";
    redirectUrl: string | undefined;
  }[],
  /** Set to make `createOrganizationInvitation` fail as something other than a refusal. */
  failWith: null as Error | null,
  nextId: 0,
}));

/** Set for the case about §84's other direction: the audit row failing. */
const audit = vi.hoisted(() => ({ failWith: null as Error | null }));

vi.mock("next/headers", () => ({
  headers: async () => request.headers,
}));

vi.mock("next/cache", () => ({
  revalidateTag: () => {},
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
 * Clerk's own answer for an address that already holds a membership, in the
 * shape the SDK throws it: a `ClerkAPIResponseError`'s `errors` array carrying
 * a `code`. Reproduced from a real 400 against the development instance, so
 * `isAlreadyAMember` is matched against what Clerk actually sends rather than
 * against what this suite would find convenient.
 */
function alreadyAMemberError(emailAddress: string): Error {
  return Object.assign(new Error("already a member"), {
    status: 400,
    errors: [
      {
        message: "already a member",
        long_message: `${emailAddress} is already a member of the organization.`,
        code: "already_a_member_in_organization",
      },
    ],
  });
}

vi.mock("@clerk/nextjs/server", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();

  return {
    ...actual,
    auth: async () => clerk.session,
    clerkClient: async () => ({
      users: {
        getUser: async (userId: string) => ({
          id: userId,
          publicMetadata: clerk.publicMetadata,
        }),
        getOrganizationMembershipList: async () => ({
          data: clerk.memberships,
          totalCount: clerk.memberships.length,
        }),
      },
      organizations: {
        getOrganizationInvitationList: async ({
          organizationId,
          status,
          limit,
          offset,
        }: {
          organizationId: string;
          status?: string[];
          limit: number;
          offset: number;
        }) => {
          const matching = clerk.invitations.filter(
            (invitation) =>
              invitation.organizationId === organizationId &&
              (status === undefined || status.includes(invitation.status)),
          );

          return {
            data: matching.slice(offset, offset + limit),
            totalCount: matching.length,
          };
        },
        createOrganizationInvitation: async (params: {
          organizationId: string;
          emailAddress: string;
          role: string;
          redirectUrl?: string;
        }) => {
          if (clerk.failWith !== null) {
            throw clerk.failWith;
          }

          if (clerk.members.get(params.organizationId)?.has(params.emailAddress)) {
            throw alreadyAMemberError(params.emailAddress);
          }

          // Clerk's observed behaviour, and the reason this route reads the
          // pending list first: a second invitation for an address that
          // already has one *succeeds*, revoking the earlier one.
          for (const invitation of clerk.invitations) {
            if (
              invitation.organizationId === params.organizationId &&
              invitation.emailAddress === params.emailAddress &&
              invitation.status === "pending"
            ) {
              invitation.status = "revoked";
            }
          }

          const issued = {
            id: `orginv_${++clerk.nextId}`,
            organizationId: params.organizationId,
            emailAddress: params.emailAddress,
            role: params.role,
            status: "pending" as const,
            redirectUrl: params.redirectUrl,
            // Clerk sends milliseconds since the epoch, and the value has to be
            // **relative to now** rather than a fixed date. `inviteUser` prunes this
            // municipality's expired rows in the same transaction that writes the
            // invitation (ADR-0017), against the real clock — so a hardcoded expiry
            // becomes a row that is written and immediately pruned the moment that
            // date passes, and every assertion about the pending row starts failing
            // on a day nobody changed any code. A literal "2026-10-10" did exactly
            // that. Clerk itself always issues an invitation that expires in the
            // future, so this is also the more faithful stand-in.
            expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
          };

          clerk.invitations.push(issued);

          return issued;
        },
      },
    }),
  };
});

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
const { USER_INVITATION_ENTITY_TYPE, USER_INVITED } = await import("@/modules/users");
const { POST: INVITE } = await import("@/app/api/users/invitations/route");
const { mirrorMembership } = await import("../helpers/mirror");
const { NextRequest } = await import("next/server");

const CORRELATION_ID = "2d8e3f56-3c8f-4a1b-8d42-5f8b3e6c9f21";

const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";

const MUNICIPAL_ADMIN = "org:municipal_admin";
const BARANGAY_ADMIN = "org:barangay_admin";

const INVITE_PERMISSION = "org:user:invite";
const READ_PERMISSION = "org:user:read";

const ACTOR = "user_2admin";
const INVITEE = "ana.reyes@sanroque.gov.ph";

const futureExpiry = () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

let sanRoqueId = "";
let exampleCityId = "";
let sanRoqueBarangayId = "";
let sanRoqueInactiveBarangayId = "";
let exampleCityBarangayId = "";

type ErrorBody = {
  error: {
    code: string;
    message: string;
    correlationId: string;
    fieldErrors?: Record<string, string>;
  };
};

type InvitationBody = {
  data?: {
    id: string;
    emailAddress: string;
    role: string;
    expiresAt: string;
  };
};

function beginRequest(host: string, inbound: Record<string, string> = {}): void {
  const headers = trustedRequestHeaders(
    new NextRequest(`http://${host}/api/users/invitations`, {
      headers: new Headers({
        host,
        "user-agent": "vitest",
        "x-forwarded-for": "203.0.113.9",
        // Whatever a caller sent under the names the proxy sets for itself
        // (§80, CODING_STANDARDS 2.2). Empty for every request but the one
        // case that spoofs a tenant.
        ...inbound,
      }),
    }),
  );

  headers.set(CORRELATION_HEADER, CORRELATION_ID);

  request.scope = {};
  request.headers = headers;
}

/**
 * A signed-in member of one municipality, on that municipality's own hostname
 * — the only way a request to this surface exists (§14, CODING_STANDARDS 1.1).
 */
async function signIn(options: {
  host: string;
  organizationId: string;
  role?: string;
  permissions?: string[];
  inbound?: Record<string, string>;
  barangayId?: string | null;
}): Promise<void> {
  beginRequest(options.host, options.inbound);
  clerk.session = {
    userId: ACTOR,
    orgId: options.organizationId,
    orgRole: options.role ?? MUNICIPAL_ADMIN,
    orgPermissions: options.permissions ?? [INVITE_PERMISSION, READ_PERMISSION],
  };
  clerk.publicMetadata = {};

  await mirrorMembership(db, {
    municipalityId: options.organizationId === SAN_ROQUE_ORG ? sanRoqueId : exampleCityId,
    clerkOrgId: options.organizationId,
    clerkUserId: ACTOR,
    role: options.role ?? MUNICIPAL_ADMIN,
    barangayId: options.barangayId ?? null,
  });
}

/** San Roque's own administrator, holding §21.3's invite grant. */
const asSanRoqueAdmin = (permissions?: string[]) =>
  signIn({ host: SAN_ROQUE_HOST, organizationId: SAN_ROQUE_ORG, permissions });

/**
 * The `Host` header is set, and that is load-bearing rather than tidy.
 *
 * `tenantOrigin` reads the headers, because `request.url` names the host the
 * *server* is listening on rather than the one the request arrived on. A
 * `Request` built from a URL alone carries no `Host` at all, so a harness that
 * left it out would be asserting against a request no deployment produces —
 * which is how the redirect in the invitation came to be wrong in a build
 * whose tests were green (#65).
 */
const invite = (body: unknown, host = SAN_ROQUE_HOST) =>
  INVITE(
    new Request(`http://${host}/api/users/invitations`, {
      method: "POST",
      headers: { "content-type": "application/json", host },
      body: JSON.stringify(body),
    }),
  );

const inviteInput = (overrides: Record<string, unknown> = {}) => ({
  emailAddress: INVITEE,
  role: BARANGAY_ADMIN,
  ...overrides,
});

const pendingRows = () =>
  db.select().from(pendingInvitations).orderBy(pendingInvitations.createdAt);

const invitationAudit = () =>
  db
    .select()
    .from(auditLogs)
    .where(eq(auditLogs.entityType, USER_INVITATION_ENTITY_TYPE))
    .orderBy(auditLogs.createdAt, auditLogs.id);

const pendingFor = (organizationId: string) =>
  clerk.invitations.filter(
    (invitation) =>
      invitation.organizationId === organizationId && invitation.status === "pending",
  );

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
});

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings}, ${featureFlags}, ${barangays} cascade`,
  );
  await seed(db);

  audit.failWith = null;
  clerk.session = {
    userId: null,
    orgId: undefined,
    orgRole: undefined,
    orgPermissions: undefined,
  };
  clerk.publicMetadata = {};
  clerk.memberships = [];
  clerk.members = new Map();
  clerk.invitations = [];
  clerk.failWith = null;
  clerk.nextId = 0;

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

  await db.delete(users);

  // By status rather than by position: the seed ships each municipality with an
  // inactive barangay of its own (§55), and #66's refusals turn on exactly that
  // difference.
  const [sanRoqueRoster, exampleCityRoster] = await Promise.all(
    [sanRoqueId, exampleCityId].map((municipalityId) =>
      db
        .select({ id: barangays.id, status: barangays.status })
        .from(barangays)
        .where(eq(barangays.municipalityId, municipalityId)),
    ),
  );

  sanRoqueBarangayId = sanRoqueRoster!.find((row) => row.status === "ACTIVE")!.id;
  sanRoqueInactiveBarangayId = sanRoqueRoster!.find((row) => row.status === "INACTIVE")!.id;
  exampleCityBarangayId = exampleCityRoster!.find((row) => row.status === "ACTIVE")!.id;
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
  await closeClient(transactionalDb());
});

describe("inviting a colleague instead of creating one (§56.1)", () => {
  it("issues a Clerk invitation for the hostname's own organization", async () => {
    await asSanRoqueAdmin();

    const response = await invite(inviteInput());
    const { data } = (await response.json()) as InvitationBody;

    expect(response.status).toBe(201);
    expect(data).toMatchObject({
      emailAddress: INVITEE,
      role: BARANGAY_ADMIN,
    });
    // The organization is San Roque's, and the administrator named none.
    expect(pendingFor(SAN_ROQUE_ORG)).toHaveLength(1);
    expect(pendingFor(EXAMPLE_CITY_ORG)).toHaveLength(0);
    expect(pendingFor(SAN_ROQUE_ORG)[0]).toMatchObject({
      emailAddress: INVITEE,
      role: BARANGAY_ADMIN,
      // Their own municipality's sign-up page, not the platform's hostname
      // (§56.1), on the port and scheme the request actually arrived on. The
      // link is the whole of the invitation as far as the invitee is
      // concerned: one naming an origin nothing serves, or a page that mounts
      // no sign-up form, is an invitation that cannot be accepted (#65).
      redirectUrl: `http://${SAN_ROQUE_HOST}/sign-up`,
    });
  });

  /**
   * #141, criterion 5: the invitation names the municipality's **primary**
   * hostname, not the one the request arrived on.
   *
   * §56.1's invitation is the one thing MICS sends that carries a whole URL, so
   * it is where "primary stops being an inert flag" becomes observable. The
   * administrator is working on the platform subdomain; their colleague is sent
   * to the address the municipality calls theirs.
   *
   * And the scheme and the port still come from the request, because it arrived
   * on one of *this municipality's* hostnames — which is the resolution of
   * criteria 5 and 6, argued on `tenantOrigin`. Without it this link would read
   * `https://mis.sanroque.gov.ph`, portless and over TLS nothing local speaks:
   * #65's dead invitation, reintroduced by the ticket that forbade it.
   */
  it("sends the invitee to the municipality's primary hostname, not the one it was reached on", async () => {
    await asSanRoqueAdmin();

    await db
      .update(municipalityDomains)
      .set({ isPrimary: false })
      .where(eq(municipalityDomains.municipalityId, sanRoqueId));
    await db.insert(municipalityDomains).values({
      municipalityId: sanRoqueId,
      hostname: "mis.sanroque.gov.ph",
      domainType: "CUSTOM_DOMAIN",
      status: "ACTIVE",
      isVerified: true,
      isActive: true,
      isPrimary: true,
      verifiedAt: new Date(),
      verificationToken: "mics-verify-0123456789abcdef",
    });

    const response = await invite(inviteInput());

    expect(response.status).toBe(201);
    expect(pendingFor(SAN_ROQUE_ORG)[0]).toMatchObject({
      redirectUrl: "http://mis.sanroque.gov.ph:3000/sign-up",
    });
  });

  /**
   * And the fallback, which removal makes reachable: a municipality with no
   * primary at all. The invitation is still built from a hostname a verified
   * row produced — the one this request arrived on — rather than from nothing.
   */
  it("falls back to the hostname the request arrived on when there is no primary", async () => {
    await asSanRoqueAdmin();

    await db
      .update(municipalityDomains)
      .set({ isPrimary: false })
      .where(eq(municipalityDomains.municipalityId, sanRoqueId));

    const response = await invite(inviteInput());

    expect(response.status).toBe(201);
    expect(pendingFor(SAN_ROQUE_ORG)[0]).toMatchObject({
      redirectUrl: `http://${SAN_ROQUE_HOST}/sign-up`,
    });
  });

  /**
   * The deployed shape of the same answer: TLS is terminated at the proxy, so
   * the connection this process sees is plaintext however the visitor reached
   * it, and `x-forwarded-proto` is the only thing that knows better.
   */
  it("sends the invitee to https when a proxy says the visitor used it", async () => {
    await asSanRoqueAdmin();

    const response = await INVITE(
      new Request("http://localhost:3000/api/users/invitations", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          // What Vercel sends: the deployment's own host, and the tenant's
          // as the forwarded one.
          host: "mics-abc123.vercel.app",
          "x-forwarded-host": "sanroque.localhost",
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify(inviteInput()),
      }),
    );

    expect(response.status).toBe(201);
    expect(pendingFor(SAN_ROQUE_ORG)[0]).toMatchObject({
      redirectUrl: "https://sanroque.localhost/sign-up",
    });
  });

  /**
   * §14 on this surface is not a refusal but an impossibility: the contract has
   * no field for an organization, so an id in the body is dropped by the parse
   * and the invitation goes to the hostname's tenant anyway
   * (CODING_STANDARDS 1.1, 2.4).
   */
  it("ignores an organization named in the body", async () => {
    await asSanRoqueAdmin();

    const response = await invite(
      inviteInput({
        clerkOrgId: EXAMPLE_CITY_ORG,
        organizationId: EXAMPLE_CITY_ORG,
        municipalityId: exampleCityId,
        barangayId: sanRoqueBarangayId,
      }),
    );

    expect(response.status).toBe(201);
    expect(pendingFor(EXAMPLE_CITY_ORG)).toHaveLength(0);
    expect(pendingFor(SAN_ROQUE_ORG)).toHaveLength(1);
  });

  /**
   * The tenant header a client sent, which the proxy deletes before setting
   * its own (§80, CODING_STANDARDS 2.2). It reaches the same organization as
   * the request without it.
   */
  it("ignores a tenant spoofed in a trusted header's name", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      inbound: { "x-mics-municipality-id": exampleCityId },
    });

    const response = await invite(inviteInput());

    expect(response.status).toBe(201);
    expect(pendingFor(EXAMPLE_CITY_ORG)).toHaveLength(0);
    expect(pendingFor(SAN_ROQUE_ORG)).toHaveLength(1);
  });

  it("invites into the other municipality when browsed on its own hostname", async () => {
    await signIn({ host: EXAMPLE_CITY_HOST, organizationId: EXAMPLE_CITY_ORG });

    const response = await invite(inviteInput(), EXAMPLE_CITY_HOST);

    expect(response.status).toBe(201);
    expect(pendingFor(EXAMPLE_CITY_ORG)).toHaveLength(1);
    expect(pendingFor(SAN_ROQUE_ORG)).toHaveLength(0);
  });

  /**
   * The whole of §56.1's second consequence, on the row the webhook has not
   * written yet: this surface writes no `users` row, so there is nothing for a
   * barangay to be assigned to and nothing for a scope to be resolved from
   * until the membership actually exists (§16.3, §22.1).
   */
  it("writes no mirror row for the invitee", async () => {
    await asSanRoqueAdmin();
    await invite(inviteInput());

    const mirrored = await db.select().from(users);

    // The actor's own row, and no second one.
    expect(mirrored).toHaveLength(1);
    expect(mirrored[0]).toMatchObject({ clerkUserId: ACTOR });
  });
});

describe("the closed role list at the boundary (§21.2, CODING_STANDARDS 2.4)", () => {
  it.each(["org:municipal_admin", "org:municipal_employee", "org:barangay_admin", "org:barangay_employee"])(
    "accepts %s",
    async (role) => {
      await asSanRoqueAdmin();

      expect((await invite(inviteInput({ role }))).status).toBe(201);
    },
  );

  it.each(["org:super_admin", "org:administrator", "municipal_admin", "", null])(
    "refuses %o before it reaches Clerk",
    async (role) => {
      await asSanRoqueAdmin();

      const response = await invite(inviteInput({ role }));
      const body = (await response.json()) as ErrorBody;

      expect(response.status).toBe(422);
      expect(body.error.code).toBe("VALIDATION_FAILED");
      // Nothing sent, which is the point: Clerk would have answered a role it
      // does not define with a missing-resource error, and an administrator
      // would have read our fault instead of their typo.
      expect(clerk.invitations).toEqual([]);
      expect(await invitationAudit()).toEqual([]);
    },
  );

  it.each([
    {},
    { emailAddress: INVITEE },
    { role: BARANGAY_ADMIN },
    { emailAddress: "not-an-address", role: BARANGAY_ADMIN },
  ])("refuses %o and invites nobody", async (body) => {
    await asSanRoqueAdmin();

    expect((await invite(body)).status).toBe(422);
    expect(clerk.invitations).toEqual([]);
  });

  it("refuses a body that is not JSON at all", async () => {
    await asSanRoqueAdmin();

    const response = await INVITE(
      new Request(`http://${SAN_ROQUE_HOST}/api/users/invitations`, {
        method: "POST",
        headers: { "content-type": "application/json", host: SAN_ROQUE_HOST },
        body: "{",
      }),
    );

    expect(response.status).toBe(422);
    expect(clerk.invitations).toEqual([]);
  });
});

describe("an address that is already involved (§85, ADR-0015)", () => {
  it("refuses an existing member as a field answer, not a 500", async () => {
    clerk.members.set(SAN_ROQUE_ORG, new Set([INVITEE]));
    await asSanRoqueAdmin();

    const response = await invite(inviteInput());
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expect(body.error.code).toBe("VALIDATION_FAILED");
    expect(body.error.fieldErrors).toEqual({
      emailAddress: "This municipality already has a member with this address.",
    });
    expect(pendingFor(SAN_ROQUE_ORG)).toHaveLength(0);
    expect(await invitationAudit()).toEqual([]);
  });

  /**
   * The criterion Clerk cannot enforce for us. A second
   * `createOrganizationInvitation` succeeds against the real API, revoking the
   * link a colleague may already be holding — so the refusal has to be ours,
   * and it has to happen before the create.
   */
  it("refuses a second invitation and leaves the first one alone", async () => {
    await asSanRoqueAdmin();

    expect((await invite(inviteInput())).status).toBe(201);

    const first = pendingFor(SAN_ROQUE_ORG)[0]!;

    await asSanRoqueAdmin();

    const response = await invite(inviteInput());
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expect(body.error.fieldErrors).toEqual({
      emailAddress:
        "This address already has an invitation waiting. Revoke it before sending another.",
    });
    // One invitation, and it is the one that was already outstanding.
    expect(pendingFor(SAN_ROQUE_ORG)).toEqual([first]);
    expect(await invitationAudit()).toHaveLength(1);
  });

  /** The comparison is on the normalized address, so a second spelling is caught. */
  it.each(["Ana.Reyes@SanRoque.GOV.PH", "  ANA.REYES@sanroque.gov.ph  "])(
    "catches %o as the same mailbox",
    async (emailAddress) => {
      await asSanRoqueAdmin();
      await invite(inviteInput());
      await asSanRoqueAdmin();

      const response = await invite(inviteInput({ emailAddress }));

      expect(response.status).toBe(422);
      expect(pendingFor(SAN_ROQUE_ORG)).toHaveLength(1);
    },
  );

  /**
   * A pending invitation belongs to one organization. Another municipality
   * having asked the same person is not this municipality's business, and it
   * must not be readable as one either (§15, CODING_STANDARDS 7.2).
   */
  it("does not refuse an address another municipality has invited", async () => {
    await signIn({ host: EXAMPLE_CITY_HOST, organizationId: EXAMPLE_CITY_ORG });
    expect((await invite(inviteInput(), EXAMPLE_CITY_HOST)).status).toBe(201);

    await asSanRoqueAdmin();

    expect((await invite(inviteInput())).status).toBe(201);
    expect(pendingFor(SAN_ROQUE_ORG)).toHaveLength(1);
    expect(pendingFor(EXAMPLE_CITY_ORG)).toHaveLength(1);
  });

  /** A revoked invitation is history, not a reason to refuse a fresh one. */
  it("invites again after the outstanding invitation was revoked", async () => {
    await asSanRoqueAdmin();
    await invite(inviteInput());

    for (const invitation of clerk.invitations) {
      invitation.status = "revoked";
    }

    await asSanRoqueAdmin();

    expect((await invite(inviteInput())).status).toBe(201);
    expect(pendingFor(SAN_ROQUE_ORG)).toHaveLength(1);
  });

  /**
   * Anything that is not Clerk's own "already a member" is a fault of ours and
   * not an answer about the address. A rate limit read as a refusal would tell
   * an administrator their colleague is already in when they are not.
   */
  it("reports an unrecognised Clerk failure as ours", async () => {
    clerk.failWith = Object.assign(new Error("rate limited"), {
      status: 429,
      errors: [{ message: "too many requests", code: "rate_limit_exceeded" }],
    });
    await asSanRoqueAdmin();

    const response = await invite(inviteInput());
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(500);
    expect(body.error.code).toBe("INTERNAL_ERROR");
    expect(body.error.fieldErrors).toBeUndefined();
    expect(await invitationAudit()).toEqual([]);
  });
});

describe("the audit row (§46)", () => {
  it("names the actor, the role they held, the address and the role", async () => {
    await asSanRoqueAdmin();

    const response = await invite(inviteInput());
    const { data } = (await response.json()) as InvitationBody;
    const [row, ...rest] = await invitationAudit();

    expect(response.status).toBe(201);
    expect(rest).toEqual([]);

    const [actor] = await db.select().from(users).where(eq(users.clerkUserId, ACTOR));

    expect(row).toMatchObject({
      municipalityId: sanRoqueId,
      // The municipality's event, not any barangay's — nobody has one yet.
      barangayId: null,
      actorId: actor!.id,
      actorRole: MUNICIPAL_ADMIN,
      entityType: USER_INVITATION_ENTITY_TYPE,
      // Null: `audit_logs.entity_id` is a MICS uuid (ADR-0003) and an
      // organization invitation has no MICS row — §56.1's premise. Clerk's id
      // travels in the values instead, below.
      entityId: null,
      action: USER_INVITED,
      correlationId: CORRELATION_ID,
      ipAddress: "203.0.113.9",
      userAgent: "vitest",
    });
    expect(row!.newValues).toEqual({
      emailAddress: INVITEE,
      role: BARANGAY_ADMIN,
      clerkInvitationId: data!.id,
    });
    expect(row!.changedFields).toEqual(["emailAddress", "role", "clerkInvitationId"]);
  });

  /**
   * The role at the time (§46), which is the mirrored one rather than the
   * session's claim: a promotion afterwards must not rewrite what the trail
   * says the inviter was.
   */
  it("records the actor's mirrored role rather than a later one", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      role: MUNICIPAL_ADMIN,
    });
    await invite(inviteInput());

    await db
      .update(users)
      .set({ role: BARANGAY_ADMIN })
      .where(eq(users.clerkUserId, ACTOR));

    const [row] = await invitationAudit();

    expect(row).toMatchObject({ actorRole: MUNICIPAL_ADMIN });
  });

  /**
   * §84's other direction, and the one place two systems show through: the
   * invitation is Clerk's and cannot be rolled back, so an audit row that
   * fails is reported as a failure of ours with the outstanding invitation
   * named in the log — never as a 201 with no trail behind it.
   */
  it("reports a failure when the row cannot be written, and writes no trail", async () => {
    audit.failWith = new Error("audit_logs is unavailable");
    await asSanRoqueAdmin();

    const response = await invite(inviteInput());
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(500);
    expect(body.error.code).toBe("INTERNAL_ERROR");
    expect(body.error.correlationId).toBe(CORRELATION_ID);
    expect(await invitationAudit()).toEqual([]);
  });
});


/**
 * #66 (ADR-0017): the barangay chosen in the same action as the role.
 *
 * The reversal of #60's decision, driven at the route seam. What the *arrival*
 * then does with the recorded scope is
 * `tests/integration/clerk-membership-webhook.test.ts`.
 */
describe("choosing the invitee's barangay at invite time (§56.1)", () => {
  it("records the scope against the invitation, and writes no mirror row", async () => {
    await asSanRoqueAdmin();

    const response = await invite(inviteInput({ barangayId: sanRoqueBarangayId }));
    const { data } = (await response.json()) as InvitationBody;
    const [actor] = await db.select().from(users).where(eq(users.clerkUserId, ACTOR));

    expect(response.status).toBe(201);
    expect(await pendingRows()).toMatchObject([
      {
        // Keyed by Clerk's own invitation id, which is what §56's screen
        // revokes by (ADR-0017).
        clerkInvitationId: data!.id,
        municipalityId: sanRoqueId,
        emailAddress: INVITEE,
        role: BARANGAY_ADMIN,
        barangayId: sanRoqueBarangayId,
        // The actor and the role they held: the audit row the *webhook* writes
        // for a dropped scope has no session to take them from (§46).
        invitedBy: actor!.id,
        invitedByRole: MUNICIPAL_ADMIN,
        resolvedAt: null,
        clerkUserId: null,
        droppedReason: null,
      },
    ]);
    // §56.1's premise is untouched: there is still no user, and no scope
    // anybody can act on.
    expect(await db.select().from(users)).toHaveLength(1);
  });

  /**
   * The criterion that keeps §56.1's guarantee: unchosen stays legal, and it is
   * recorded as *unchosen* rather than defaulted to anything
   * (CODING_STANDARDS 1.4).
   */
  it("records no barangay when none was chosen", async () => {
    await asSanRoqueAdmin();

    expect((await invite(inviteInput())).status).toBe(201);
    expect(await pendingRows()).toMatchObject([{ barangayId: null }]);
  });

  it("records the scope in the audit row beside the address and the role (§46)", async () => {
    await asSanRoqueAdmin();

    const response = await invite(inviteInput({ barangayId: sanRoqueBarangayId }));
    const { data } = (await response.json()) as InvitationBody;
    const [row] = await invitationAudit();

    expect(row!.newValues).toEqual({
      emailAddress: INVITEE,
      role: BARANGAY_ADMIN,
      barangayId: sanRoqueBarangayId,
      clerkInvitationId: data!.id,
    });
    // The event happened to the municipality: nobody is in that barangay yet,
    // and naming it here would attribute the event to a unit that took no part
    // in it.
    expect(row).toMatchObject({ barangayId: null });
  });

  /**
   * An audit row is a diff and not a snapshot (§46, `buildAuditDiff`): a key
   * whose value did not move is absent from all three columns. So an invitation
   * that chose no barangay records no barangay — there was no decision to
   * record — and the trail still reads correctly, because a scope that *was*
   * chosen is named and one that was not is not claimed.
   */
  it("names no scope in the audit row when none was chosen", async () => {
    await asSanRoqueAdmin();
    await invite(inviteInput());

    const [row] = await invitationAudit();

    expect(row!.changedFields).toEqual(["emailAddress", "role", "clerkInvitationId"]);
    expect(row!.newValues).not.toHaveProperty("barangayId");
  });

  /**
   * The lifecycle's housekeeping half (ADR-0017): an expired row already scopes
   * nobody, and the next invitation is where it stops taking up space.
   */
  it("prunes this municipality's expired and spent rows as it goes", async () => {
    await db.insert(pendingInvitations).values([
      {
        clerkInvitationId: "orginv_expired",
        municipalityId: sanRoqueId,
        emailAddress: "lapsed@sanroque.gov.ph",
        role: BARANGAY_ADMIN,
        barangayId: sanRoqueBarangayId,
        expiresAt: new Date("2020-01-01T00:00:00.000Z"),
      },
      {
        clerkInvitationId: "orginv_spent",
        municipalityId: sanRoqueId,
        emailAddress: "arrived@sanroque.gov.ph",
        role: BARANGAY_ADMIN,
        barangayId: sanRoqueBarangayId,
        expiresAt: futureExpiry(),
        resolvedAt: new Date("2026-09-01T00:00:00.000Z"),
        clerkUserId: "user_2arrived",
      },
      {
        clerkInvitationId: "orginv_dropped",
        municipalityId: sanRoqueId,
        emailAddress: "unscoped@sanroque.gov.ph",
        role: BARANGAY_ADMIN,
        barangayId: sanRoqueBarangayId,
        expiresAt: futureExpiry(),
        resolvedAt: new Date("2026-09-01T00:00:00.000Z"),
        clerkUserId: "user_2unscoped",
        droppedReason: "BARANGAY_INACTIVE",
      },
      {
        clerkInvitationId: "orginv_explained",
        municipalityId: sanRoqueId,
        emailAddress: "assigned@sanroque.gov.ph",
        role: BARANGAY_ADMIN,
        barangayId: sanRoqueBarangayId,
        expiresAt: futureExpiry(),
        resolvedAt: new Date("2026-09-01T00:00:00.000Z"),
        clerkUserId: "user_2assigned",
        droppedReason: "BARANGAY_INACTIVE",
      },
      {
        clerkInvitationId: "orginv_othertenant",
        municipalityId: exampleCityId,
        emailAddress: "lapsed@examplecity.gov.ph",
        role: BARANGAY_ADMIN,
        barangayId: exampleCityBarangayId,
        expiresAt: new Date("2020-01-01T00:00:00.000Z"),
      },
    ]);

    // The member behind `orginv_explained` has since been given a barangay, so
    // their explanation explains nothing any more.
    await mirrorMembership(db, {
      municipalityId: sanRoqueId,
      clerkOrgId: SAN_ROQUE_ORG,
      clerkUserId: "user_2assigned",
      role: BARANGAY_ADMIN,
      barangayId: sanRoqueBarangayId,
    });
    // And the member behind `orginv_dropped` is still waiting on one.
    await mirrorMembership(db, {
      municipalityId: sanRoqueId,
      clerkOrgId: SAN_ROQUE_ORG,
      clerkUserId: "user_2unscoped",
      role: BARANGAY_ADMIN,
      barangayId: null,
    });

    await asSanRoqueAdmin();
    await invite(inviteInput());

    const remaining = (await pendingRows()).map((row) => row.clerkInvitationId);

    // Gone: expired, spent with nothing to explain, and the explanation whose
    // member now has a barangay — a warning that outlived its truth would
    // reappear the next time they were unassigned.
    expect(remaining).not.toContain("orginv_expired");
    expect(remaining).not.toContain("orginv_spent");
    expect(remaining).not.toContain("orginv_explained");
    // Kept: the only record of a scope that was dropped for a member who is
    // still unassigned, which §56's list reads to explain them.
    expect(remaining).toContain("orginv_dropped");
    // Another municipality's row is not this request's to tidy (§14,
    // CODING_STANDARDS 1.2).
    expect(remaining).toContain("orginv_othertenant");
  });
});

/**
 * CODING_STANDARDS 8.2 again, for #66's own rules: each refusal is enforced
 * against the *rows* rather than only in the form, and each one leaves nothing
 * behind — no invitation in Clerk, no pending row, no audit row.
 */
describe("a barangay the invitation may not name (§14, §22.1, §47)", () => {
  const refuses = async (body: unknown, message?: string) => {
    const response = await invite(body);
    const errorBody = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expect(errorBody.error.code).toBe("VALIDATION_FAILED");

    if (message !== undefined) {
      expect(errorBody.error.fieldErrors).toEqual({ barangayId: message });
    }

    // Refused before Clerk is reached, so there is nothing to revoke.
    expect(clerk.invitations).toEqual([]);
    expect(await pendingRows()).toEqual([]);
    expect(await invitationAudit()).toEqual([]);
  };

  it("refuses another municipality's barangay without confirming it exists", async () => {
    await asSanRoqueAdmin();

    await refuses(
      inviteInput({ barangayId: exampleCityBarangayId }),
      "Choose one of this municipality's barangays.",
    );
  });

  it("refuses an id that names no barangay at all, identically", async () => {
    await asSanRoqueAdmin();

    // §15 and CODING_STANDARDS 7.2: the two answers must be the same answer, or
    // the difference between them is a way to probe another tenant's rows.
    await refuses(
      inviteInput({ barangayId: "01a08433-afb9-708e-84b1-eb74a6311c28" }),
      "Choose one of this municipality's barangays.",
    );
  });

  /**
   * An inactive barangay is assignable nowhere else in the system — `PATCH
   * /api/users/[id]` refuses one (§47) — so an invitation that could name one
   * would be a back door around that rule.
   */
  it("refuses a deactivated barangay of its own municipality", async () => {
    await asSanRoqueAdmin();

    await refuses(
      inviteInput({ barangayId: sanRoqueInactiveBarangayId }),
      "This barangay is deactivated and no longer accepts records, so nobody can be assigned to it.",
    );
  });

  /**
   * Refused at the boundary, by the contract's own refinement, which is why no
   * `fieldErrors` come back: a `ZodError` is reported with none
   * (`mapErrorToContract`), and the message on the picker is the one the
   * *browser's* parse of the same contract produces — the form and the route
   * parse one schema, which is the whole of CODING_STANDARDS 2.4 here.
   * `requireScopableBarangay` refuses the same combination against the rows for
   * a caller that is not the form, and `PATCH /api/users/[id]` is where that
   * message is shown.
   */
  it.each(["org:municipal_admin", "org:municipal_employee"])(
    "refuses a barangay supplied with %s",
    async (role) => {
      await asSanRoqueAdmin();

      await refuses(inviteInput({ role, barangayId: sanRoqueBarangayId }));
    },
  );

  it("still invites a municipality-wide role that names no barangay", async () => {
    await asSanRoqueAdmin();

    expect((await invite(inviteInput({ role: MUNICIPAL_ADMIN }))).status).toBe(201);
    expect(await pendingRows()).toMatchObject([{ barangayId: null }]);
  });

  it("refuses a barangay id that is not an id, before it reaches a query", async () => {
    await asSanRoqueAdmin();

    const response = await invite(inviteInput({ barangayId: "the second one" }));

    expect(response.status).toBe(422);
    expect(clerk.invitations).toEqual([]);
  });
});

/**
 * CODING_STANDARDS 8.2: the denial half of the matrix, at the route handler
 * seam. Every case here holds a *valid* body, so what is being refused is the
 * actor and never their input.
 */
describe("who may not invite (§21.3, CODING_STANDARDS 1.3, 8.2)", () => {
  it("refuses an actor holding no organization permissions at all", async () => {
    await asSanRoqueAdmin([]);

    const response = await invite(inviteInput());
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(403);
    expect(body.error.code).toBe("FORBIDDEN");
    expect(clerk.invitations).toEqual([]);
  });

  /**
   * The case §21.3 separates deliberately: `org:barangay_admin` holds
   * `org:user:read` and not `org:user:invite`, because membership is the
   * municipality's to grant (§56). Reading who your colleagues are does not
   * imply adding one.
   */
  it("refuses a barangay administrator who may read users but not invite them", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      role: BARANGAY_ADMIN,
      permissions: [READ_PERMISSION],
      barangayId: sanRoqueBarangayId,
    });

    const response = await invite(inviteInput());
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(403);
    expect(body.error.code).toBe("FORBIDDEN");
    expect(clerk.invitations).toEqual([]);
  });

  /**
   * The permission alone is not authorization (CODING_STANDARDS 1.3): a
   * barangay-scoped actor reaches no municipality-wide row, and a membership is
   * the municipality's rather than any single barangay's.
   */
  it("refuses a barangay-scoped actor who somehow holds the grant", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      role: BARANGAY_ADMIN,
      permissions: [INVITE_PERMISSION, READ_PERMISSION],
      barangayId: sanRoqueBarangayId,
    });

    const response = await invite(inviteInput());
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(403);
    expect(body.error.code).toBe("FORBIDDEN");
    expect(clerk.invitations).toEqual([]);
  });

  /**
   * The invitee's own state, one step ahead of itself: a barangay role whose
   * barangay has not been assigned yet has *no* scope, and no scope denies
   * rather than widens (§56.1, CODING_STANDARDS 1.4). This is the person this
   * route creates, proved unable to use the route that created them.
   */
  it("refuses a barangay role with no barangay assigned", async () => {
    await signIn({
      host: SAN_ROQUE_HOST,
      organizationId: SAN_ROQUE_ORG,
      role: BARANGAY_ADMIN,
      permissions: [INVITE_PERMISSION, READ_PERMISSION],
      barangayId: null,
    });

    const response = await invite(inviteInput());
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(403);
    expect(body.error.code).toBe("FORBIDDEN");
    // The refusal says nothing about a barangay, an assignment or a scope: it
    // is the same answer an actor holding no permission gets (§85).
    expect(JSON.stringify(body)).not.toMatch(/barangay|scope|assign/i);
    expect(clerk.invitations).toEqual([]);
  });

  it("refuses an anonymous request", async () => {
    beginRequest(SAN_ROQUE_HOST);

    const response = await invite(inviteInput());
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(401);
    expect(body.error.code).toBe("UNAUTHENTICATED");
    expect(clerk.invitations).toEqual([]);
  });

  /**
   * A member of one municipality on another's hostname meets the refusal a
   * hostname belonging to nobody gets, and learns nothing about the
   * municipality it belongs to (§15, CODING_STANDARDS 7.2).
   */
  it("refuses a member of another municipality without naming it", async () => {
    await signIn({ host: SAN_ROQUE_HOST, organizationId: SAN_ROQUE_ORG });
    // The same session, on the other municipality's hostname.
    beginRequest(EXAMPLE_CITY_HOST);

    const response = await invite(inviteInput(), EXAMPLE_CITY_HOST);
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(404);
    expect(body.error.code).toBe("NOT_FOUND");
    expect(clerk.invitations).toEqual([]);
  });

  /** The platform's own hostname has no tenant to invite into (§8.1, §20.2). */
  it("refuses the platform hostname", async () => {
    beginRequest("localhost:3000");
    clerk.session = {
      userId: ACTOR,
      orgId: undefined,
      orgRole: undefined,
      orgPermissions: undefined,
    };

    const response = await invite(inviteInput(), "localhost:3000");

    expect(response.status).toBe(404);
    expect(clerk.invitations).toEqual([]);
  });
});
