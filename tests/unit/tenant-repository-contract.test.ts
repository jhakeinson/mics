import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, expectTypeOf, it } from "vitest";

import { actorScoped, tenantOwned } from "@/db/tenant-scope";
import type { RequestContext } from "@/lib/auth/request-context";
import {
  isTenantContext,
  type ScopedTenantContext,
  type TenantContext,
} from "@/lib/auth/tenant-context";
import { findAuditLog, listAuditLogs } from "@/modules/audit";

/**
 * The two structural halves of ticket #28, checked where they are structural:
 * a repository function cannot be called without a tenant context, and no
 * caller of one writes a tenant predicate of its own.
 *
 * Neither needs a database — the first is a compile-time fact and the second a
 * property of the source — so both are unit tests (CODING_STANDARDS 8.1). What
 * the predicate actually *does* to real rows is the integration suite's job,
 * and `tests/integration/tenant-isolation.test.ts` proves it against the two
 * seeded municipalities.
 */

describe("a tenant-scoped repository function", () => {
  it("takes a tenant context first, and cannot be called without one (ADR-0002)", () => {
    expectTypeOf(listAuditLogs).parameter(0).toEqualTypeOf<ScopedTenantContext>();
    expectTypeOf(findAuditLog).parameter(0).toEqualTypeOf<ScopedTenantContext>();

    // @ts-expect-error — a repository call with no context is the compile
    // error ADR-0002 exists to produce.
    const withoutContext = () => listAuditLogs();

    expect(withoutContext).toBeTypeOf("function");
  });

  it("will not take a context whose tenant may be absent (CODING_STANDARDS 1.4)", () => {
    // The platform's own hostname: a resolved context with no tenant (§20.2).
    const platformContext = { municipalityId: null } as RequestContext;

    // @ts-expect-error — `municipalityId` is `string | null` on a
    // `RequestContext`, and `eq(column, null)` filters by nothing. The null
    // is dealt with once, by `requireTenantContext` at the route boundary.
    const withPlatformContext = () => findAuditLog(platformContext, {} as never, "id");

    expect(withPlatformContext).toBeTypeOf("function");
    expect(isTenantContext(platformContext)).toBe(false);
  });

  it("narrows a resolved context, without restating its fields", () => {
    // Both are `RequestContext` with something known, not second shapes that
    // could drift from it.
    expectTypeOf<TenantContext>().toExtend<RequestContext>();
    expectTypeOf<ScopedTenantContext>().toExtend<TenantContext>();
    expectTypeOf<TenantContext["municipalityId"]>().toEqualTypeOf<string>();
    // The absent scope, which denies (CODING_STANDARDS 1.4), is gone from the
    // type a query builder sees.
    expectTypeOf<ScopedTenantContext["scope"]>().not.toExtend<null>();
  });
});

describe("the tenant predicate", () => {
  it("cannot be built without a tenant context either", () => {
    expectTypeOf(tenantOwned).parameter(0).toEqualTypeOf<TenantContext>();

    // @ts-expect-error — and a table with no `municipality_id` is not one this
    // predicate applies to.
    const withoutColumn = () => tenantOwned({} as TenantContext, { id: {} });

    expect(withoutColumn).toBeTypeOf("function");
  });

  it("will not narrow by barangay without a scope that names one", () => {
    expectTypeOf(actorScoped).parameter(0).toEqualTypeOf<ScopedTenantContext>();

    // @ts-expect-error — a context whose scope may be absent cannot build a
    // scoped predicate: there is no predicate that means "no rows but also all
    // of them" (CODING_STANDARDS 1.4).
    const withMaybeScope = () => actorScoped({} as TenantContext, {} as never);

    expect(withMaybeScope).toBeTypeOf("function");
  });
});

/**
 * Route handlers do not build queries. They call a repository, which owns the
 * predicate — so "did this caller remember the tenant filter?" is not a
 * question anybody has to ask of a route (CODING_STANDARDS 1.2, §61).
 *
 * Asserted over the directory rather than a list, so a route added later is
 * covered the day it lands. `@/db/client` is not on the list: a handler passes
 * the client to the repository, which is the argument ADR-0002 asks for.
 */
const API_ROOT = join(process.cwd(), "src/app/api");

const QUERY_BUILDING_IMPORTS = ["drizzle-orm", "@/db/schema", "@/db/tenant-scope"];

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      return sourceFiles(path);
    }

    return entry.name.endsWith(".ts") || entry.name.endsWith(".tsx") ? [path] : [];
  });
}

const apiFiles = sourceFiles(API_ROOT);

describe("no caller of a repository writes its own tenant predicate", () => {
  it("finds the files to check, so an empty glob cannot pass this file", () => {
    expect(apiFiles.length).toBeGreaterThan(0);
  });

  it.each(apiFiles.map((file) => relative(process.cwd(), file)))(
    "%s builds no query of its own",
    (file) => {
      const source = readFileSync(join(process.cwd(), file), "utf8");

      for (const specifier of QUERY_BUILDING_IMPORTS) {
        expect(source).not.toMatch(
          new RegExp(`from\\s+["']${specifier.replace(/[/@]/g, "\\$&")}`),
        );
      }

      // Belt and braces: the predicate itself, however it were imported.
      expect(source).not.toMatch(/municipalityId\s*[,)]/);
    },
  );
});
