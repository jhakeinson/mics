import { auth, clerkClient } from "@clerk/nextjs/server";
import { headers } from "next/headers";
import { cache } from "react";

import type { SessionRefusalReason } from "@/lib/auth/refusal";
import type { RequestContext } from "@/lib/auth/request-context";
import { resolveScope } from "@/lib/auth/scope";
import { correlationId } from "@/lib/logging/server";
import { currentTenant } from "@/modules/tenants/current-tenant";
import { actorMemberships, type ActorMembership } from "@/modules/users";

import { isActiveMembership, readAccountStatus } from "./account-status";

/**
 * Session resolution: the one function that turns an incoming request into a
 * `RequestContext`, or into a refusal (PRD §20, ADR-0002).
 *
 * One function on purpose. It is the single seam a test mocks to put a route
 * handler in front of any session it likes, and — more importantly — the
 * single place the §20 reconciliation happens, so there is no second path that
 * reads a claim and skips it (CODING_STANDARDS 1.7).
 *
 * It reads claims through the Clerk SDK and never by parsing the session
 * token: claim names differ between Clerk token versions (§16.1), and a
 * hand-rolled parse would also be a second, unverified verification.
 */

export type SessionResolution =
  | { readonly kind: "RESOLVED"; readonly context: RequestContext }
  | { readonly kind: "REFUSED"; readonly reason: SessionRefusalReason };

/** The actor's role and permissions in one organization, however they were read. */
type Membership = {
  readonly organizationId: string;
  readonly role: string | null;
  readonly permissions: readonly string[];
};

/**
 * The actor's membership of one organization, read from Clerk's Backend API.
 *
 * Only reached when the active organization is not the hostname's, which is
 * §20.1's multi-organization user: the token describes the wrong organization,
 * so the role and permissions this request runs under have to come from the
 * membership of the right one rather than from the claim.
 */
async function findMembership(
  clerkUserId: string,
  organizationId: string,
): Promise<Membership | null> {
  const client = await clerkClient();
  const memberships = await client.users.getOrganizationMembershipList({
    userId: clerkUserId,
    // A user belongs to a handful of municipalities at most (§20.1's regional
    // consultant); paging past the first hundred would be a different problem.
    limit: 100,
  });

  const membership = memberships.data.find(
    (candidate) => candidate.organization.id === organizationId,
  );

  return membership
    ? {
        organizationId,
        role: membership.role,
        permissions: membership.permissions,
      }
    : null;
}

/** What §46 records about the caller, read from the request's headers. */
async function caller(): Promise<Pick<RequestContext, "ipAddress" | "userAgent">> {
  const inbound = await headers();
  // The first hop is the client; the rest are proxies. Recorded as observed
  // rather than validated — the column is text for that reason.
  const forwarded = inbound.get("x-forwarded-for")?.split(",")[0]?.trim();

  return {
    ipAddress: forwarded || null,
    userAgent: inbound.get("user-agent"),
  };
}

/**
 * Resolves the current request to a context or a refusal.
 *
 * The order of the checks is part of the guarantee. Authentication and account
 * status come first, so their answers are the same on every hostname and
 * cannot be used to probe which municipalities exist. Only then does the
 * hostname's tenant meet the session's active organization, and the hostname
 * wins: a member of the hostname's municipality is re-scoped to it, and
 * everybody else is refused identically (§20.1, CODING_STANDARDS 1.7).
 *
 * Status is asked twice for that reason, and it is one rule asked twice rather
 * than two rules: `isActiveMembership` in `./account-status` is the only place
 * `users.status` is read as an answer. Actor-wide before the hostname, so a
 * fully deactivated account is refused everywhere alike; and against the
 * membership that ends up serving the request, because that is the one §16.5
 * means and it is not knowable earlier.
 */
async function resolveSession(): Promise<SessionResolution> {
  const { userId, orgId, orgRole, orgPermissions } = await auth();

  if (!userId) {
    return { kind: "REFUSED", reason: "UNAUTHENTICATED" };
  }

  // Before the tenant lookup, so a deactivated account is refused on the
  // hostname it belongs to and on every other one alike (§16.5, §56.2).
  if ((await readAccountStatus(userId)) !== "ACTIVE") {
    return { kind: "REFUSED", reason: "ACCOUNT_INACTIVE" };
  }

  const resolution = await currentTenant();

  if (resolution.kind === "NO_TENANT") {
    return { kind: "REFUSED", reason: "NO_TENANT" };
  }

  const [id, callerFields] = await Promise.all([correlationId(), caller()]);

  const context = (fields: {
    municipalityId: string | null;
    membership: Membership | null;
    mirrored: ActorMembership | null;
  }): SessionResolution => {
    const role = fields.membership?.role ?? null;

    return {
      kind: "RESOLVED",
      context: {
        municipalityId: fields.municipalityId,
        clerkUserId: userId,
        organizationId: fields.membership?.organizationId ?? null,
        // The mirror row, so an audit entry names a `users` row that exists
        // (§16.2, §46). Both are null only where there is no membership to
        // mirror — the platform's own hostname (§20.2).
        actorId: fields.mirrored?.id ?? null,
        // The role held *at the time*, mirrored rather than claimed, so a later
        // role change does not rewrite history (§46). It is used for listing,
        // for audit and for §27's flag targeting, and never for a permission
        // decision: those are Clerk's claims, in `permissions` below (§16.1,
        // §16.2).
        actorRole: fields.mirrored?.role ?? null,
        permissions: fields.membership?.permissions ?? [],
        // The role is Clerk's and the barangay is MICS's, which is the whole
        // reason the mirror exists (§16.4, §22.1). Scope narrows *which rows*,
        // so the role it is derived from is the one Clerk asserted rather than
        // the read model's copy of it; the assignment has no other source.
        // A barangay role with no assignment still resolves to no access
        // (§56.1, CODING_STANDARDS 1.4).
        scope: resolveScope(role, fields.mirrored?.barangayId ?? null),
        correlationId: id,
        ...callerFields,
      },
    };
  };

  // The platform's own hostname has no tenant, and a user there may
  // legitimately have no active organization (§8.1, §20.2). It carries no
  // scope: whatever §21.4 lets `super_admin` do there, it is not reaching a
  // municipality's rows through this context.
  if (resolution.kind === "PLATFORM") {
    return context({ municipalityId: null, membership: null, mirrored: null });
  }

  const { tenant } = resolution;

  if (tenant.clerkOrgId === null) {
    return { kind: "REFUSED", reason: "TENANT_NOT_PROVISIONED" };
  }

  // Refused rather than reconciled: re-scoping needs an organization to
  // re-scope *from*, and a session with none carries no role and no
  // permissions. Choosing one for the user server-side would be the
  // application picking a tenant, which is §14's whole prohibition; the user
  // picks one (§65) and comes back.
  if (!orgId) {
    return { kind: "REFUSED", reason: "NO_ACTIVE_ORGANIZATION" };
  }

  const membership =
    orgId === tenant.clerkOrgId
      ? {
          organizationId: orgId,
          role: orgRole ?? null,
          permissions: orgPermissions ?? [],
        }
      : await findMembership(userId, tenant.clerkOrgId);

  if (membership === null) {
    return { kind: "REFUSED", reason: "NOT_A_MEMBER" };
  }

  // The mirror row for the organization the request is *served as*, which is
  // the reconciled one and not whichever the token called active (§20.1).
  // Already in hand: the status check above read the actor's memberships, and
  // `actorMemberships` is memoized, so this costs no second query (ADR-0002).
  const mirrored = (await actorMemberships(userId)).find(
    (row) => row.clerkOrgId === tenant.clerkOrgId,
  );

  // Clerk says the membership exists and the mirror has not heard of it yet:
  // the webhook has not landed (§16.3). Refused, because there is no actor to
  // record and no barangay to scope by, and both would have to be invented.
  // Its own reason for the log, and `NOT_FOUND` on the wire like every other
  // tenant refusal (§15, CODING_STANDARDS 7.2).
  if (mirrored === undefined) {
    return { kind: "REFUSED", reason: "NOT_MIRRORED" };
  }

  // The same rule as the check above, now that there is a tenant to apply it
  // to. `users.status` is a column on a membership, so "is this actor active"
  // only becomes the question §16.5 actually asks — *is the membership serving
  // this request live* — once §20's reconciliation has named it. Reachable
  // whenever MICS deactivates ahead of Clerk, which is precisely the revocation
  // latency 1.8 exists to beat: the claim above still asserts the role, and the
  // column says no.
  if (!isActiveMembership(mirrored)) {
    return { kind: "REFUSED", reason: "ACCOUNT_INACTIVE" };
  }

  return context({ municipalityId: tenant.municipalityId, membership, mirrored });
}

/**
 * Memoized for the life of the request by React's `cache`, so the resolution
 * costs one `auth()`, one mirror read and at most one Clerk membership lookup
 * however many callers ask — the "resolved once per request" of ADR-0002, and
 * the same reason `currentTenant` is wrapped. The mirror read is memoized in
 * its own right (`actorMemberships`), so the status check and the actor row
 * share it rather than querying twice.
 *
 * `cache` and not a module-level variable: the process serves every tenant's
 * requests, and a value cached across them would hand one actor's context to
 * another's request.
 */
export const resolveRequestContext = cache(resolveSession);

/**
 * Whether the current request carries a signed-in Clerk session.
 *
 * Kept inside the single Clerk server SDK seam (`session.ts`) so site chrome
 * such as `RootLayout` can seed its sign-in / sign-out control without
 * importing `@clerk/nextjs/server` directly (pinned by
 * `tests/unit/clerk-sdk-boundary.test.ts`). Grants no authorization — only
 * answers whether a session exists at all.
 */
export const hasAuthenticatedSession = cache(async (): Promise<boolean> => {
  const { userId } = await auth();
  return userId !== null;
});
