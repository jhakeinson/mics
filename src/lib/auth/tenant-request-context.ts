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
 * tenant (CODING_STANDARDS 7.2). It catches a barangay-scoped role whose mirror
 * row carries no barangay yet (§56.1) — no access, which is the correct reading
 * of an unassigned role rather than a gap.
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
 * scope — a barangay role with no barangay assigned (§56.1) — is refused by
 * `requireScope` before this is reached.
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

/**
 * A tenant request context whose actor is scoped to one named barangay — the
 * type a *write* against a barangay-owned row takes, and the type a read whose
 * answer is only meaningful inside one barangay takes too (§22.1,
 * CODING_STANDARDS 1.3).
 *
 * The narrowing that `requireMunicipalityWideScope` is the mirror of, and it
 * exists for the opposite need. Most reads can be municipality-wide because
 * `actorScoped` knows what "every barangay of this tenant" filters to. A write
 * cannot: registering a resident has to name exactly one barangay, and the
 * only honest source for it is the actor's own scope, because the request body
 * deliberately has no field for one (§14, CODING_STANDARDS 1.1). Narrowing the
 * type here means a repository insert cannot be reached without a barangay to
 * file the row in.
 *
 * **A read reaches for it when its grouping key is unique only inside a
 * barangay** (#123). §49's population-by-purok is the worked case and so far
 * the only one: a purok is free text below the barangay, so every barangay in
 * a municipality has a `Purok 1`, and folding across the municipality would
 * report one bar of several thousand people who live in thirty different
 * places. That is not a less useful answer than the barangay's, it is a false
 * one — so the aggregate is refused at a wider scope rather than computed and
 * qualified. The aggregate itself still takes the ordinary
 * `ScopedRequestContext` and narrows through `actorScoped`; it is the boundary
 * that decides one barangay is the only scope the question has an answer at.
 */
export type BarangayScopedRequestContext = TenantRequestContext & {
  readonly scope: Extract<Scope, { readonly kind: "BARANGAY" }>;
};

/**
 * Whether this actor's scope names a single barangay — the question, for the
 * surface that has a second answer to give.
 *
 * A page renders something else rather than refusing (§63), so it needs the
 * predicate rather than the throw; and it needs *this* predicate rather than
 * its own copy of `scope?.kind === "BARANGAY"`, because the copy is what
 * drifts from the route's rule and offers a form whose every submission the
 * route refuses (CODING_STANDARDS 1.3, 1.6). `requireBarangayScope` below is
 * the same question with the refusal attached.
 *
 * §49's dashboard is the second surface to need it: the page composes one set
 * of widgets differently for a reader whose scope is one barangay, and asks
 * this rather than reading `scope?.kind` for itself (`src/app/dashboard/
 * access.ts`, ticket 122).
 */
export function isBarangayScoped(
  context: RequestContext,
): context is BarangayScopedRequestContext {
  return (
    isTenantRequestContext(context) && context.scope?.kind === "BARANGAY"
  );
}

/**
 * The context a barangay-owned write needs — or a read whose question has an
 * answer only inside one barangay — and the refusal for an actor whose scope
 * names no single barangay (§22.1, CODING_STANDARDS 1.3).
 *
 * A municipality-wide actor is refused rather than asked which barangay they
 * meant. Asking would mean a barangay id in the request, and a barangay id in
 * the request is the thing §14 and CODING_STANDARDS 1.1 rule out: whatever
 * check surrounded it, the record's unit would be a value the caller chose. So
 * the write is a barangay's own, and a municipality-wide role consolidates
 * across barangays rather than writing into one — which is §78's "municipal
 * employee → reads every barangay, mutates none".
 *
 * The `detail` is deliberately not phrased about writing, because #123 made it
 * a read's refusal too; `BarangayScopedRequestContext` above says when a read
 * belongs here. It is a log field either way (§85) and reaches no client.
 *
 * `FORBIDDEN`, not `NOT_FOUND`: the actor is a member of this municipality and
 * already knows it exists, so refusing them discloses nothing about another
 * tenant (CODING_STANDARDS 7.2). An absent scope — a barangay role with no
 * barangay assigned yet (§56.1) — is refused by `requireScope` before this,
 * and denies rather than widens (1.4).
 */
export function requireBarangayScope(
  context: TenantRequestContext,
): BarangayScopedRequestContext {
  const scoped = requireScope(context);

  if (!isBarangayScoped(scoped)) {
    throw new AppError("FORBIDDEN", {
      detail: "A municipality-wide actor names no single barangay",
      logFields: {
        refusalReason: "SCOPE_NOT_BARANGAY",
        actorRole: scoped.actorRole,
      },
    });
  }

  return { ...scoped, scope: scoped.scope };
}
