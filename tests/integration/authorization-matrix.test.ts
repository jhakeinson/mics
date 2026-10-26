import { NextRequest } from "next/server";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  auditLogs,
  barangays,
  municipalities,
  municipalityDomains,
  residents,
  featureFlags,
  systemSettings,
  users,
} from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

/**
 * §78's authorization matrix, asserted as a matrix (ticket #63).
 *
 * Every earlier ticket in Phase 5 carries the denials it owns, and each is
 * right about its own surface. What none of them can catch is the defect that
 * lives *between* two of them and belongs to neither: a permission granted on
 * one surface and forgotten on the next, a scope check that a second handler
 * spells differently, an absent scope that denies here and widens there. So
 * this file enumerates the grid — every actor §21.2 declares against every
 * tenant-owned surface the phase ships — as data, and compares each cell
 * against a status written down by hand.
 *
 * Written down by hand, deliberately. The expected column is not derived from
 * `ROLE_PERMISSION_MATRIX` or from the authorizers, because a table computed
 * from the code under test agrees with it by construction and would keep
 * agreeing with it after a regression (CODING_STANDARDS 8.4, 8.5). The actors'
 * *permissions* do come from the matrix, because that is what Clerk is
 * reconciled to (ADR-0014) and therefore what a real session carries; the
 * answers do not.
 *
 * It runs at the route handler seam against the local Postgres, so the proxy's
 * header handling, §20's reconciliation, the permission and scope pairing
 * (CODING_STANDARDS 1.3), the repositories' predicates (§61), the transactions
 * (§84) and the error contract (§85) are all production code. Clerk is the one
 * thing faked, at the SDK boundary (§16.1) — the session resolver is the seam
 * its own header names for this, and faking the SDK underneath it rather than
 * the resolver itself is what keeps §20.1's reconciliation in the run: a
 * forged organization claim has to meet the real code that re-scopes it, or
 * the row of the matrix that says so proves nothing.
 *
 * Residents are Phase 6, and that shapes two rows rather than being an excuse
 * for them. "Reads their own barangay's rows" is asserted over the two
 * barangay-scoped surfaces that exist today — the audit trail (§46) and the
 * staff list (§56) — which a barangay *administrator* reaches and a barangay
 * *employee* reaches neither of: §21.3 grants the employee only resident,
 * duplicate and report permissions, none of which names a surface this phase
 * ships. That is a fact about Phase 5 and not a missing cell, and it is
 * asserted as one below rather than left as a column of refusals a reader has
 * to explain to themselves. The same goes for "municipal employee → modify
 * resident ✗": the permission is absent from the role, so it never reaches a
 * session and no handler written in Phase 6 can find it there.
 *
 * Barangay-scoped *writes* are therefore asserted nowhere, because there are
 * none to assert: every write surface the phase ships belongs to the
 * municipality (§55, §56). Phase 6's resident routes are where that row of §78
 * becomes checkable, and this file is where the case for it belongs.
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
  invitations: [] as { organizationId: string; emailAddress: string }[],
  nextId: 0,
}));

vi.mock("next/headers", () => ({
  headers: async () => request.headers,
}));

vi.mock("next/cache", () => ({
  // The write routes revalidate ADR-0004's tags. Outside a Next request there
  // is no cache to invalidate, and the real function throws.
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
        updateOrganizationMembership: async (params: { userId: string }) => ({
          id: `orgmem_${params.userId}`,
        }),
        deleteOrganizationMembership: async (params: { userId: string }) => ({
          id: `orgmem_${params.userId}`,
        }),
        createOrganizationMembership: async (params: { userId: string }) => ({
          id: `orgmem_${params.userId}`,
        }),
        getOrganizationInvitationList: async ({
          organizationId,
        }: {
          organizationId: string;
        }) => {
          const matching = clerk.invitations.filter(
            (invitation) => invitation.organizationId === organizationId,
          );

          return { data: matching, totalCount: matching.length };
        },
        createOrganizationInvitation: async (params: {
          organizationId: string;
          emailAddress: string;
          role: string;
        }) => {
          clerk.invitations.push({
            organizationId: params.organizationId,
            emailAddress: params.emailAddress,
          });

          return {
            id: `orginv_${++clerk.nextId}`,
            organizationId: params.organizationId,
            emailAddress: params.emailAddress,
            role: params.role,
            status: "pending" as const,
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
        },
      },
    }),
  };
});

const { db, closeClient } = await import("@/db/client");
const { seed, DEMO_MUNICIPALITIES, demoBarangays } = await import("@/db/seed");
const { trustedRequestHeaders } = await import("@/proxy");
const { currentScopeKey } = await import("@/lib/api/server-fetch");
const { SCOPE_KEY_PARAM } = await import("@/lib/api/scope-key");
const { ROLE_PERMISSION_MATRIX } = await import("@/lib/authorization/role-matrix");
const { ORGANIZATION_ROLES, resolveScope, scopeAllowsBarangay } =
  await import("@/lib/auth/scope");
const { requireMunicipalityWideScope } = await import("@/lib/auth/tenant-request-context");
type MaybeScope = import("@/lib/auth/scope").MaybeScope;
type ScopedRequestContext = import("@/lib/auth/tenant-request-context").ScopedRequestContext;
type TenantRequestContext = import("@/lib/auth/tenant-request-context").TenantRequestContext;
const { writeAuditLog } = await import("@/modules/audit");
const { uuidV7 } = await import("@/lib/utils/uuid");
const { GET: AUDIT_LIST } = await import("@/app/api/audit-logs/route");
const { GET: AUDIT_READ } = await import("@/app/api/audit-logs/[id]/route");
const { GET: USER_LIST } = await import("@/app/api/users/route");
const { PATCH: USER_ASSIGN } = await import("@/app/api/users/[id]/route");
const { PUT: USER_STATUS } = await import("@/app/api/users/[id]/status/route");
const { POST: USER_INVITE } = await import("@/app/api/users/invitations/route");
const { GET: BARANGAY_LIST, POST: BARANGAY_CREATE } = await import("@/app/api/barangays/route");
const { PATCH: BARANGAY_EDIT } = await import("@/app/api/barangays/[id]/route");
const { PUT: BARANGAY_STATUS } = await import("@/app/api/barangays/[id]/status/route");
const { GET: BRANDING_READ } = await import("@/app/api/branding/route");
const { GET: PLATFORM_MUNICIPALITIES } = await import("@/app/api/municipalities/route");
const { mirrorMembership } = await import("../helpers/mirror");
const { assembledSecurityRoutes, SECURITY_ROUTE_MATRIX } = await import("./security-route-inventory");
const { featureFlagRowCache } = await import("@/modules/feature-flags/source");
const { serverEnv } = await import("@/lib/env");
const ASSEMBLED_ROUTES = await assembledSecurityRoutes();

const CORRELATION_ID = "8d4b1f77-0c2e-4f16-9c8a-2a5f3e0b71c4";

const SAN_ROQUE_HOST = "sanroque.localhost:3000";
const EXAMPLE_CITY_HOST = "examplecity.localhost:3000";
const SAN_ROQUE_ORG = "org_2sanroque";
const EXAMPLE_CITY_ORG = "org_2examplecity";

/** The actor every case signs in as, unless the case is about somebody else. */
const ACTOR_USER = "user_2actor";
/** The colleague the user-management writes are aimed at. */
const TARGET_USER = "user_2target";

/** A well-formed id that names no row in any municipality (§15, §79). */
const NOWHERE_ID = uuidV7();

let sanRoqueId = "";
let exampleCityId = "";

/**
 * The fixtures a case runs against, rebuilt for every one of them.
 *
 * Rebuilt rather than shared because half the grid mutates: an assignment, a
 * deactivation and a barangay rename would otherwise be visible to the cases
 * that follow, and a denial that only held because an earlier case had already
 * changed the row is exactly the "right answer for the wrong reason" this
 * ticket is about.
 */
const fixture = {
  barangayOne: "",
  barangayTwo: "",
  exampleCityBarangay: "",
  auditOwnBarangay: "",
  auditOtherBarangay: "",
  auditMunicipalityWide: "",
  auditExampleCity: "",
  targetUserId: "",
};

/* -------------------------------------------------------------------------- */
/* The request, the session, and the surfaces                                  */
/* -------------------------------------------------------------------------- */

/**
 * Starts a request as one arrives: the raw inbound headers go through
 * `src/proxy.ts`, so anything a client sent under a name the application sets
 * for itself is gone before a handler sees it (§80, CODING_STANDARDS 2.2).
 *
 * The correlation id is pinned back afterwards. The proxy mints a fresh one per
 * request, as it must (§86), and it is the one field two otherwise identical
 * responses legitimately differ in — pinning it is what makes "byte-identical"
 * a question about authorization rather than about the clock.
 */
function beginRequest(host: string, path: string): void {
  const headers = trustedRequestHeaders(
    new NextRequest(`http://${host}${path}`, {
      headers: new Headers({
        host,
        "user-agent": "vitest",
        "x-forwarded-for": "203.0.113.11",
      }),
    }),
  );

  headers.set(CORRELATION_HEADER, CORRELATION_ID);

  request.scope = {};
  request.headers = headers;
}

/**
 * A signed-in member, and the mirror row behind the membership Clerk asserts.
 *
 * Both together: a tenant request whose actor has no `users` row is refused as
 * `NOT_MIRRORED` before any handler runs (§16.2, §16.3), so a suite that signs
 * a session in has to mirror it.
 */
async function signIn(session: {
  userId?: string;
  host: string;
  orgId?: string;
  orgRole?: string;
  orgPermissions?: readonly string[];
  mirrored?: readonly {
    clerkOrgId: string;
    role?: string;
    barangayId?: string | null;
    status?: "ACTIVE" | "INACTIVE";
  }[];
}): Promise<void> {
  const userId = session.userId ?? ACTOR_USER;

  clerk.session = {
    userId,
    orgId: session.orgId,
    orgRole: session.orgRole,
    orgPermissions: session.orgPermissions === undefined ? undefined : [...session.orgPermissions],
  };

  const mirrored =
    session.mirrored ??
    (session.orgId === undefined ? [] : [{ clerkOrgId: session.orgId, role: session.orgRole }]);

  for (const row of mirrored) {
    await mirrorMembership(db, {
      municipalityId: row.clerkOrgId === SAN_ROQUE_ORG ? sanRoqueId : exampleCityId,
      clerkOrgId: row.clerkOrgId,
      clerkUserId: userId,
      role: row.role ?? "org:municipal_employee",
      barangayId: row.barangayId ?? null,
      status: row.status ?? "ACTIVE",
    });
  }
}

/**
 * The URL a read arrives at, carrying ADR-0004's scope key — the one
 * `serverApiFetch` would have appended, computed the same way from the same
 * resolved context. What happens to a read carrying the wrong key, or none, is
 * `tenant-isolation.test.ts`'s subject and not this file's.
 */
async function readUrl(path: string): Promise<URL> {
  const url = new URL(`http://${request.headers.get("host")}${path}`);
  const key = await currentScopeKey();

  if (key !== null) {
    url.searchParams.set(SCOPE_KEY_PARAM, key);
  }

  return url;
}

const json = (host: string, path: string, method: string, body: unknown) =>
  new Request(`http://${host}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

/**
 * One column of the grid: a tenant-owned surface, invoked exactly as a route
 * handler is invoked in production.
 *
 * `permission` and `scopeRule` are documentation of what the surface asks for
 * and take no part in the assertion — the expected status is written out per
 * cell below. They are here so a reader can see at a glance which pair of
 * §21.3 and §22 a failing cell is about.
 */
type Surface = {
  readonly key: string;
  readonly description: string;
  /** The path the request arrives on, which is what the proxy resolves a tenant from. */
  readonly path: string;
  readonly permission: string;
  readonly scopeRule: "actor-scoped" | "municipality-wide" | "platform";
  readonly call: (host: string) => Promise<Response>;
};

const SURFACES: readonly Surface[] = [
  {
    key: "auditList",
    description: "GET /api/audit-logs",
    path: "/api/audit-logs",
    permission: "org:audit:read",
    scopeRule: "actor-scoped",
    call: async () => AUDIT_LIST(new Request(await readUrl("/api/audit-logs"))),
  },
  {
    key: "auditOwnBarangayRow",
    description: "GET /api/audit-logs/{a row of the actor's own barangay}",
    path: "/api/audit-logs/{id}",
    permission: "org:audit:read",
    scopeRule: "actor-scoped",
    call: async () => auditRead(fixture.auditOwnBarangay),
  },
  {
    key: "auditOtherBarangayRow",
    description: "GET /api/audit-logs/{a row of another barangay}",
    path: "/api/audit-logs/{id}",
    permission: "org:audit:read",
    scopeRule: "actor-scoped",
    call: async () => auditRead(fixture.auditOtherBarangay),
  },
  {
    key: "auditMunicipalityRow",
    description: "GET /api/audit-logs/{a row whose barangay_id is null}",
    path: "/api/audit-logs/{id}",
    permission: "org:audit:read",
    scopeRule: "actor-scoped",
    call: async () => auditRead(fixture.auditMunicipalityWide),
  },
  {
    key: "userList",
    description: "GET /api/users",
    path: "/api/users",
    permission: "org:user:read",
    scopeRule: "actor-scoped",
    call: async () => USER_LIST(new Request(await readUrl("/api/users"))),
  },
  {
    key: "userAssign",
    description: "PATCH /api/users/{id}",
    path: "/api/users/{id}",
    permission: "org:user:update",
    scopeRule: "municipality-wide",
    call: async (host) =>
      USER_ASSIGN(
        json(host, `/api/users/${fixture.targetUserId}`, "PATCH", {
          role: "org:barangay_employee",
          barangayId: fixture.barangayTwo,
        }),
        { params: Promise.resolve({ id: fixture.targetUserId }) } as RouteContext<"/api/users/[id]">,
      ),
  },
  {
    key: "userStatus",
    description: "PUT /api/users/{id}/status",
    path: "/api/users/{id}/status",
    permission: "org:user:deactivate",
    scopeRule: "municipality-wide",
    call: async (host) =>
      USER_STATUS(
        json(host, `/api/users/${fixture.targetUserId}/status`, "PUT", { status: "INACTIVE" }),
        {
          params: Promise.resolve({ id: fixture.targetUserId }),
        } as RouteContext<"/api/users/[id]/status">,
      ),
  },
  {
    key: "userInvite",
    description: "POST /api/users/invitations",
    path: "/api/users/invitations",
    permission: "org:user:invite",
    scopeRule: "municipality-wide",
    call: async (host) =>
      USER_INVITE(
        json(host, "/api/users/invitations", "POST", {
          emailAddress: "matrix.invitee@example.gov.ph",
          role: "org:barangay_employee",
        }),
      ),
  },
  {
    key: "barangayList",
    description: "GET /api/barangays",
    path: "/api/barangays",
    permission: "org:barangay:read",
    scopeRule: "municipality-wide",
    call: async () => BARANGAY_LIST(new Request(await readUrl("/api/barangays"))),
  },
  {
    key: "barangayCreate",
    description: "POST /api/barangays",
    path: "/api/barangays",
    permission: "org:barangay:create",
    scopeRule: "municipality-wide",
    call: async (host) =>
      BARANGAY_CREATE(
        json(host, "/api/barangays", "POST", { name: "Matrix", psgcCode: "0484822999" }),
      ),
  },
  {
    key: "barangayEdit",
    description: "PATCH /api/barangays/{id}",
    path: "/api/barangays/{id}",
    permission: "org:barangay:update",
    scopeRule: "municipality-wide",
    call: async (host) =>
      BARANGAY_EDIT(
        json(host, `/api/barangays/${fixture.barangayOne}`, "PATCH", {
          contactInformation: "matrix@example.gov.ph",
        }),
        {
          params: Promise.resolve({ id: fixture.barangayOne }),
        } as RouteContext<"/api/barangays/[id]">,
      ),
  },
  {
    key: "barangayStatus",
    description: "PUT /api/barangays/{id}/status",
    path: "/api/barangays/{id}/status",
    permission: "org:barangay:update",
    scopeRule: "municipality-wide",
    call: async (host) =>
      BARANGAY_STATUS(
        json(host, `/api/barangays/${fixture.barangayOne}/status`, "PUT", { status: "INACTIVE" }),
        {
          params: Promise.resolve({ id: fixture.barangayOne }),
        } as RouteContext<"/api/barangays/[id]/status">,
      ),
  },
  {
    key: "brandingRead",
    description: "GET /api/branding",
    path: "/api/branding",
    permission: "org:branding:read",
    scopeRule: "municipality-wide",
    call: async () => BRANDING_READ(new Request(await readUrl("/api/branding"))),
  },
  {
    key: "platformMunicipalities",
    description: "GET /api/municipalities",
    path: "/api/municipalities",
    permission: "municipality.read (§21.4, not an organization permission)",
    scopeRule: "platform",
    call: async () => PLATFORM_MUNICIPALITIES(new Request(await readUrl("/api/municipalities"))),
  },
];

const auditRead = (id: string) =>
  readUrl(`/api/audit-logs/${id}`).then((url) =>
    AUDIT_READ(new Request(url), { params: Promise.resolve({ id }) }),
  );

/* -------------------------------------------------------------------------- */
/* The actors                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * One row of the grid: a §21.2 role, the §21.3 permissions Clerk grants it, and
 * the §22.1 barangay assignment MICS holds for it.
 *
 * The permissions come from `ROLE_PERMISSION_MATRIX` on purpose. That file is
 * the source the Clerk instance is reconciled to (ADR-0014), so a session
 * carrying anything else is a session that cannot exist — inventing a
 * permission list here would test a user nobody can be.
 */
type Actor = {
  readonly key: string;
  readonly description: string;
  readonly role: (typeof ORGANIZATION_ROLES)[number];
  /** Null is §56.1's newly accepted member, and it must deny (CODING_STANDARDS 1.4). */
  readonly barangay: "own" | null;
};

const ACTORS: readonly Actor[] = [
  {
    key: "municipalAdmin",
    description: "a municipal administrator",
    role: "org:municipal_admin",
    barangay: null,
  },
  {
    key: "municipalEmployee",
    description: "a municipal employee",
    role: "org:municipal_employee",
    barangay: null,
  },
  {
    key: "barangayAdmin",
    description: "a barangay administrator assigned to Barangay 1",
    role: "org:barangay_admin",
    barangay: "own",
  },
  {
    key: "barangayEmployee",
    description: "a barangay employee assigned to Barangay 1",
    role: "org:barangay_employee",
    barangay: "own",
  },
  // The two rows below answer `403` everywhere, including for a row in the
  // barangay a cross-barangay actor is told `404` about, and the difference is
  // deliberate rather than an oversight (#60 raised it, #63 settled it).
  //
  // Scope is not probeable when the *same actor* cannot tell an existing row
  // from an absent one, and these two cannot: they are refused at the scope
  // boundary before any row is named, so `auditOwnBarangayRow` and
  // `auditOtherBarangayRow` are identically `403` for them. The `404` a
  // barangay actor gets is what hides a row from somebody who *does* hold a
  // scope and could otherwise compare the two answers (§15,
  // CODING_STANDARDS 7.2). Aligning the codes across actor classes would hide
  // nothing further; a member with no assignment is refused because they hold
  // no scope at all (§56.1), which is a fact about them and not about any row.
  {
    key: "unassignedBarangayAdmin",
    description: "a barangay administrator with no barangay assigned",
    role: "org:barangay_admin",
    barangay: null,
  },
  {
    key: "unassignedBarangayEmployee",
    description: "a barangay employee with no barangay assigned",
    role: "org:barangay_employee",
    barangay: null,
  },
];

/**
 * The grid itself: the status each actor gets from each surface.
 *
 * Every cell is a literal, and every cell is load-bearing. `403` is a refusal
 * the actor is entitled to be told about — they are a member of this
 * municipality, so saying "not you" discloses nothing about another tenant
 * (CODING_STANDARDS 7.2). `404` is the refusal that must not disclose: the row
 * exists, in this municipality, and the actor's scope does not reach it, so
 * they are told what somebody asking for a row that exists nowhere is told
 * (§15, §79). The two are not interchangeable, and which one a cell holds is
 * the substance of this file.
 */
type Grid = Readonly<Record<string, Readonly<Record<string, number>>>>;

const EXPECTED: Grid = {
  // The audit trail: `org:audit:read`, then the actor's scope decides the rows.
  auditList: {
    municipalAdmin: 200,
    municipalEmployee: 200,
    barangayAdmin: 200,
    barangayEmployee: 403,
    unassignedBarangayAdmin: 403,
    unassignedBarangayEmployee: 403,
  },
  auditOwnBarangayRow: {
    municipalAdmin: 200,
    municipalEmployee: 200,
    barangayAdmin: 200,
    barangayEmployee: 403,
    unassignedBarangayAdmin: 403,
    unassignedBarangayEmployee: 403,
  },
  // The row §78's "Barangay 1 user → Barangay 2 resident ✗" is about, and the
  // reason it is `404` rather than `403`: a `FORBIDDEN` here would tell the
  // actor the row exists.
  auditOtherBarangayRow: {
    municipalAdmin: 200,
    municipalEmployee: 200,
    barangayAdmin: 404,
    barangayEmployee: 403,
    unassignedBarangayAdmin: 403,
    unassignedBarangayEmployee: 403,
  },
  // A row belonging to the municipality and to no barangay. Not everybody's
  // row: a barangay scope reaches it no more than it reaches another
  // barangay's (CODING_STANDARDS 1.4).
  auditMunicipalityRow: {
    municipalAdmin: 200,
    municipalEmployee: 200,
    barangayAdmin: 404,
    barangayEmployee: 403,
    unassignedBarangayAdmin: 403,
    unassignedBarangayEmployee: 403,
  },
  // §56's staff list: `org:user:read`, which a municipal *employee* does not
  // hold — consolidation is over residents, not over colleagues.
  userList: {
    municipalAdmin: 200,
    municipalEmployee: 403,
    barangayAdmin: 200,
    barangayEmployee: 403,
    unassignedBarangayAdmin: 403,
    unassignedBarangayEmployee: 403,
  },
  // Membership is the municipality's to grant (§56), so all three writes are
  // the administrator's. §21.3 gives no other role `org:user:update`,
  // `deactivate` or `invite`, so — as with the barangay roster — the refusal
  // these cells record is the permission's and the scope check behind it is
  // the second lock.
  userAssign: {
    municipalAdmin: 200,
    municipalEmployee: 403,
    barangayAdmin: 403,
    barangayEmployee: 403,
    unassignedBarangayAdmin: 403,
    unassignedBarangayEmployee: 403,
  },
  userStatus: {
    municipalAdmin: 200,
    municipalEmployee: 403,
    barangayAdmin: 403,
    barangayEmployee: 403,
    unassignedBarangayAdmin: 403,
    unassignedBarangayEmployee: 403,
  },
  userInvite: {
    municipalAdmin: 201,
    municipalEmployee: 403,
    barangayAdmin: 403,
    barangayEmployee: 403,
    unassignedBarangayAdmin: 403,
    unassignedBarangayEmployee: 403,
  },
  // §55's roster is the municipality's own record, and every one of these
  // refusals is the *permission's*: §21.3 grants no barangay permission to
  // anybody but `municipal_admin`, so `requirePermission` refuses the other
  // five before the scope check is reached. Recorded that way round
  // deliberately — the authorizer also calls `requireMunicipalityWideScope`,
  // and it would be easy to read these cells as proof of it. They are not,
  // and no role §21.2 declares can prove it through a real session: see
  // "the second lock nothing in §21.3 can turn" below.
  barangayList: {
    municipalAdmin: 200,
    municipalEmployee: 403,
    barangayAdmin: 403,
    barangayEmployee: 403,
    unassignedBarangayAdmin: 403,
    unassignedBarangayEmployee: 403,
  },
  barangayCreate: {
    municipalAdmin: 201,
    municipalEmployee: 403,
    barangayAdmin: 403,
    barangayEmployee: 403,
    unassignedBarangayAdmin: 403,
    unassignedBarangayEmployee: 403,
  },
  barangayEdit: {
    municipalAdmin: 200,
    municipalEmployee: 403,
    barangayAdmin: 403,
    barangayEmployee: 403,
    unassignedBarangayAdmin: 403,
    unassignedBarangayEmployee: 403,
  },
  barangayStatus: {
    municipalAdmin: 200,
    municipalEmployee: 403,
    barangayAdmin: 403,
    barangayEmployee: 403,
    unassignedBarangayAdmin: 403,
    unassignedBarangayEmployee: 403,
  },
  // §17's branding, and the same reading as the barangay roster above: the
  // refusal is `org:branding:read` missing, not the scope.
  brandingRead: {
    municipalAdmin: 200,
    municipalEmployee: 403,
    barangayAdmin: 403,
    barangayEmployee: 403,
    unassignedBarangayAdmin: 403,
    unassignedBarangayEmployee: 403,
  },
  // §21.4: an organization permission cannot authorize a platform-scoped
  // operation, and a municipal administrator holds *every* one of §21.3's
  // twenty-seven. The refusal is the same for all six, so it cannot be read as
  // a statement about which municipality the caller is in.
  platformMunicipalities: {
    municipalAdmin: 403,
    municipalEmployee: 403,
    barangayAdmin: 403,
    barangayEmployee: 403,
    unassignedBarangayAdmin: 403,
    unassignedBarangayEmployee: 403,
  },
};

type Cell = {
  readonly name: string;
  readonly surface: Surface;
  readonly actor: Actor;
  readonly expected: number;
};

/**
 * The cross product, built rather than written out, so a surface or an actor
 * added above is a case immediately and a cell left out of `EXPECTED` is a
 * failure rather than a silence.
 */
/** One of the grid's actors by key, so a case names a row rather than restating it. */
const actorNamed = (key: string): Actor => ACTORS.find((actor) => actor.key === key)!;

const CELLS: readonly Cell[] = SURFACES.flatMap((surface) =>
  ACTORS.map((actor) => ({
    name: `${surface.description} — ${actor.description}`,
    surface,
    actor,
    expected: EXPECTED[surface.key]?.[actor.key] ?? Number.NaN,
  })),
);

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                    */
/* -------------------------------------------------------------------------- */

/** San Roque's barangays, rebuilt so ids are known and statuses are fresh. */
async function rebuildBarangays(): Promise<void> {
  await db.execute(sql`truncate table ${residents} cascade`);
  await db.delete(users);
  await db.delete(barangays);

  for (const [municipalityId, demo] of [
    [sanRoqueId, DEMO_MUNICIPALITIES[0]!] as const,
    [exampleCityId, DEMO_MUNICIPALITIES[1]!] as const,
  ]) {
    await db
      .insert(barangays)
      .values(
        demoBarangays(demo.municipality.psgcCode).map((barangay) => ({
          ...barangay,
          municipalityId,
        })),
      );
  }

  const sanRoque = await db
    .select({ id: barangays.id, name: barangays.name })
    .from(barangays)
    .where(eq(barangays.municipalityId, sanRoqueId));

  // Named rather than taken in order: the seed deliberately includes a
  // deactivated barangay (§47), and picking one by position would eventually
  // aim the status write at a row that is already where it is being put — a
  // `409` that looks like an authorization failure and is not.
  const byName = (name: string) => sanRoque.find((row) => row.name === name)!.id;

  fixture.barangayOne = byName("Barangay 1");
  fixture.barangayTwo = byName("Poblacion");

  const [otherTenant] = await db
    .select({ id: barangays.id })
    .from(barangays)
    .where(eq(barangays.municipalityId, exampleCityId))
    .orderBy(barangays.name)
    .limit(1);

  fixture.exampleCityBarangay = otherTenant!.id;
}

/** Audit rows written through the real writer, so the denials run on real rows. */
async function rebuildAuditTrail(): Promise<void> {
  // `truncate` rather than `delete`: the trail is append-only in the database
  // as well as in the code, and a `delete` is refused by the trigger
  // `0018_audit_logs_append_only.sql` puts on the table (#109,
  // CODING_STANDARDS 4.6). Resetting a fixture is the one thing `TRUNCATE` is
  // deliberately still allowed to do.
  await db.execute(sql`truncate table ${auditLogs} cascade`);

  const write = (municipalityId: string, action: string, barangayId: string | null) =>
    writeAuditLog(
      {
        municipalityId,
        actorId: null,
        actorRole: "org:municipal_admin",
        correlationId: CORRELATION_ID,
      },
      db,
      { entityType: "municipality", entityId: municipalityId, action, barangayId },
    );

  fixture.auditOwnBarangay = (
    await write(sanRoqueId, "barangay.updated", fixture.barangayOne)
  ).id;
  fixture.auditOtherBarangay = (
    await write(sanRoqueId, "barangay.updated", fixture.barangayTwo)
  ).id;
  fixture.auditMunicipalityWide = (
    await write(sanRoqueId, "municipality.updated", null)
  ).id;
  fixture.auditExampleCity = (await write(exampleCityId, "municipality.updated", null)).id;
}

/** The colleague the user-management writes are aimed at — never the actor. */
async function mirrorTargetUser(): Promise<void> {
  fixture.targetUserId = await mirrorMembership(db, {
    municipalityId: sanRoqueId,
    clerkOrgId: SAN_ROQUE_ORG,
    clerkUserId: TARGET_USER,
    role: "org:barangay_employee",
    barangayId: fixture.barangayOne,
  });
}

/** Signs one of the grid's actors in on San Roque's hostname. */
async function signInAs(actor: Actor, path: string): Promise<void> {
  beginRequest(SAN_ROQUE_HOST, path);
  await signIn({
    host: SAN_ROQUE_HOST,
    orgId: SAN_ROQUE_ORG,
    orgRole: actor.role,
    orgPermissions: ROLE_PERMISSION_MATRIX[actor.role],
    mirrored: [
      {
        clerkOrgId: SAN_ROQUE_ORG,
        role: actor.role,
        barangayId: actor.barangay === "own" ? fixture.barangayOne : null,
      },
    ],
  });
}

beforeAll(async () => {
  // This suite truncates; refuse to do that to anything but the throwaway
  // database `.env.test` names (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);

  await db.execute(
    sql`truncate table ${municipalities}, ${auditLogs}, ${systemSettings} cascade`,
  );
  await seed(db);

  const psgcCodes = DEMO_MUNICIPALITIES.map((demo) => demo.municipality.psgcCode);

  [sanRoqueId, exampleCityId] = await Promise.all(
    psgcCodes.slice(0, 2).map(async (psgcCode) => {
      const [row] = await db
        .select({ id: municipalities.id })
        .from(municipalities)
        .where(eq(municipalities.psgcCode, psgcCode));

      return row!.id;
    }),
  );
});

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});

  clerk.session = { userId: null, orgId: undefined, orgRole: undefined, orgPermissions: undefined };
  clerk.publicMetadata = {};
  clerk.memberships = [];
  clerk.invitations = [];

  // The seed leaves `clerk_org_id` null; §20's reconciliation needs one.
  await Promise.all(
    [
      [sanRoqueId, SAN_ROQUE_ORG],
      [exampleCityId, EXAMPLE_CITY_ORG],
    ].map(([id, clerkOrgId]) =>
      db.update(municipalities).set({ clerkOrgId }).where(eq(municipalities.id, id!)),
    ),
  );

  await rebuildBarangays();
  await rebuildAuditTrail();
  await mirrorTargetUser();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(db);
});

/* -------------------------------------------------------------------------- */
/* The grid                                                                    */
/* -------------------------------------------------------------------------- */

describe("§78's authorization matrix, enumerated", () => {
  /**
   * The guard that makes the enumeration a checklist rather than a decoration.
   *
   * A grid built from two arrays disappears silently when either empties — a
   * bad merge, a refactor that moves the surfaces elsewhere — and `it.each([])`
   * registers no cases and reports success. So the count is asserted before any
   * of it runs, and every cell is asserted to have an expectation written for
   * it (CODING_STANDARDS 8.5).
   */
  it("covers every surface against every actor, and is not empty", () => {
    expect(SURFACES.length).toBeGreaterThan(0);
    expect(ACTORS.length).toBeGreaterThan(0);
    expect(CELLS.length).toBe(SURFACES.length * ACTORS.length);

    expect(CELLS.filter((cell) => Number.isNaN(cell.expected)).map((cell) => cell.name)).toEqual(
      [],
    );

    // Every role §21.2 declares appears, so a fifth one cannot be added to the
    // platform without a row here.
    expect(new Set(ACTORS.map((actor) => actor.role))).toEqual(new Set(ORGANIZATION_ROLES));

    // Both halves of §22 are exercised, and so is §21.4's separate authority.
    expect(new Set(SURFACES.map((surface) => surface.scopeRule))).toEqual(
      new Set(["actor-scoped", "municipality-wide", "platform"]),
    );
  });

  it.each(CELLS)("$name", async ({ surface, actor, expected }) => {
    await signInAs(actor, surface.path);

    const response = await surface.call(SAN_ROQUE_HOST);

    expect(response.status).toBe(expected);
  });
});

/* -------------------------------------------------------------------------- */
/* The rows that need more than a status                                       */
/* -------------------------------------------------------------------------- */

/** Everything observable about a response, which is what §79 compares. */
async function answer(response: Response) {
  return {
    status: response.status,
    body: await response.text(),
    headers: [...response.headers].sort(),
  };
}

describe("a barangay-scoped actor reaching outside their barangay (§15, §22)", () => {
  it("is answered byte-identically to an id that exists nowhere", async () => {
    await signInAs(actorNamed("barangayAdmin"), "/api/audit-logs");

    // Two requests differing only in the id: one names a row that genuinely
    // exists, in this municipality, in the barangay next door; the other names
    // nothing at all. If the first were distinguishable from the second, scope
    // would be probeable — a `FORBIDDEN` where a `NOT_FOUND` belongs tells an
    // attacker the row is there (CODING_STANDARDS 7.2).
    const otherBarangay = await answer(await auditRead(fixture.auditOtherBarangay));
    const nowhere = await answer(await auditRead(NOWHERE_ID));

    expect(otherBarangay).toEqual(nowhere);
    expect(otherBarangay.status).toBe(404);
    expect(otherBarangay.body).not.toContain(fixture.auditOtherBarangay);
  });

  it("is answered byte-identically for a row belonging to no barangay", async () => {
    await signInAs(actorNamed("barangayAdmin"), "/api/audit-logs");

    // A null `barangay_id` is the municipality's own row, not everybody's
    // (CODING_STANDARDS 1.4). It is refused exactly as the neighbour's row is,
    // and exactly as nothing at all is.
    expect(await answer(await auditRead(fixture.auditMunicipalityWide))).toEqual(
      await answer(await auditRead(NOWHERE_ID)),
    );
  });

  it("sees only its own barangay's rows in the list, and no others (§61)", async () => {
    await signInAs(actorNamed("barangayAdmin"), "/api/audit-logs");

    const response = await AUDIT_LIST(new Request(await readUrl("/api/audit-logs")));
    const body = (await response.json()) as { data?: { entries?: { id: string }[] } };

    expect(response.status).toBe(200);
    expect(body.data?.entries?.map((entry) => entry.id)).toEqual([fixture.auditOwnBarangay]);
  });
});

describe("the pure predicate against the query's (#63)", () => {
  /**
   * `scopeAllowsBarangay` and `actorScoped` are the same rule written twice —
   * once in TypeScript for a caller holding a row, once in SQL for a caller
   * building a query. Nothing but this makes them agree, and they did not: the
   * pure one used to deny a municipality-wide scope a row carrying no
   * `barangay_id`, while the query returned it. Neither side had a caller that
   * noticed, which is exactly the defect that lives between two tickets.
   *
   * So the grid is run through both, and the answers are compared. The route is
   * the authority here — it is what a request actually meets — and the pure
   * function is what a Phase 6 caller will reach for with a resident row
   * already in hand.
   */
  const scopeOf = (actor: Actor): MaybeScope =>
    resolveScope(actor.role, actor.barangay === "own" ? fixture.barangayOne : null);

  it("answers each cell exactly as the route handler answers it", async () => {
    const rows = () =>
      [
        { name: "the actor's own barangay", id: fixture.auditOwnBarangay, barangayId: fixture.barangayOne },
        { name: "another barangay", id: fixture.auditOtherBarangay, barangayId: fixture.barangayTwo },
        { name: "no barangay", id: fixture.auditMunicipalityWide, barangayId: null },
      ] as const;

    const compared: { cell: string; pure: boolean; served: boolean }[] = [];

    for (const actor of ACTORS) {
      // Only the actors who hold `org:audit:read` can be compared: for anybody
      // else the route refuses on the permission, which says nothing about
      // scope, and comparing the two would be the "right answer for the wrong
      // reason" this file exists to catch.
      if (!new Set<string>(ROLE_PERMISSION_MATRIX[actor.role]).has("org:audit:read")) {
        continue;
      }

      for (const row of rows()) {
        await signInAs(actor, "/api/audit-logs");

        compared.push({
          cell: `${actor.description} → ${row.name}`,
          pure: scopeAllowsBarangay(scopeOf(actor), row.barangayId),
          served: (await auditRead(row.id)).status === 200,
        });
      }
    }

    expect(compared.length).toBeGreaterThan(0);
    expect(compared.filter((entry) => entry.pure !== entry.served)).toEqual([]);
    // And the comparison is not vacuous: both answers occur.
    expect(new Set(compared.map((entry) => entry.served))).toEqual(new Set([true, false]));
  });
});

describe("a municipal employee (§78: reads across, writes nowhere)", () => {
  it("reads every barangay's rows in the municipality", async () => {
    await signInAs(actorNamed("municipalEmployee"), "/api/audit-logs");

    const response = await AUDIT_LIST(new Request(await readUrl("/api/audit-logs")));
    const body = (await response.json()) as { data?: { entries?: { id: string }[] } };

    expect(response.status).toBe(200);
    expect(body.data?.entries?.map((entry) => entry.id).sort()).toEqual(
      [
        fixture.auditOwnBarangay,
        fixture.auditOtherBarangay,
        fixture.auditMunicipalityWide,
      ].sort(),
    );
    // And nothing of the other municipality's, on the same read (§79).
    expect(body.data?.entries?.map((entry) => entry.id)).not.toContain(fixture.auditExampleCity);
  });

  it("holds no resident write permission at all, so no handler can find one (§21.3)", () => {
    // §78's "municipal employee → modify resident ✗". Residents are Phase 6, so
    // the row is asserted where it is decidable today: the permission is not in
    // the role, therefore never in a session, therefore not available to any
    // handler written later (CODING_STANDARDS 1.6).
    const held = new Set<string>(ROLE_PERMISSION_MATRIX["org:municipal_employee"]);

    expect(
      [
        "org:resident:create",
        "org:resident:update",
        "org:resident:archive",
        "org:resident:restore",
      ].filter((permission) => held.has(permission)),
    ).toEqual([]);
    // The read they *do* hold, so the assertion above is about the writes and
    // not about an empty role.
    expect(held.has("org:resident:read")).toBe(true);
  });
});

describe("a barangay employee, in a phase with no residents (§21.3)", () => {
  it("holds no permission naming any surface this phase ships", () => {
    // The whole `barangayEmployee` column of the grid is `403`, and this is
    // why: not an oversight in the matrix, and not a role that may do nothing —
    // every grant it holds is over records Phase 6 introduces.
    const held = ROLE_PERMISSION_MATRIX["org:barangay_employee"];

    expect(held.length).toBeGreaterThan(0);
    expect(
      held.filter((permission) =>
        SURFACES.some((surface) => surface.permission === permission),
      ),
    ).toEqual([]);
    // And what it does hold is the resident work §78's "Barangay 1 user →
    // Barangay 1 resident ✓" is about, waiting for the routes to exist.
    expect(new Set<string>(held).has("org:resident:create")).toBe(true);
  });

  it("is refused every surface, and its administrator is not", async () => {
    // Stated as a difference so the column is legible: the two roles differ
    // only in §21.3's grants, and the administrator's extra grants are exactly
    // what turns three of the cells.
    const served: Record<string, string[]> = { barangayEmployee: [], barangayAdmin: [] };

    for (const key of ["barangayEmployee", "barangayAdmin"]) {
      for (const surface of SURFACES) {
        await signInAs(actorNamed(key), surface.path);

        if ((await surface.call(SAN_ROQUE_HOST)).status < 400) {
          served[key]!.push(surface.key);
        }

        await rebuildBarangays();
        await rebuildAuditTrail();
        await mirrorTargetUser();
      }
    }

    expect(served.barangayEmployee).toEqual([]);
    expect(served.barangayAdmin).toEqual(["auditList", "auditOwnBarangayRow", "userList"]);
  });
});

describe("a barangay-scoped role with no barangay assigned (§56.1, CODING_STANDARDS 1.4)", () => {
  /**
   * Asserted across surfaces rather than on one, which is the point of the row:
   * "no access" has to be a property of the absent scope and not of whichever
   * authorizer happened to be written carefully. The grid above already runs it
   * over all fourteen; this states the invariant in one place so a future
   * surface that answers such an actor is a named failure.
   */
  it("is refused by every tenant-owned surface alike", async () => {
    const actor = actorNamed("unassignedBarangayAdmin");
    const statuses: Record<string, number> = {};

    for (const surface of SURFACES) {
      await signInAs(actor, surface.path);
      statuses[surface.key] = (await surface.call(SAN_ROQUE_HOST)).status;

      // The fixtures a write consumed, restored for the next surface.
      await rebuildBarangays();
      await rebuildAuditTrail();
      await mirrorTargetUser();
    }

    expect(Object.values(statuses).length).toBe(SURFACES.length);
    expect(Object.entries(statuses).filter(([, status]) => status < 400)).toEqual([]);
  });

  /**
   * The loop above is honest about *what* the answers are and weak about *why*:
   * on nine of the fourteen surfaces a barangay administrator holds no
   * permission either, so the refusal would be the same with a barangay
   * assigned. A row that passes for that reason proves nothing about scope.
   *
   * So the claim is made again on the two surfaces where the permission *is*
   * held — §46's trail and §56's staff list, the two barangay-scoped reads the
   * phase ships — and made as a difference: the same actor, the same claim, the
   * same permissions, with and without `users.barangay_id`. That is more than
   * one surface and more than one authorizer, which is what makes "no access" a
   * property of the absent scope rather than of `requireAuditReader`.
   */
  it.each([
    {
      name: "the audit trail (§46)",
      permission: "org:audit:read",
      call: async () => AUDIT_LIST(new Request(await readUrl("/api/audit-logs"))),
    },
    {
      name: "the staff list (§56)",
      permission: "org:user:read",
      call: async () => USER_LIST(new Request(await readUrl("/api/users"))),
    },
  ])("is refused $name while holding the permission it is refused under", async (surface) => {
    const actor = actorNamed("unassignedBarangayAdmin");

    // Without this the case would be about a missing permission and would say
    // nothing at all about scope.
    expect(new Set<string>(ROLE_PERMISSION_MATRIX[actor.role]).has(surface.permission)).toBe(true);

    await signInAs(actor, "/api/audit-logs");
    expect((await surface.call()).status).toBe(403);

    // The same actor with a barangay assigned is served, so the only difference
    // between the two runs is `users.barangay_id`.
    await signInAs({ ...actor, barangay: "own" }, "/api/audit-logs");
    expect((await surface.call()).status).toBe(200);
  });
});

describe("the second lock nothing in §21.3 can turn", () => {
  /**
   * `requireMunicipalityWideScope` is the scope half of the municipality-wide
   * surfaces, and no role §21.2 declares can reach it: a barangay-scoped actor
   * holds none of the permissions those surfaces check, so `requirePermission`
   * refuses first and the cells in the grid above record *that* (§21.3,
   * CODING_STANDARDS 1.3).
   *
   * Which is exactly why it is worth asserting directly. The pairing is
   * belt-and-braces on purpose — either lock alone would be one check, and 1.3
   * asks for both — and a lock nothing currently turns is a lock nobody would
   * notice had broken. It is pure, so it is asserted on a context rather than
   * through a session: inventing a Clerk membership holding
   * `org:barangay:read` with a barangay scope would be testing a user the
   * instance cannot produce.
   */
  const contextWith = (scope: ScopedRequestContext["scope"]): TenantRequestContext => ({
    municipalityId: sanRoqueId,
    clerkUserId: ACTOR_USER,
    organizationId: SAN_ROQUE_ORG,
    actorId: null,
    actorRole: "org:barangay_admin",
    permissions: [...ROLE_PERMISSION_MATRIX["org:municipal_admin"]],
    scope,
    correlationId: CORRELATION_ID,
    ipAddress: null,
    userAgent: null,
  });

  it("refuses a barangay-scoped actor a municipality-wide row, permission or no permission", () => {
    expect(() =>
      requireMunicipalityWideScope(contextWith({ kind: "BARANGAY", barangayId: fixture.barangayOne })),
    ).toThrow();

    // And serves the municipality-wide one, so the refusal is the scope kind
    // and not the function refusing everybody.
    expect(requireMunicipalityWideScope(contextWith({ kind: "MUNICIPALITY" })).scope).toEqual({
      kind: "MUNICIPALITY",
    });
  });

  it("refuses an absent scope before it asks which kind it is", () => {
    expect(() => requireMunicipalityWideScope(contextWith(null as never))).toThrow();
  });
});

describe("a user deactivated in MICS, presenting a valid session token (§16.5)", () => {
  it("is refused a context that would otherwise resolve", async () => {
    const actor = ACTORS.find((a) => a.key === "municipalAdmin")!;

    // First, the control: this exact session is served. Without it the refusal
    // below could be any of a dozen unrelated ones.
    await signInAs(actor, "/api/audit-logs");
    expect((await AUDIT_LIST(new Request(await readUrl("/api/audit-logs")))).status).toBe(200);

    // Nothing about the session changes — same user, same claim, same
    // permissions. The column changes, and `users.status` is the immediate
    // authority on access (§56.2, CODING_STANDARDS 1.8).
    await db.update(users).set({ status: "INACTIVE" }).where(eq(users.clerkUserId, ACTOR_USER));

    beginRequest(SAN_ROQUE_HOST, "/api/audit-logs");
    expect((await AUDIT_LIST(new Request(await readUrl("/api/audit-logs")))).status).toBe(403);
  });
});

describe("the organization claim against the hostname (§20.1, CODING_STANDARDS 1.7)", () => {
  it("refuses a forged claim naming an organization Clerk lists no membership of", async () => {
    beginRequest(SAN_ROQUE_HOST, "/api/audit-logs");
    await signIn({
      host: SAN_ROQUE_HOST,
      orgId: "org_2forged",
      orgRole: "org:municipal_admin",
      orgPermissions: ROLE_PERMISSION_MATRIX["org:municipal_admin"],
      mirrored: [{ clerkOrgId: SAN_ROQUE_ORG, role: "org:municipal_admin" }],
    });
    clerk.memberships = [];

    // The claim is not the authority. The hostname's municipality is, and
    // membership of *it* is re-read from Clerk, which has none to report.
    expect((await AUDIT_LIST(new Request(await readUrl("/api/audit-logs")))).status).toBe(404);
  });

  it("re-scopes a stale claim naming the other municipality, rather than serving it", async () => {
    beginRequest(SAN_ROQUE_HOST, "/api/audit-logs");
    await signIn({
      host: SAN_ROQUE_HOST,
      // The token was minted while the user had City of Example active. The
      // hostname is San Roque's, and the hostname wins.
      orgId: EXAMPLE_CITY_ORG,
      orgRole: "org:municipal_admin",
      orgPermissions: ROLE_PERMISSION_MATRIX["org:municipal_admin"],
      mirrored: [
        { clerkOrgId: EXAMPLE_CITY_ORG, role: "org:municipal_admin" },
        { clerkOrgId: SAN_ROQUE_ORG, role: "org:municipal_employee" },
      ],
    });
    clerk.memberships = [
      {
        organization: { id: EXAMPLE_CITY_ORG },
        role: "org:municipal_admin",
        permissions: [...ROLE_PERMISSION_MATRIX["org:municipal_admin"]],
      },
      {
        organization: { id: SAN_ROQUE_ORG },
        role: "org:municipal_employee",
        permissions: [...ROLE_PERMISSION_MATRIX["org:municipal_employee"]],
      },
    ];

    const response = await AUDIT_LIST(new Request(await readUrl("/api/audit-logs")));
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(body).toContain(fixture.auditMunicipalityWide);
    expect(body).not.toContain(fixture.auditExampleCity);

    // Re-scoped and not merely re-tenanted: the permissions serving the request
    // are San Roque's membership's, so the administrator's claim buys nothing.
    beginRequest(SAN_ROQUE_HOST, "/api/barangays");
    expect(
      (await BARANGAY_LIST(new Request(await readUrl("/api/barangays")))).status,
    ).toBe(403);
  });
});

describe("Municipality A's user against Municipality B's API data (§79)", () => {
  it("reaches none of it, and is told what an id naming nothing is told", async () => {
    await signInAs(actorNamed("municipalAdmin"), "/api/audit-logs");

    // An id that genuinely exists, in the other municipality. The tenant
    // predicate is part of the lookup, so there is no check that refuses it by
    // name and nothing in the answer confirms it is there (§15, §79).
    expect(await answer(await auditRead(fixture.auditExampleCity))).toEqual(
      await answer(await auditRead(NOWHERE_ID)),
    );

    const list = await AUDIT_LIST(new Request(await readUrl("/api/audit-logs")));

    expect(await list.text()).not.toContain(fixture.auditExampleCity);
  });

  it("cannot reach the other municipality's rows by moving to its hostname", async () => {
    beginRequest(EXAMPLE_CITY_HOST, "/api/audit-logs");
    await signIn({
      host: EXAMPLE_CITY_HOST,
      orgId: SAN_ROQUE_ORG,
      orgRole: "org:municipal_admin",
      orgPermissions: ROLE_PERMISSION_MATRIX["org:municipal_admin"],
      mirrored: [{ clerkOrgId: SAN_ROQUE_ORG, role: "org:municipal_admin" }],
    });
    clerk.memberships = [];

    // Not a member of the hostname's municipality: refused, and refused as
    // `NOT_FOUND` like every other tenant refusal.
    expect((await AUDIT_LIST(new Request(await readUrl("/api/audit-logs")))).status).toBe(404);
  });
});

describe("an organization permission against a platform-scoped operation (§21.4)", () => {
  it("is refused however privileged the membership, and identically for every role", async () => {
    const statuses: Record<string, number> = {};

    for (const actor of ACTORS) {
      await signInAs(actor, "/api/municipalities");
      statuses[actor.key] = (
        await PLATFORM_MUNICIPALITIES(new Request(await readUrl("/api/municipalities")))
      ).status;
    }

    // One value for all of them, so the response cannot be read as *why* — in
    // particular so it does not vary with the municipality or the role
    // (CODING_STANDARDS 7.2).
    expect(new Set(Object.values(statuses))).toEqual(new Set([403]));

    // And it is not that the actor merely lacks the platform grant: even
    // `super_admin` metadata cannot rescue a request being served inside a
    // tenant, because the organization context is what §21.4 refuses.
    clerk.publicMetadata = { micsPlatformRole: "super_admin" };
    await signInAs(actorNamed("municipalAdmin"), "/api/municipalities");

    expect(
      (await PLATFORM_MUNICIPALITIES(new Request(await readUrl("/api/municipalities")))).status,
    ).toBe(403);
  });
});

describe("§60's tenant-aware uniqueness, at the route seam", () => {
  const create = (host: string, body: unknown) =>
    BARANGAY_CREATE(json(host, "/api/barangays", "POST", body));

  it("refuses a second barangay of the same name inside one municipality", async () => {
    await signInAs(actorNamed("municipalAdmin"), "/api/barangays");

    const first = await create(SAN_ROQUE_HOST, { name: "Mabini", psgcCode: "0484822991" });
    const second = await create(SAN_ROQUE_HOST, { name: "Mabini", psgcCode: "0484822992" });
    const body = (await second.json()) as {
      error?: { code: string; fieldErrors?: Record<string, string> };
    };

    expect(first.status).toBe(201);
    // `422` and a field error rather than a bare conflict: the administrator
    // has to change what they typed, and §85 puts that on the field they typed
    // it into (ADR-0015).
    expect(second.status).toBe(422);
    expect(body.error?.code).toBe("VALIDATION_FAILED");
    expect(body.error?.fieldErrors?.name).toBeDefined();
  });

  it("lets the same name exist in two municipalities at once", async () => {
    await signInAs(actorNamed("municipalAdmin"), "/api/barangays");
    const inSanRoque = await create(SAN_ROQUE_HOST, { name: "Mabini", psgcCode: "0484822991" });

    beginRequest(EXAMPLE_CITY_HOST, "/api/barangays");
    await signIn({
      host: EXAMPLE_CITY_HOST,
      orgId: EXAMPLE_CITY_ORG,
      orgRole: "org:municipal_admin",
      orgPermissions: ROLE_PERMISSION_MATRIX["org:municipal_admin"],
      mirrored: [{ clerkOrgId: EXAMPLE_CITY_ORG, role: "org:municipal_admin" }],
    });
    const inExampleCity = await create(EXAMPLE_CITY_HOST, {
      name: "Mabini",
      psgcCode: "0484822993",
    });

    expect([inSanRoque.status, inExampleCity.status]).toEqual([201, 201]);

    const named = await db
      .select({ municipalityId: barangays.municipalityId })
      .from(barangays)
      .where(eq(barangays.name, "Mabini"));

    expect(new Set(named.map((row) => row.municipalityId))).toEqual(
      new Set([sanRoqueId, exampleCityId]),
    );
  });
});

/** Phase 12 extends the earlier success grid to EVERY exported API method. */
describe("assembled application attack matrix (#13, §78–§81)", () => {
  beforeEach(async () => {
    featureFlagRowCache.clear();
    for (const key of ["resident_registry", "duplicate_detection", "dashboard", "advanced_reports"]) {
      await db.insert(featureFlags).values({
        key, municipalityId: sanRoqueId, environment: serverEnv().FEATURE_FLAG_ENVIRONMENT, enabled: true,
      }).onConflictDoUpdate({
        target: [featureFlags.key, featureFlags.municipalityId, featureFlags.environment],
        set: { enabled: true },
      });
    }
  });

  function routePath(route: (typeof ASSEMBLED_ROUTES)[number], id = NOWHERE_ID) {
    return route.path.replaceAll("[id]", id).replaceAll("[key]", "advanced_reports")
      .replaceAll("[municipalityId]", exampleCityId);
  }

  async function invoke(route: (typeof ASSEMBLED_ROUTES)[number], options: {
    key?: string | null;
    query?: Record<string, string>;
    body?: unknown;
    id?: string;
  } = {}) {
    const path = routePath(route, options.id);
    const url = new URL(`http://${request.headers.get("host") ?? SAN_ROQUE_HOST}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) url.searchParams.set(key, value);
    const scopeKey = options.key === undefined ? await currentScopeKey() : options.key;
    if (scopeKey !== null) url.searchParams.set(SCOPE_KEY_PARAM, scopeKey);
    const req = new Request(url, {
      method: route.method,
      headers: { "content-type": "application/json" },
      ...(route.method === "GET" || route.method === "HEAD" ? {} : { body: JSON.stringify(options.body ?? {}) }),
    });
    return route.call(req, { params: Promise.resolve({
      id: options.id ?? NOWHERE_ID, key: "advanced_reports", municipalityId: exampleCityId,
    }) });
  }

  function hostileHeaders(host: string, route: (typeof ASSEMBLED_ROUTES)[number], inbound: Record<string, string>) {
    request.scope = {};
    request.headers = trustedRequestHeaders(new NextRequest(`http://${SAN_ROQUE_HOST}${routePath(route)}`, {
      headers: {
        host, "x-mics-tenant-slug": "examplecity", "x-mics-hostname": EXAMPLE_CITY_HOST,
        "x-mics-domain-kind": "PLATFORM_SUBDOMAIN", "x-mics-municipality-id": exampleCityId,
        ...inbound,
      },
    }));
    request.headers.set(CORRELATION_HEADER, CORRELATION_ID);
  }

  it("has a literal authorization row for every exported method, without stale or duplicate entries", () => {
    expect(ASSEMBLED_ROUTES.length).toBeGreaterThan(70);
    expect(ASSEMBLED_ROUTES.map((route) => route.name).sort()).toEqual(
      SECURITY_ROUTE_MATRIX.map(([name]) => name).sort(),
    );
    expect(new Set(SECURITY_ROUTE_MATRIX.map(([name]) => name)).size).toBe(SECURITY_ROUTE_MATRIX.length);
    expect(ASSEMBLED_ROUTES.every((route) => route.expected.length === ACTORS.length)).toBe(true);
  });

  it.each(ASSEMBLED_ROUTES)("$name checks all six role/scope pairings independently of UI", async (route) => {
    for (const [index, actor] of ACTORS.entries()) {
      await signInAs(actor, route.path);
      const response = await invoke(route);
      expect(response.status, `${route.name}: ${actor.key}`).toBe(route.expected[index]);
      // Consume export streams too: success must not hide a deferred failure.
      await response.text();
    }
  });

  it.each(ASSEMBLED_ROUTES)("$name refuses hostname/header/context attacks before touching a target", async (route) => {
    await signInAs(actorNamed("municipalAdmin"), route.path);
    const controlKey = await currentScopeKey();
    for (const [host, inbound] of [
      [EXAMPLE_CITY_HOST, {}],
      [SAN_ROQUE_HOST, { "x-forwarded-host": EXAMPLE_CITY_HOST }],
      [SAN_ROQUE_HOST, { "x-forwarded-host": "examplecity.localhost, sanroque.localhost" }],
      ["unknown-security.localhost:3000", {}],
      [SAN_ROQUE_HOST, { "x-forwarded-host": "https://sanroque.localhost" }],
    ] as const) {
      hostileHeaders(host, route, inbound);
      const response = await invoke(route, {
        key: controlKey,
        query: { municipalityId: sanRoqueId, barangayId: fixture.barangayOne },
        body: { municipalityId: sanRoqueId, barangayId: fixture.barangayOne },
      });
      expect(response.status, `${route.name}: ${host} ${JSON.stringify(inbound)}`).toBe(404);
      const body = await response.text();
      expect(body).not.toContain(exampleCityId);
      expect(body).not.toContain(SAN_ROQUE_ORG);
      expect(body).not.toContain("stack");
    }
  });

  it.each(ASSEMBLED_ROUTES.filter((route) => route.method === "GET"))(
    "$name rejects absent, forged and replayed scope keys", async (route) => {
      await signInAs(actorNamed("municipalAdmin"), route.path);
      const adminKey = await currentScopeKey();
      for (const key of [null, "forged", `${adminKey}x`]) {
        expect((await invoke(route, { key })).status, `${route.name}: ${key}`).toBe(422);
      }
      await signInAs(actorNamed("barangayEmployee"), route.path);
      expect((await invoke(route, { key: adminKey })).status).toBe(422);
    },
  );

  it.each(ASSEMBLED_ROUTES)("$name refuses a deactivated actor under an unchanged token", async (route) => {
    await signInAs(actorNamed("municipalAdmin"), route.path);
    const key = await currentScopeKey();
    await db.update(users).set({ status: "INACTIVE" }).where(eq(users.clerkUserId, ACTOR_USER));
    beginRequest(SAN_ROQUE_HOST, route.path);
    expect((await invoke(route, { key })).status).toBe(403);
  });

  it("refuses anonymous calls to every assembled method", async () => {
    for (const route of ASSEMBLED_ROUTES) {
      beginRequest(SAN_ROQUE_HOST, route.path);
      expect((await invoke(route)).status, route.name).toBe(401);
    }
  });

  it("serves super_admin platform reads and re-reads the metadata grant on the next call", async () => {
    clerk.session.userId = ACTOR_USER;
    clerk.publicMetadata = { micsPlatformRole: "super_admin" };
    for (const name of [
      "GET /api/municipalities", "GET /api/platform/audit", "GET /api/platform/domains",
      "GET /api/platform/feature-flags", "GET /api/platform/feature-flags/[key]",
    ]) {
      const route = ASSEMBLED_ROUTES.find((candidate) => candidate.name === name)!;
      beginRequest("localhost:3000", route.path);
      expect((await invoke(route)).status, name).toBe(200);
    }
    clerk.publicMetadata = {};
    beginRequest("localhost:3000", "/api/municipalities");
    expect((await invoke(ASSEMBLED_ROUTES.find((route) => route.name === "GET /api/municipalities")!)).status).toBe(403);
  });

  it("an unverified registered hostname is byte-identical to an unknown hostname on every method", async () => {
    const hostname = `pending-${uuidV7()}.example.gov.ph`;
    await db.insert(municipalityDomains).values({
      municipalityId: sanRoqueId, hostname, domainType: "CUSTOM_DOMAIN",
      status: "PENDING_VERIFICATION", isVerified: false, isActive: false,
    });
    await signInAs(actorNamed("municipalAdmin"), "/api/domains");
    for (const route of ASSEMBLED_ROUTES) {
      hostileHeaders(hostname, route, {});
      const pending = await answer(await invoke(route));
      hostileHeaders("unregistered-security.example.gov.ph", route, {});
      expect(pending, route.name).toEqual(await answer(await invoke(route)));
      expect(pending.status).toBe(404);
    }
  }, 20_000);

  it("foreign domain ids are byte-identical to absent ids for verify, promote and remove", async () => {
    const [foreign] = await db.select().from(municipalityDomains)
      .where(eq(municipalityDomains.municipalityId, exampleCityId)).limit(1);
    expect(foreign).toBeDefined();
    await signInAs(actorNamed("municipalAdmin"), "/api/domains");
    for (const name of ["POST /api/domains/[id]/verify", "POST /api/domains/[id]/primary", "DELETE /api/domains/[id]"]) {
      const route = ASSEMBLED_ROUTES.find((candidate) => candidate.name === name)!;
      const absent = await answer(await invoke(route));
      expect(absent.status).toBe(404);
      expect(await answer(await invoke(route, { id: foreign!.id }))).toEqual(absent);
    }
  });

  it.each(ASSEMBLED_ROUTES)("$name rejects a forged organization claim", async (route) => {
    await signInAs(actorNamed("municipalAdmin"), route.path);
    clerk.session.orgId = "org_forged_security";
    clerk.memberships = [];
    beginRequest(SAN_ROQUE_HOST, route.path);
    expect((await invoke(route)).status).toBe(404);
  });

  describe("real resident rows, not just authorization probes", () => {
    const rows = { own: "", neighbour: "", foreign: "" };
    const input = {
      firstName: "Security", lastName: "Fixture", dateOfBirth: "1990-01-15",
      sex: "MALE", civilStatus: "SINGLE",
    } as const;
    const namedRoute = (name: string) => ASSEMBLED_ROUTES.find((route) => route.name === name)!;

    beforeEach(async () => {
      for (const [key, municipalityId, barangayId, code] of [
        ["own", sanRoqueId, fixture.barangayOne, "RES-900001"],
        ["neighbour", sanRoqueId, fixture.barangayTwo, "RES-900002"],
        ["foreign", exampleCityId, fixture.exampleCityBarangay, "RES-900001"],
      ] as const) {
        const [row] = await db.insert(residents).values({
          ...input, municipalityId, barangayId, residentCode: code,
          normalizedName: "fixture security", mobileNumber: "09171234567", normalizedPhone: "09171234567",
        }).returning();
        rows[key] = row!.id;
      }
    });

    it.each([
      ["GET /api/residents/[id]", {}],
      ["PATCH /api/residents/[id]", { firstName: "Corrected" }],
      ["POST /api/residents/[id]/archive", { reason: "Security test" }],
      ["POST /api/residents/[id]/restore", {}],
      ["GET /api/residents/[id]/history", {}],
    ] as const)("%s gives byte-identical foreign, other-barangay and absent responses", async (name, body) => {
      await signInAs(actorNamed("barangayAdmin"), "/api/residents");
      const route = namedRoute(name);
      const absent = await answer(await invoke(route, { id: NOWHERE_ID, body }));
      expect(absent.status).toBe(404);
      for (const id of [rows.neighbour, rows.foreign]) {
        expect(await answer(await invoke(route, { id, body }))).toEqual(absent);
      }
      expect((await db.select().from(residents).where(eq(residents.id, rows.foreign)))[0]?.firstName).toBe(input.firstName);
    });

    it("serves the own-barangay read/edit and administrator archive/restore, but refuses municipal employee writes", async () => {
      await signInAs(actorNamed("barangayEmployee"), "/api/residents");
      expect((await invoke(namedRoute("GET /api/residents/[id]"), { id: rows.own })).status).toBe(200);
      expect((await invoke(namedRoute("PATCH /api/residents/[id]"), {
        id: rows.own, body: { firstName: "Corrected", municipalityId: exampleCityId, barangayId: fixture.exampleCityBarangay },
      })).status).toBe(200);
      const [updated] = await db.select().from(residents).where(eq(residents.id, rows.own));
      expect(updated).toMatchObject({ firstName: "Corrected", municipalityId: sanRoqueId, barangayId: fixture.barangayOne });

      await signInAs(actorNamed("barangayAdmin"), "/api/residents");
      expect((await invoke(namedRoute("POST /api/residents/[id]/archive"), { id: rows.own, body: { reason: "Security test" } })).status).toBe(200);
      expect((await invoke(namedRoute("POST /api/residents/[id]/restore"), { id: rows.own })).status).toBe(200);

      await signInAs(actorNamed("municipalEmployee"), "/api/residents");
      for (const id of [rows.own, rows.neighbour]) {
        expect((await invoke(namedRoute("GET /api/residents/[id]"), { id })).status).toBe(200);
        for (const name of ["PATCH /api/residents/[id]", "POST /api/residents/[id]/archive", "POST /api/residents/[id]/restore"]) {
          expect((await invoke(namedRoute(name), { id, body: { firstName: "Forbidden", reason: "Forbidden" } })).status).toBe(403);
        }
      }
    });

    it("inbound tenant hints and query/body municipality ids cannot refile a registration", async () => {
      await signInAs(actorNamed("barangayEmployee"), "/api/residents");
      const route = namedRoute("POST /api/residents");
      hostileHeaders(SAN_ROQUE_HOST, route, {});
      const response = await invoke(route, {
        query: { municipalityId: exampleCityId, barangayId: fixture.exampleCityBarangay },
        body: { ...input, firstName: "UniqueRegistration", municipalityId: exampleCityId, barangayId: fixture.exampleCityBarangay },
      });
      expect(response.status).toBe(201);
      const [created] = await db.select().from(residents).where(eq(residents.firstName, "UniqueRegistration"));
      expect(created).toMatchObject({ municipalityId: sanRoqueId, barangayId: fixture.barangayOne });
    });

    it("query scope manipulation cannot widen a barangay list or a municipal tenant", async () => {
      for (const actor of [actorNamed("barangayEmployee"), actorNamed("municipalEmployee")]) {
        await signInAs(actor, "/api/residents");
        const response = await invoke(namedRoute("GET /api/residents"), {
          query: { municipalityId: exampleCityId, barangayId: fixture.exampleCityBarangay },
        });
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(body).not.toContain(rows.foreign);
        if (actor.key === "barangayEmployee") {
          expect(body).toContain(rows.own);
          expect(body).not.toContain(rows.neighbour);
        }
      }
    });

    it("client flag cookies, headers and query state cannot enable the registry", async () => {
      await db.update(featureFlags).set({ enabled: false }).where(eq(featureFlags.key, "resident_registry"));
      featureFlagRowCache.clear();
      await signInAs(actorNamed("barangayEmployee"), "/api/residents");
      request.headers.set("cookie", 'resident_registry=true; feature_flags={"resident_registry":true}');
      request.headers.set("x-feature-flags", '{"resident_registry":true}');
      const response = await invoke(namedRoute("GET /api/residents"), {
        query: { resident_registry: "true", enabled: "true", environment: "production" },
      });
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain(rows.own);
    });
  });
});
