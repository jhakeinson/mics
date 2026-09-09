import { AppError } from "@/lib/errors/app-error";

import type { RequestContext } from "./request-context";
import type { Scope } from "./scope";

/**
 * The two narrowings of a `RequestContext` a query builder can actually use.
 *
 * Both keep "Request Context" in the name rather than becoming a *tenant
 * context*, which CONTEXT.md rules out for omitting the actor: these are the
 * same resolved context ADR-0002 describes, with one of its two nullable
 * fields known.
 */

/**
 * A `RequestContext` that names a tenant, and the type every tenant-owned
 * repository function takes (ADR-0002, CODING_STANDARDS 1.2).
 *
 * `RequestContext.municipalityId` is nullable because the platform's own
 * hostname legitimately has no tenant (§8.1, §20.2). A nullable value is
 * exactly what CODING_STANDARDS 1.4 warns about: `eq(column, null)` is not a
 * predicate, so a repository handed a platform context would filter by nothing
 * at all. Narrowing it here means such a call fails to compile rather than
 * reaching the database, and the null is dealt with once, at the route
 * boundary, instead of in every query.
 */
export type TenantRequestContext = RequestContext & { readonly municipalityId: string };

/**
 * Positively, rather than by excluding `null`: the value is only a tenant when
 * it is actually an id. A context assembled by something TypeScript did not
 * check — a test fixture, a future caller — must not pass this by carrying
 * `undefined` (CODING_STANDARDS 1.4, 2.1).
 */
export function isTenantRequestContext(
  context: RequestContext,
): context is TenantRequestContext {
  return typeof context.municipalityId === "string";
}

/**
 * The context a tenant-owned route needs, or the refusal for a request that
 * has no tenant to serve.
 *
 * `NOT_FOUND` rather than a distinct code: a signed-in visitor on the platform
 * hostname asking for a tenant's records must be told what someone asking for
 * a record that does not exist is told (§15, CODING_STANDARDS 7.2).
 */
export function requireTenant(context: RequestContext): TenantRequestContext {
  if (!isTenantRequestContext(context)) {
    throw new AppError("NOT_FOUND", {
      detail: "A tenant-owned route was reached on a hostname with no tenant",
      logFields: { refusalReason: "NO_TENANT_CONTEXT" },
    });
  }

  return context;
}

/**
 * A tenant request context whose actor has a scope — the type a
 * barangay-scoped repository function takes (§22.1, CODING_STANDARDS 1.3).
 *
 * `RequestContext.scope` is a `MaybeScope`, and the absent case denies rather
 * than widens (CODING_STANDARDS 1.4). Narrowing it to `Scope` here is the same
 * trick as `TenantRequestContext`: the query builder never has to decide what
 * "no scope" filters by, because a context carrying none cannot reach it.
 */
export type ScopedRequestContext = TenantRequestContext & { readonly scope: Scope };

/**
 * The context a barangay-scoped read needs, or the refusal for an actor who
 * has no scope to read with.
 *
 * `FORBIDDEN`, not `NOT_FOUND`: the actor is a member of this municipality and
 * already knows it exists, so refusing them discloses nothing about another
 * tenant (CODING_STANDARDS 7.2). For the whole of Phase 2 this is every
 * barangay-scoped role, because the assignment lives in the `users` mirror
 * (§56.1) — no access, which is the correct reading of an unassigned role
 * rather than a gap.
 */
export function requireScope(context: TenantRequestContext): ScopedRequestContext {
  if (context.scope === null) {
    throw new AppError("FORBIDDEN", {
      detail: "The actor holds no data scope, which reaches no rows",
      logFields: { refusalReason: "NO_SCOPE", actorRole: context.actorRole },
    });
  }

  return { ...context, scope: context.scope };
}

/**
 * The context a municipality-wide row needs, or the refusal for an actor whose
 * scope does not reach one (§22, CODING_STANDARDS 1.3).
 *
 * Branding, and now §36's delegated flag configuration, belong to the
 * municipality as a whole. A barangay-scoped actor is refused rather than
 * served: neither `municipality_branding` nor `feature_flags` carries a
 * `barangay_id`, and treating a row without one as everyone's row is precisely
 * the silent match-everything CODING_STANDARDS 1.4 warns about. An absent
 * scope — every barangay role until Phase 5 assigns one (§56.1) — is refused
 * by `requireScope` before this is reached.
 *
 * `FORBIDDEN`, not `NOT_FOUND`: the actor is a member of this municipality and
 * already knows it exists, so refusing them discloses nothing about another
 * tenant (CODING_STANDARDS 7.2).
 *
 * Here rather than in one route's authorizer because two surfaces now ask for
 * it, and a second copy would be the copy whose refusal code drifted.
 */
export function requireMunicipalityWideScope(
  context: TenantRequestContext,
): ScopedRequestContext {
  const scoped = requireScope(context);

  if (scoped.scope.kind !== "MUNICIPALITY") {
    throw new AppError("FORBIDDEN", {
      detail: "A barangay-scoped actor reaches no municipality-wide row",
      logFields: { refusalReason: "SCOPE_NOT_MUNICIPALITY_WIDE", actorRole: scoped.actorRole },
    });
  }

  return scoped;
}
