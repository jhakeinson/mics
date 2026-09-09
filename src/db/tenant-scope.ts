import { and, eq, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

import type { ScopedRequestContext, TenantRequestContext } from "@/lib/auth/tenant-request-context";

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
 * reading `scopeAllowsBarangay` takes of a nullable comparison.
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
