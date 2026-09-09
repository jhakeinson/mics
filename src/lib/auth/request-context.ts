import type { MaybeScope } from "./scope";

/**
 * The tenant, actor and scope resolved once for an incoming request, and the
 * authority all three are read from thereafter (ADR-0002, CONTEXT.md).
 *
 * It is passed as the explicit first parameter of every module and repository
 * function, so a query that forgets the tenant fails to compile rather than
 * returning another municipality's rows. `src/modules/auth/session.ts` is the
 * one place that builds one; nothing else constructs one from a request.
 *
 * Flat rather than nested, deliberately: `municipalityId` is the predicate
 * every tenant-owned query needs (CODING_STANDARDS 1.2), and the audit
 * writer's parameter type is derived from these same fields
 * (`src/modules/audit/context.ts`) so the two cannot drift. The tenant's name
 * and hostname are not copied in — a caller that needs them asks
 * `currentTenant()`, which is memoized for the request.
 */
export type RequestContext = {
  /**
   * The hostname-resolved tenant (PRD §14, CODING_STANDARDS 1.1). Null only on
   * the platform's own hostname, where there legitimately is no tenant
   * (§8.1, §20.2) — never because resolution failed, which is a refusal.
   */
  readonly municipalityId: string | null;

  /** The Clerk user (§16). The identity every check is made about. */
  readonly clerkUserId: string;

  /**
   * The Clerk Organization this request is served as — reconciled to the
   * hostname, never the reverse (§20.1, CODING_STANDARDS 1.7). For a tenant
   * request it is the tenant's own `clerk_org_id`, which may not be the
   * organization the session token called active.
   */
  readonly organizationId: string | null;

  /**
   * The mirrored application user (§16.2) and the role held *at the time*
   * (§46). `actorId` is null for the whole of Phase 2: the mirror is Phase 5,
   * and an audit row would rather say nothing than point at a row that does
   * not exist.
   */
  readonly actorId: string | null;
  readonly actorRole: string | null;

  /**
   * Clerk's organization permissions for the reconciled organization (§21.3).
   * They answer *may this user do this at all*; `scope` answers *to which
   * rows*, and CODING_STANDARDS 1.3 requires both.
   */
  readonly permissions: readonly string[];

  /** Possibly absent, and absent denies (CODING_STANDARDS 1.4) — see `./scope`. */
  readonly scope: MaybeScope;

  /**
   * A copy of the id `correlationId()` holds for this request, which is the
   * one the proxy minted (PRD §86). Copied and never minted here: a second
   * minting site would give the same request two ids, and an audit row and the
   * log lines around it have to be readable together.
   */
  readonly correlationId: string;

  /** What §46 asks an audit row to record about the caller. */
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
};

/** A context serving a tenant, as opposed to the platform's own hostname. */
export type TenantRequestContext = RequestContext & { readonly municipalityId: string };

/**
 * Narrows a context to one that has a tenant.
 *
 * A repository takes `TenantRequestContext` and gets its `municipality_id`
 * predicate from a non-nullable field, so the platform-hostname case has to be
 * handled at the route rather than papered over with a `?? ""` deep in a query
 * (CODING_STANDARDS 1.2).
 */
export function isTenantRequestContext(
  context: RequestContext,
): context is TenantRequestContext {
  return context.municipalityId !== null;
}

/**
 * Whether the actor holds a Clerk permission (§21.3).
 *
 * A permission is never inferred from a role here: Clerk owns the role →
 * permission mapping (§16.4), and re-deriving it in application code would be
 * a second, stale copy of it.
 */
export function hasPermission(context: RequestContext, permission: string): boolean {
  return context.permissions.includes(permission);
}
