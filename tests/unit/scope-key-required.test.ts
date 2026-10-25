import { readdirSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { SCOPE_KEY_PARAM, computeScopeKey } from "@/lib/api/scope-key";

/**
 * ADR-0004's consequence, asserted over the directory rather than over a list:
 * a read endpoint reachable without a `scopeKey` is a bug, so no `GET` or
 * `HEAD` handler under `src/app/api` may answer a request that carries none.
 *
 * The same tripwire shape as `tests/unit/api-route-context.test.ts`, and for
 * the same reason: a route added in a later phase is covered the day it lands,
 * and a route that legitimately answers without a key has to be added below in
 * a reviewable diff.
 */

const API_ROOT = join(process.cwd(), "src/app/api");

/**
 * Read routes allowed to answer without a scope key, and adding to it is a
 * decision.
 *
 * One entry, and it is a `GET` that is not a read (#140). Vercel triggers a
 * cron job with an HTTP `GET`
 * (https://vercel.com/docs/cron-jobs#how-cron-jobs-work), so the scheduled
 * domain re-check answers on the method this file scans for — but ADR-0004's
 * key is a *cache* key for a tenant-scoped read, and the sweep is none of
 * those things: it mutates, it runs across every tenant at once, and its caller
 * has no session and therefore no scope to compute a key from. Requiring one
 * would be requiring the scheduler to prove a scope nobody granted it.
 *
 * It is gated instead by the `CRON_SECRET` Vercel sends, which
 * `tests/unit/api-route-context.test.ts` asserts — so the exemption here is not
 * a route answering to nothing.
 */
const UNKEYED_READS: readonly string[] = [
  "src/app/api/cron/domains/recheck/route.ts",
];

const READ_METHODS = ["GET", "HEAD"] as const;

const MUNICIPALITY = "0192f0e1-4c2a-7f3b-8a11-000000000001";

const CONTEXT = {
  municipalityId: MUNICIPALITY,
  clerkUserId: "user_2abc",
  organizationId: "org_sanroque",
  actorId: null,
  actorRole: "org:municipal_employee",
  permissions: ["org:audit:read"],
  scope: { kind: "MUNICIPALITY" },
  correlationId: "11111111-2222-4333-8444-555555555555",
  ipAddress: null,
  userAgent: null,
} as const;

function routeFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);

    if (entry.isDirectory()) {
      return routeFiles(path);
    }

    return entry.name === "route.ts" || entry.name === "route.tsx" ? [path] : [];
  });
}

/**
 * The database client, replaced because it reads `DATABASE_URL` at import time
 * and the unit project deliberately loads no environment. A tenant-owned route
 * imports it for the query it never reaches here.
 */
vi.mock("@/db/client", () => ({ db: {} }));

vi.mock("next/headers", () => ({
  headers: () => Promise.resolve(new Headers()),
}));

// The unit project loads no environment on purpose; this stands in for the one
// variable the logging path behind a refusal reads.
vi.mock("@/lib/env", () => ({
  serverEnv: () => ({ LOG_LEVEL: "silent" }),
}));

/**
 * A resolved session, so the refusal under test is the scope key's and not the
 * one `api-route-context.test.ts` already covers.
 */
vi.mock("@/modules/auth", () => ({
  resolveRequestContext: () => Promise.resolve({ kind: "RESOLVED", context: CONTEXT } as const),
}));

const files = routeFiles(API_ROOT).filter(
  (file) => !UNKEYED_READS.includes(relative(process.cwd(), file)),
);

describe("every API read handler", () => {
  it("finds the routes to check, so an empty glob cannot pass this file", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it.each(files.map((file) => relative(process.cwd(), file)))(
    "%s refuses a read that carries no scope key",
    async (file) => {
      vi.spyOn(console, "log").mockImplementation(() => {});

      const route = (await import(join(process.cwd(), file))) as Record<string, unknown>;
      const handlers = READ_METHODS.filter((method) => typeof route[method] === "function");

      for (const method of handlers) {
        const handler = route[method] as (request: Request) => Promise<Response>;
        const response = await handler(
          new Request("http://sanroque.localhost:3000/api/probe", { method }),
        );

        expect(response.status).toBe(422);
      }

      vi.restoreAllMocks();
    },
  );

  it.each(files.map((file) => relative(process.cwd(), file)))(
    "%s refuses a read whose scope key is somebody else's",
    async (file) => {
      vi.spyOn(console, "log").mockImplementation(() => {});

      const borrowed = computeScopeKey({
        ...CONTEXT,
        municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000002",
      });
      const route = (await import(join(process.cwd(), file))) as Record<string, unknown>;
      const handlers = READ_METHODS.filter((method) => typeof route[method] === "function");

      for (const method of handlers) {
        const handler = route[method] as (request: Request) => Promise<Response>;
        const response = await handler(
          new Request(
            `http://sanroque.localhost:3000/api/probe?${SCOPE_KEY_PARAM}=${borrowed}`,
            { method },
          ),
        );

        expect(response.status).toBe(422);
      }

      vi.restoreAllMocks();
    },
  );
});
