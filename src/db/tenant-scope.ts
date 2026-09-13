import { and, eq, isNull, or, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import type { ScopedRequestContext, TenantRequestContext } from "@/lib/auth/tenant-request-context";

import { barangays } from "./schema/barangays";

/**
 * The tenant predicate, written once (PRD §61, CODING_STANDARDS 1.2).
 *
 * Every tenant-owned query is built through this, so "did this query filter by
 * municipality?" is answered by the type of the function that built it rather
 * than by reading the query. A repository is the only caller — a route handler
 * has no reason to import it, and `tests/unit/tenant-repository-contract.test.ts`
 * fails if one does.
 */

/**
 * A table the predicate applies to: one carrying `municipality_id`. Structural
 * rather than a union of the tables we have, so a table added in a later phase
 * is covered by declaring the column, and a table without one cannot be passed.
 */
export type TenantOwnedTable = { municipalityId: PgColumn };

/** A tenant-owned table that also records the barangay a row belongs to (§46, §61). */
export type BarangayScopedTable = TenantOwnedTable & { barangayId: PgColumn };

/**
 * The `where` clause for a tenant-owned query: the tenant predicate, plus
 * whatever else the repository is narrowing by.
 *
 * The tenant predicate comes first and is not optional, which is the point —
 * a repository cannot express a query over a tenant-owned table that omits it,
 * and the id it filters by comes from the resolved context (§14), never from
 * the caller.
 */
export function tenantOwned(
  context: TenantRequestContext,
  table: TenantOwnedTable,
  ...conditions: (SQL | undefined)[]
): SQL {
  const predicate = and(eq(table.municipalityId, context.municipalityId), ...conditions);

  // `and()` returns undefined only when every argument is; the first one here
  // never is. The assertion narrows the type, it does not assume anything.
  return predicate!;
}

/**
 * The tenant predicate widened to include the platform-wide rows a tenant
 * inherits — the one shape of query that legitimately returns a row carrying
 * no `municipality_id` (PRD §29).
 *
 * `feature_flags` stores the global default for a key as a row belonging to no
 * municipality, and a tenant's applicable configuration is that row together
 * with the tenant's own override. A query that filtered by the tenant alone
 * would miss the default it inherits, and one written with a bare `or` at a
 * call site would be a tenant predicate outside this file, which is what
 * CODING_STANDARDS 1.2 and §61 are about. So it lives here, next to the
 * predicate it widens, and the widening is visible in the name.
 *
 * This is not a way to read another tenant's rows: the only rows it adds are
 * those with no tenant at all. It is only correct on a table where a null
 * `municipality_id` is a deliberate platform-wide row; on a table where it
 * would mean "unassigned", it would leak.
 */
export function tenantOwnedOrGlobal(
  context: TenantRequestContext,
  table: TenantOwnedTable,
  ...conditions: (SQL | undefined)[]
): SQL {
  const predicate = and(
    or(isNull(table.municipalityId), eq(table.municipalityId, context.municipalityId)),
    ...conditions,
  );

  // As in `tenantOwned`: `and()` is only undefined when every argument is, and
  // the first never is.
  return predicate!;
}

/**
 * The tenant predicate narrowed by the actor's scope — CODING_STANDARDS 1.2's
 * second half, and §22's *which rows*.
 *
 * A `MUNICIPALITY` scope is tenant-wide and adds nothing beyond the tenant
 * predicate, which is still there. A `BARANGAY` scope adds the barangay
 * predicate. There is no third branch: the absent scope was decided at the
 * route boundary by `requireScope`, so this cannot be reached with a
 * scope that means "no rows" and silently return all of them
 * (CODING_STANDARDS 1.4).
 *
 * A row whose `barangay_id` is null therefore belongs to the municipality and
 * not to any barangay, and a barangay-scoped actor does not see it — the same
 * reading `scopeAllowsBarangay` takes of a nullable comparison. It is the
 * *barangay* branch the two share: a municipality-wide scope reaches that row
 * here, because no barangay predicate is added, and `scopeAllowsBarangay` says
 * so too (#63). The two are one rule written twice, and
 * `tests/integration/authorization-matrix.test.ts` compares their answers so
 * they cannot drift apart again.
 */
export function actorScoped(
  context: ScopedRequestContext,
  table: BarangayScopedTable,
  ...conditions: (SQL | undefined)[]
): SQL {
  if (context.scope.kind === "MUNICIPALITY") {
    return tenantOwned(context, table, ...conditions);
  }

  return tenantOwned(
    context,
    table,
    eq(table.barangayId, context.scope.barangayId),
    ...conditions,
  );
}

/**
 * The actor's scope over `barangays` — the same rule as `actorScoped`, for the
 * one table whose *primary key* is the barangay (PRD §22.1, §55, §61;
 * CODING_STANDARDS 1.2; #118).
 *
 * `actorScoped` narrows a row by the barangay it is *attributed to*, which is a
 * `barangay_id` column. A barangay row is not attributed to a barangay; it
 * **is** one. So the scope predicate is `id = <the actor's barangay>` rather
 * than `barangay_id = …`, and that difference is the whole reason this exists
 * instead of `barangays` being passed to `actorScoped` — it has no
 * `barangay_id`, so it does not type-check there, and the alternative was a
 * repository writing `eq(barangays.id, context.scope.barangayId)` next to a
 * `tenantOwned` call. That is a scope predicate outside this file, which is
 * exactly what CODING_STANDARDS 1.2 and §61 place here.
 *
 * **It names `barangays` rather than taking a table, and the departure from
 * the structural style above is deliberate.** A `TenantOwnedTable & { id }`
 * parameter would accept `residents` — every table has an `id` — and scoping
 * the registry by `residents.id = <a barangay id>` type-checks and matches
 * nothing, which is a silently empty answer rather than a compile error. There
 * is one table whose key is a barangay, so it is named.
 *
 * §48's coverage and distribution figures are the callers: a municipality-wide
 * reader's aggregates cover every barangay of the tenant, and a barangay
 * reader's cover their own — decided here, before the aggregate is taken,
 * exactly as `actorScoped` decides it for the residents they count
 * (`src/modules/dashboard/repository.ts`).
 */
export function actorScopedBarangays(
  context: ScopedRequestContext,
  ...conditions: (SQL | undefined)[]
): SQL {
  if (context.scope.kind === "MUNICIPALITY") {
    return tenantOwned(context, barangays, ...conditions);
  }

  return tenantOwned(
    context,
    barangays,
    eq(barangays.id, context.scope.barangayId),
    ...conditions,
  );
}
