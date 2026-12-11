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
 * Ticket #68 end to end (PRD §21.4, §56.1, §46, §85): a platform administrator
 * invites somebody into a municipality they name, with the scope chosen in the
 * same action.
 *
 * It runs against the local Postgres through the real route handler, so
 * `platformRoute`'s §21.4 check, the four refusals about the named
 * municipality, the pending row and its audit row (§46) and the error contract
 * (§85) are the production ones. Clerk is faked at the SDK boundary (§16.1) in
 * the shape `tests/integration/user-invitation.test.ts` uses, and the fake is
 * the *observed* Clerk rather than an idealized one — in particular it does not
 * refuse a second invitation for an address that already has one, because the
 * real API does not either.
 *
 * The denial half is here rather than in `platform-scope.test.ts` deliberately.
 * That file proves the seam; this one proves it on *this* route, with a valid
 * body, including the case the ticket is named for: an actor holding
 * `org:user:invite` for the target municipality, refused.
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
  members: new Map<string, Set<string>>(),
  invitations: [] as {
    id: string;
    organizationId: string;
    emailAddress: string;
    role: string;
    status: "pending" | "revoked";
    redirectUrl: string | undefined;
  }[],
  failWith: null as Error | null,
  nextId: 0,
}));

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

/** Clerk's own answer for an address that already holds a membership. */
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

const { db, closeClient, transactionalDb } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES } = await import("@/db/seed");
const { trustedRequestHeaders } = await import("@/proxy");
const { USER_INVITATION_ENTITY_TYPE, USER_INVITED } = await import("@/modules/users");
const { PLATFORM_ROLE_METADATA_KEY, SUPER_ADMIN_ROLE } = await import("@/modules/auth");
const { POST: INVITE } = await import(
  "@/app/api/municipalities/[id]/invitations/route"
);
const { GET: ROSTER } = await import("@/app/api/municipalities/[id]/barangays/route");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { mirrorMembership } = await import("../helpers/mirror");
const { NextRequest } = await import("next/server");

const CORRELATION_ID = "6e7ac0fd-2b18-4d7a-9a0a-3f6b1d2c4e55";

/** The platform's own hostname: no tenant, and none required (§8.1, §20.2). */
const PLATFORM_HOST = "localhost:3000";
const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";

const MUNICIPAL_ADMIN = "org:municipal_admin";
const BARANGAY_ADMIN = "org:barangay_admin";

const PLATFORM_ACTOR = "user_2platform";
const MUNICIPAL_ACTOR = "user_2admin";
const INVITEE = "ana.reyes@sanroque.gov.ph";

const futureExpiry = () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

/** Every §21.3 permission at once — the most privileged organization member there can be. */
const EVERY_ORGANIZATION_PERMISSION = [
  "org:user:read",
  "org:user:invite",
  "org:user:update",
  "org:user:deactivate",
  "org:barangay:read",
  "org:barangay:create",
  "org:barangay:update",
];

let sanRoqueId = "";
let exampleCityId = "";
let plainviewId = "";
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
  data?: { id: string; emailAddress: string; role: string; expiresAt: string };
};

function beginRequest(host: string, inbound: Record<string, string> = {}): void {
  const headers = trustedRequestHeaders(
    new NextRequest(`http://${host}/api/municipalities`, {
      headers: new Headers({
        host,
        "user-agent": "vitest",
        "x-forwarded-for": "203.0.113.9",
        ...inbound,
      }),
    }),
  );

  headers.set(CORRELATION_HEADER, CORRELATION_ID);

  request.scope = {};
  request.headers = headers;
}

/**
 * The platform administrator: §21.1's grant is Clerk user metadata and needs no
 * membership, so this actor has no mirror row and needs none (§20.2).
 */
function asPlatformAdmin(host = PLATFORM_HOST): void {
  beginRequest(host);
  clerk.session = {
    userId: PLATFORM_ACTOR,
    orgId: undefined,
    orgRole: undefined,
    orgPermissions: undefined,
  };
  clerk.publicMetadata = { [PLATFORM_ROLE_METADATA_KEY]: SUPER_ADMIN_ROLE };
}

/** A municipal administrator, on their own hostname, holding every §21.3 grant. */
async function asMunicipalAdmin(options: { superAdmin?: boolean } = {}): Promise<void> {
  beginRequest(SAN_ROQUE_HOST);
  clerk.session = {
    userId: MUNICIPAL_ACTOR,
    orgId: SAN_ROQUE_ORG,
    orgRole: MUNICIPAL_ADMIN,
    orgPermissions: EVERY_ORGANIZATION_PERMISSION,
  };
  clerk.publicMetadata = options.superAdmin
    ? { [PLATFORM_ROLE_METADATA_KEY]: SUPER_ADMIN_ROLE }
    : {};

  await mirrorMembership(db, {
    municipalityId: sanRoqueId,
    clerkOrgId: SAN_ROQUE_ORG,
    clerkUserId: MUNICIPAL_ACTOR,
    role: MUNICIPAL_ADMIN,
    barangayId: null,
  });
}

const invite = (municipalityId: string, body: unknown, host = PLATFORM_HOST) =>
  INVITE(
    new Request(`http://${host}/api/municipalities/${municipalityId}/invitations`, {
      method: "POST",
      headers: { "content-type": "application/json", host },
      body: JSON.stringify(body),
    }),
    {
      params: Promise.resolve({ id: municipalityId }),
    } as RouteContext<"/api/municipalities/[id]/invitations">,
  );

/**
 * The roster read as one actually arrives: with ADR-0004's scope key, appended
 * from the same resolved context `serverApiFetch` reads it from — and, in the
 * browser, from the value the page hands the dialog. A cacheable read without
 * one is refused before the handler runs, so a harness that omitted it would be
 * asserting against a request no deployment makes.
 *
 * A request that resolved to no actor has no key to carry, and the refusal
 * comes before the key is looked at.
 */
const roster = async (municipalityId: string) => {
  const url = new URL(
    `http://${PLATFORM_HOST}/api/municipalities/${municipalityId}/barangays`,
  );
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return ROSTER(new Request(url, { headers: { host: PLATFORM_HOST } }), {
    params: Promise.resolve({ id: municipalityId }),
  } as RouteContext<"/api/municipalities/[id]/barangays">);
};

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

  const [sanRoque, exampleCity, plainview] = await Promise.all(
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
  plainviewId = plainview!;

  // The seed leaves `clerk_org_id` null; §20's reconciliation needs one.
  // Plainview keeps none deliberately: it is this suite's half-provisioned
  // municipality (ADR-0005).
  await Promise.all(
    [
      [sanRoqueId, SAN_ROQUE_ORG],
      [exampleCityId, EXAMPLE_CITY_ORG],
    ].map(([id, clerkOrgId]) =>
      db.update(municipalities).set({ clerkOrgId }).where(eq(municipalities.id, id!)),
    ),
  );

  await db.delete(users);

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

describe("a platform administrator invites into a named municipality (§21.4, §56.1)", () => {
  it("issues the invitation for that municipality's organization", async () => {
    asPlatformAdmin();

    const response = await invite(sanRoqueId, inviteInput());
    const { data } = (await response.json()) as InvitationBody;

    expect(response.status).toBe(201);
    expect(data).toMatchObject({ emailAddress: INVITEE, role: BARANGAY_ADMIN });
    expect(pendingFor(SAN_ROQUE_ORG)).toHaveLength(1);
    expect(pendingFor(EXAMPLE_CITY_ORG)).toHaveLength(0);
  });

  /**
   * The link is the whole of the invitation as far as the invitee is concerned.
   * It has to reach *their* municipality's sign-up page on an origin that is
   * actually being served — which, from the platform's hostname, means the
   * scheme and the port of the request that arrived here (#65, #68).
   */
  it("sends the invitee to the named municipality's own sign-up page", async () => {
    asPlatformAdmin();
    await invite(sanRoqueId, inviteInput());

    expect(pendingFor(SAN_ROQUE_ORG)[0]).toMatchObject({
      redirectUrl: "http://sanroque.localhost:3000/sign-up",
    });
  });

  it("sends them over https when a proxy says the visitor used it", async () => {
    asPlatformAdmin();
    beginRequest(PLATFORM_HOST, { "x-forwarded-proto": "https" });
    clerk.session = {
      userId: PLATFORM_ACTOR,
      orgId: undefined,
      orgRole: undefined,
      orgPermissions: undefined,
    };
    clerk.publicMetadata = { [PLATFORM_ROLE_METADATA_KEY]: SUPER_ADMIN_ROLE };

    const response = await INVITE(
      new Request(`http://mics.vercel.app/api/municipalities/${sanRoqueId}/invitations`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          host: "mics.vercel.app",
          "x-forwarded-host": PLATFORM_HOST,
          "x-forwarded-proto": "https",
        },
        body: JSON.stringify(inviteInput()),
      }),
      {
        params: Promise.resolve({ id: sanRoqueId }),
      } as RouteContext<"/api/municipalities/[id]/invitations">,
    );

    expect(response.status).toBe(201);
    expect(pendingFor(SAN_ROQUE_ORG)[0]).toMatchObject({
      redirectUrl: "https://sanroque.localhost:3000/sign-up",
    });
  });

  it("invites into the other municipality when that one is named", async () => {
    asPlatformAdmin();

    expect((await invite(exampleCityId, inviteInput())).status).toBe(201);
    expect(pendingFor(EXAMPLE_CITY_ORG)).toHaveLength(1);
    expect(pendingFor(SAN_ROQUE_ORG)).toHaveLength(0);
  });

  /**
   * §56.1's premise is untouched: this surface writes no `users` row either, so
   * there is nothing for a barangay to be assigned to until the membership
   * webhook lands (§16.3, §22.1).
   */
  it("writes no mirror row for the invitee", async () => {
    asPlatformAdmin();
    await invite(sanRoqueId, inviteInput());

    expect(await db.select().from(users)).toEqual([]);
  });

  /**
   * The municipality is in the path and the contract has no field for one, so
   * a second municipality named in the body is dropped by the parse and takes
   * no part (§14, CODING_STANDARDS 2.4).
   */
  it("ignores a second municipality named in the body", async () => {
    asPlatformAdmin();

    const response = await invite(
      sanRoqueId,
      inviteInput({ municipalityId: exampleCityId, clerkOrgId: EXAMPLE_CITY_ORG }),
    );

    expect(response.status).toBe(201);
    expect(pendingFor(EXAMPLE_CITY_ORG)).toHaveLength(0);
    expect(pendingFor(SAN_ROQUE_ORG)).toHaveLength(1);
  });
});

describe("the municipality named must be one that can receive an invitation (#68)", () => {
  const refuses = async (municipalityId: string, expected: string | RegExp) => {
    const response = await invite(municipalityId, inviteInput());
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expect(body.error.code).toBe("VALIDATION_FAILED");
    expect(body.error.fieldErrors?.municipalityId).toMatch(expected);
    // Refused before Clerk is reached, so there is nothing to revoke.
    expect(clerk.invitations).toEqual([]);
    expect(await pendingRows()).toEqual([]);
    expect(await invitationAudit()).toEqual([]);
  };

  it("refuses an archived municipality, saying so", async () => {
    await db
      .update(municipalities)
      .set({ status: "ARCHIVED" })
      .where(eq(municipalities.id, sanRoqueId));
    asPlatformAdmin();

    await refuses(sanRoqueId, /archived/i);
  });

  /**
   * `db:mirror:reconcile`'s own refusal, met here instead: a municipality with
   * no `clerk_org_id` has nothing to invite anybody to (ADR-0005).
   */
  it("refuses a municipality with no Clerk organization, saying which is missing", async () => {
    asPlatformAdmin();

    await refuses(plainviewId, /organization/i);
  });

  /**
   * The refusal #65 found from the other end. With no hostname there is no
   * origin to send the invitee to: pointed anywhere else they land on a page
   * that mounts no sign-up form, the ticket sits unread in the address bar, and
   * nothing on screen says anything is wrong.
   */
  it("refuses a municipality with no hostname, saying which is missing", async () => {
    await db
      .delete(municipalityDomains)
      .where(eq(municipalityDomains.municipalityId, sanRoqueId));
    asPlatformAdmin();

    await refuses(sanRoqueId, /hostname/i);
  });

  /** An unverified hostname is one somebody claimed, not one they proved (§8.3). */
  it("refuses a municipality whose only hostname is unverified", async () => {
    await db
      .update(municipalityDomains)
      .set({ isVerified: false })
      .where(eq(municipalityDomains.municipalityId, sanRoqueId));
    asPlatformAdmin();

    await refuses(sanRoqueId, /hostname/i);
  });

  it("refuses an id that names no municipality at all", async () => {
    asPlatformAdmin();

    const response = await invite(
      "01a08433-afb9-708e-84b1-eb74a6311c28",
      inviteInput(),
    );

    expect(response.status).toBe(404);
    expect(clerk.invitations).toEqual([]);
  });

  it("refuses an id that is not an id, before it reaches a query", async () => {
    asPlatformAdmin();

    expect((await invite("the-first-one", inviteInput())).status).toBe(422);
    expect(clerk.invitations).toEqual([]);
  });
});

describe("the scope chosen at invite time (§56.1, ADR-0017)", () => {
  it("records it on the same pending_invitations row #66 introduced", async () => {
    asPlatformAdmin();

    const response = await invite(
      sanRoqueId,
      inviteInput({ barangayId: sanRoqueBarangayId }),
    );
    const { data } = (await response.json()) as InvitationBody;

    expect(response.status).toBe(201);
    expect(await pendingRows()).toMatchObject([
      {
        clerkInvitationId: data!.id,
        municipalityId: sanRoqueId,
        emailAddress: INVITEE,
        role: BARANGAY_ADMIN,
        barangayId: sanRoqueBarangayId,
        // Exactly one of the two actor columns: a platform actor has no mirror
        // row for `invited_by` to reference (§20.2), and the capacity is the
        // role beside it.
        invitedBy: null,
        invitedByRole: SUPER_ADMIN_ROLE,
        invitedByPlatformActor: PLATFORM_ACTOR,
        resolvedAt: null,
        clerkUserId: null,
        droppedReason: null,
      },
    ]);
  });

  /**
   * Unchosen stays legal and is recorded as *unchosen* rather than defaulted to
   * anything — the member then arrives scoped to nothing and is refused
   * everywhere until somebody assigns them a barangay
   * (§56.1, CODING_STANDARDS 1.4).
   */
  it("records no barangay when none was chosen", async () => {
    asPlatformAdmin();

    expect((await invite(sanRoqueId, inviteInput())).status).toBe(201);
    expect(await pendingRows()).toMatchObject([{ barangayId: null }]);
  });

  it("refuses another municipality's barangay without confirming it exists", async () => {
    asPlatformAdmin();

    const response = await invite(
      sanRoqueId,
      inviteInput({ barangayId: exampleCityBarangayId }),
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expect(body.error.fieldErrors).toEqual({
      barangayId: "Choose one of this municipality's barangays.",
    });
    expect(clerk.invitations).toEqual([]);
    expect(await pendingRows()).toEqual([]);
  });

  it("refuses an id naming no barangay at all, identically (§15)", async () => {
    asPlatformAdmin();

    const response = await invite(
      sanRoqueId,
      inviteInput({ barangayId: "01a08433-afb9-708e-84b1-eb74a6311c28" }),
    );
    const body = (await response.json()) as ErrorBody;

    expect(body.error.fieldErrors).toEqual({
      barangayId: "Choose one of this municipality's barangays.",
    });
  });

  it("refuses a deactivated barangay of the named municipality (§47)", async () => {
    asPlatformAdmin();

    const response = await invite(
      sanRoqueId,
      inviteInput({ barangayId: sanRoqueInactiveBarangayId }),
    );
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expect(body.error.fieldErrors).toEqual({
      barangayId:
        "This barangay is deactivated and no longer accepts records, so nobody can be assigned to it.",
    });
    expect(clerk.invitations).toEqual([]);
  });

  it.each(["org:municipal_admin", "org:municipal_employee"])(
    "refuses a barangay supplied with %s",
    async (role) => {
      asPlatformAdmin();

      const response = await invite(
        sanRoqueId,
        inviteInput({ role, barangayId: sanRoqueBarangayId }),
      );

      expect(response.status).toBe(422);
      expect(clerk.invitations).toEqual([]);
      expect(await pendingRows()).toEqual([]);
    },
  );

  it("still invites a municipality-wide role that names no barangay", async () => {
    asPlatformAdmin();

    expect(
      (await invite(sanRoqueId, inviteInput({ role: MUNICIPAL_ADMIN }))).status,
    ).toBe(201);
    expect(await pendingRows()).toMatchObject([{ barangayId: null }]);
  });
});

/**
 * #68's decision 1: a live municipal invitation is refused, never superseded.
 *
 * `insertPendingInvitation` retires a superseded live row for the municipal
 * surface, and it must not do so across surfaces — the municipality's own
 * screen would then explain a scope nobody there chose.
 */
describe("an address the municipality has already invited", () => {
  const recordMunicipalInvitation = async (
    overrides: Record<string, unknown> = {},
  ) => {
    const [actor] = await db.select().from(users).where(eq(users.clerkUserId, MUNICIPAL_ACTOR));

    await db.insert(pendingInvitations).values({
      clerkInvitationId: "orginv_municipal",
      municipalityId: sanRoqueId,
      emailAddress: INVITEE,
      role: BARANGAY_ADMIN,
      barangayId: sanRoqueBarangayId,
      invitedBy: actor?.id ?? null,
      invitedByRole: MUNICIPAL_ADMIN,
      expiresAt: futureExpiry(),
      ...overrides,
    });
  };

  it("refuses the platform invitation and leaves the recorded scope alone", async () => {
    await asMunicipalAdmin();
    await recordMunicipalInvitation();
    asPlatformAdmin();

    const response = await invite(sanRoqueId, inviteInput());
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expect(body.error.code).toBe("VALIDATION_FAILED");
    expect(body.error.fieldErrors?.emailAddress).toMatch(/already has an invitation/i);
    // The municipality's row, untouched: same invitation, same scope, same author.
    expect(await pendingRows()).toMatchObject([
      {
        clerkInvitationId: "orginv_municipal",
        barangayId: sanRoqueBarangayId,
        invitedByRole: MUNICIPAL_ADMIN,
        invitedByPlatformActor: null,
      },
    ]);
    // Nothing sent, so there is nothing outstanding in Clerk to revoke either.
    expect(clerk.invitations).toEqual([]);
    expect(await invitationAudit()).toEqual([]);
  });

  /** The comparison is on the normalized address, so a second spelling is caught. */
  it.each(["Ana.Reyes@SanRoque.GOV.PH", "  ANA.REYES@sanroque.gov.ph  "])(
    "catches %o as the same mailbox",
    async (emailAddress) => {
      await asMunicipalAdmin();
      await recordMunicipalInvitation();
      asPlatformAdmin();

      expect((await invite(sanRoqueId, inviteInput({ emailAddress }))).status).toBe(422);
      expect(await pendingRows()).toHaveLength(1);
    },
  );

  /**
   * An expired row is not an outstanding invitation, and must not be reported
   * as one.
   *
   * This is the corner the platform path has and the municipal one does not.
   * `pending_invitations_live_address_key` is partial on `resolved_at is null`
   * and is *not* bounded by the expiry, while the read is — so without the
   * prune that now runs before the insert, an expired row would pass the read,
   * let Clerk issue the invitation, and then collide with the index: a refusal
   * saying an invitation is waiting when it lapsed, on an invitation that was
   * actually sent, repeating on every retry.
   */
  it("invites over a municipal invitation that has expired, and clears it", async () => {
    await asMunicipalAdmin();
    await recordMunicipalInvitation({
      expiresAt: new Date("2020-01-01T00:00:00.000Z"),
    });
    asPlatformAdmin();

    const response = await invite(sanRoqueId, inviteInput());
    const { data } = (await response.json()) as InvitationBody;

    expect(response.status).toBe(201);
    // The lapsed row is gone and the platform's is the only one left; it scoped
    // nobody anyway, because every read of the table is bounded by its expiry.
    expect(await pendingRows()).toMatchObject([
      { clerkInvitationId: data!.id, invitedByPlatformActor: PLATFORM_ACTOR },
    ]);
  });

  /**
   * And the refusal is a guarantee against the partial unique index rather than
   * only the outcome of the read — which is what makes it safe against a
   * municipal invitation landing between the two (ADR-0015).
   *
   * Asserted against the constraint directly, because the race itself needs two
   * connections to arrange: a second live row for one address in one
   * municipality is refused by the database, whoever writes it.
   */
  it("cannot be written beside a live row at all (ADR-0015)", async () => {
    await asMunicipalAdmin();
    await recordMunicipalInvitation();

    await expect(
      db.insert(pendingInvitations).values({
        clerkInvitationId: "orginv_platform",
        municipalityId: sanRoqueId,
        emailAddress: INVITEE,
        role: BARANGAY_ADMIN,
        invitedByRole: SUPER_ADMIN_ROLE,
        invitedByPlatformActor: PLATFORM_ACTOR,
        expiresAt: futureExpiry(),
      }),
    ).rejects.toThrow();
  });

  /**
   * A *spent* row is history rather than an outstanding invitation: a colleague
   * who left and is being invited back has one, and it must not refuse anybody.
   */
  it("does not refuse an address whose earlier invitation is resolved", async () => {
    await asMunicipalAdmin();
    await recordMunicipalInvitation({
      resolvedAt: new Date("2026-09-01T00:00:00.000Z"),
      clerkUserId: "user_2left",
    });
    asPlatformAdmin();

    expect((await invite(sanRoqueId, inviteInput())).status).toBe(201);
  });

  /** Another municipality's outstanding invitation is not this one's business. */
  it("does not refuse an address another municipality has invited", async () => {
    await asMunicipalAdmin();
    await recordMunicipalInvitation();
    asPlatformAdmin();

    expect((await invite(exampleCityId, inviteInput())).status).toBe(201);
    expect(await pendingRows()).toHaveLength(2);
  });

  /**
   * Clerk's own side of the same question, which the table cannot answer: an
   * invitation issued through Clerk's dashboard leaves no row here.
   */
  it("still refuses an address Clerk already holds a pending invitation for", async () => {
    asPlatformAdmin();
    expect((await invite(sanRoqueId, inviteInput())).status).toBe(201);

    // The row the first invitation wrote is gone, so only Clerk knows.
    await db.delete(pendingInvitations);
    asPlatformAdmin();

    const response = await invite(sanRoqueId, inviteInput());
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expect(body.error.fieldErrors?.emailAddress).toMatch(/already has an invitation/i);
    expect(pendingFor(SAN_ROQUE_ORG)).toHaveLength(1);
  });

  it("refuses an address that is already a member, naming the municipality", async () => {
    clerk.members.set(SAN_ROQUE_ORG, new Set([INVITEE]));
    asPlatformAdmin();

    const response = await invite(sanRoqueId, inviteInput());
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(422);
    expect(body.error.fieldErrors?.emailAddress).toMatch(
      /already has a member with this address/i,
    );
    expect(await pendingRows()).toEqual([]);
  });
});

/**
 * The invariant the column pair carries, asserted against the constraint rather
 * than against a convention (#68).
 */
describe("one inviter per row, not two", () => {
  const insert = (values: Record<string, unknown>) =>
    db.insert(pendingInvitations).values({
      clerkInvitationId: "orginv_probe",
      municipalityId: sanRoqueId,
      emailAddress: INVITEE,
      role: BARANGAY_ADMIN,
      expiresAt: futureExpiry(),
      ...values,
    } as never);

  it("refuses a row claiming a municipal actor and a platform one", async () => {
    await asMunicipalAdmin();

    const [actor] = await db.select().from(users).where(eq(users.clerkUserId, MUNICIPAL_ACTOR));

    expect(actor).toBeDefined();

    await expect(
      insert({
        invitedBy: actor!.id,
        invitedByRole: MUNICIPAL_ADMIN,
        invitedByPlatformActor: PLATFORM_ACTOR,
      }),
    ).rejects.toThrow();
  });

  /**
   * Mutual exclusion and not "exactly one", because `invited_by` is `set null`
   * on the actor: a departed administrator's row may be removed while an
   * invitation they sent is outstanding, and requiring one would turn that
   * deletion into a constraint violation. The capacity survives on
   * `invited_by_role` either way.
   */
  it("accepts a row with neither, which is a departed administrator's", async () => {
    await asMunicipalAdmin();

    await expect(
      insert({ invitedBy: null, invitedByRole: MUNICIPAL_ADMIN }),
    ).resolves.not.toThrow();
  });
});

describe("the audit row (§46)", () => {
  it("records the actor, the platform capacity, the municipality, the role and the barangay", async () => {
    asPlatformAdmin();

    const response = await invite(
      sanRoqueId,
      inviteInput({ barangayId: sanRoqueBarangayId }),
    );
    const { data } = (await response.json()) as InvitationBody;
    const [row, ...rest] = await invitationAudit();

    expect(response.status).toBe(201);
    expect(rest).toEqual([]);
    expect(row).toMatchObject({
      // The municipality the event happened *to*: §46's trail is read per
      // tenant, and this belongs on San Roque's.
      municipalityId: sanRoqueId,
      barangayId: null,
      // Null, because a platform actor has no mirror row (§20.2). The capacity
      // is the role, and the actor is in the values.
      actorId: null,
      actorRole: SUPER_ADMIN_ROLE,
      entityType: USER_INVITATION_ENTITY_TYPE,
      entityId: null,
      action: USER_INVITED,
      correlationId: CORRELATION_ID,
      ipAddress: "203.0.113.9",
      userAgent: "vitest",
    });
    expect(row!.newValues).toEqual({
      emailAddress: INVITEE,
      role: BARANGAY_ADMIN,
      barangayId: sanRoqueBarangayId,
      clerkInvitationId: data!.id,
      invitedByPlatformActor: PLATFORM_ACTOR,
    });
  });

  /**
   * The criterion the ticket is named for: on one municipality's trail, a
   * platform-initiated invitation must be tellable from its own administrator's.
   */
  it("is distinguishable from a municipal administrator's row", async () => {
    asPlatformAdmin();
    await invite(sanRoqueId, inviteInput());

    const [row] = await invitationAudit();

    expect(row!.actorRole).toBe(SUPER_ADMIN_ROLE);
    expect(row!.actorId).toBeNull();
    expect(row!.newValues).toMatchObject({ invitedByPlatformActor: PLATFORM_ACTOR });
  });
});

/**
 * CODING_STANDARDS 8.2: the denial half, at the route handler seam. Every case
 * holds a *valid* body, so what is refused is the actor and never their input.
 */
describe("who may not invite from the platform (§21.4)", () => {
  const refused = async (municipalityId = sanRoqueId) => {
    const response = await invite(municipalityId, inviteInput());
    const body = (await response.json()) as ErrorBody;

    expect(response.status).toBe(403);
    expect(body.error.code).toBe("FORBIDDEN");
    expect(clerk.invitations).toEqual([]);
    expect(await pendingRows()).toEqual([]);
    expect(await invitationAudit()).toEqual([]);
  };

  it("refuses an actor with no platform grant", async () => {
    beginRequest(PLATFORM_HOST);
    clerk.session = {
      userId: PLATFORM_ACTOR,
      orgId: undefined,
      orgRole: undefined,
      orgPermissions: undefined,
    };
    clerk.publicMetadata = {};

    await refused();
  });

  /**
   * §21.4's own sentence, and the one this ticket exists to keep: a permission
   * carried in an organization token can never authorize a platform-scoped
   * operation. The actor holds `org:user:invite` for the very municipality
   * being named, and is refused — before the grant is even asked about,
   * because the request resolved to a tenant at all.
   */
  it("refuses an actor holding org:user:invite for the target municipality", async () => {
    await asMunicipalAdmin();

    await refused();
  });

  /**
   * And the reverse is not a back door either: holding `super_admin` while
   * *inside* an organization does not carry the platform's authority into it,
   * because the request is tenant-scoped and refused for that reason alone.
   */
  it("refuses a super_admin whose request arrived inside an organization", async () => {
    await asMunicipalAdmin({ superAdmin: true });

    await refused();
  });

  it("refuses an anonymous request", async () => {
    beginRequest(PLATFORM_HOST);
    clerk.session = {
      userId: null,
      orgId: undefined,
      orgRole: undefined,
      orgPermissions: undefined,
    };

    const response = await invite(sanRoqueId, inviteInput());

    expect(response.status).toBe(401);
    expect(clerk.invitations).toEqual([]);
  });
});

describe("the roster the picker is filled from (§21.4, §55)", () => {
  it("answers with the named municipality's barangays and no other's", async () => {
    asPlatformAdmin();

    const response = await roster(sanRoqueId);
    const body = (await response.json()) as {
      data: { barangays: { id: string; name: string }[] };
    };

    expect(response.status).toBe(200);

    const ids = body.data.barangays.map((barangay) => barangay.id);

    expect(ids).toContain(sanRoqueBarangayId);
    expect(ids).not.toContain(exampleCityBarangayId);
  });

  it("refuses an actor with no platform grant", async () => {
    beginRequest(PLATFORM_HOST);
    clerk.session = {
      userId: PLATFORM_ACTOR,
      orgId: undefined,
      orgRole: undefined,
      orgPermissions: undefined,
    };
    clerk.publicMetadata = {};

    expect((await roster(sanRoqueId)).status).toBe(403);
  });

  it("refuses a municipality the invitation would refuse too", async () => {
    asPlatformAdmin();

    expect((await roster(plainviewId)).status).toBe(422);
  });
});
