import { auth, clerkClient } from "@clerk/nextjs/server";
import { headers } from "next/headers";
import { cache } from "react";

import type { SessionRefusalReason } from "@/lib/auth/refusal";
import type { RequestContext } from "@/lib/auth/request-context";
import { resolveScope } from "@/lib/auth/scope";
import { correlationId } from "@/lib/logging/server";
import { currentTenant } from "@/modules/tenants/current-tenant";

import { readAccountStatus } from "./account-status";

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
  }): SessionResolution => {
    const role = fields.membership?.role ?? null;

    return {
      kind: "RESOLVED",
      context: {
        municipalityId: fields.municipalityId,
        clerkUserId: userId,
        organizationId: fields.membership?.organizationId ?? null,
        // The mirror is Phase 5 (§16.2); an audit row would rather name
        // nobody than a `users` row that does not exist yet.
        actorId: null,
        actorRole: role,
        permissions: fields.membership?.permissions ?? [],
        // The barangay assignment is MICS-owned and lives in the mirror
        // (§22.1), so it is null for the whole of this phase and a
        // barangay-scoped role therefore resolves to no access (§56.1,
        // CODING_STANDARDS 1.4). Phase 5 passes `users.barangay_id` here.
        scope: resolveScope(role, null),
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
    return context({ municipalityId: null, membership: null });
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

  return context({ municipalityId: tenant.municipalityId, membership });
}

/**
 * Memoized for the life of the request by React's `cache`, so the resolution
 * costs one `auth()`, one account-status read and at most one membership
 * lookup however many callers ask — the "resolved once per request" of
 * ADR-0002, and the same reason `currentTenant` is wrapped.
 *
 * `cache` and not a module-level variable: the process serves every tenant's
 * requests, and a value cached across them would hand one actor's context to
 * another's request.
 */
export const resolveRequestContext = cache(resolveSession);
