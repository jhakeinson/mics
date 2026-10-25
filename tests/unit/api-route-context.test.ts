import { readdirSync } from "node:fs";
import { join, relative } from "node:path";

import { describe, expect, it, vi } from "vitest";

import { ERROR_MESSAGES } from "@/lib/errors/codes";

/**
 * The invariant that lets `src/proxy.ts` leave `/api` ungated: no route
 * handler under `src/app/api` can run without a resolved `RequestContext`.
 *
 * It is asserted over the directory rather than over a list, so a route added
 * in a later phase is covered the day it lands. A route that legitimately
 * answers without a session — the Clerk webhook, which verifies a Svix
 * signature instead (§16.3), or #140's scheduled re-check, which compares a
 * `CRON_SECRET` — will fail this test, and that is the intended tripwire: it has
 * to be written with its own deliberately named wrapper and added to
 * `UNAUTHENTICATED_ROUTES` below, in a reviewable diff.
 */

const API_ROOT = join(process.cwd(), "src/app/api");

/**
 * Routes allowed to answer without a session, and adding to it is a decision.
 *
 * Two entries, and each is a caller that cannot have a session at all:
 *
 * - **#58's webhook.** Clerk calls it, so there is no session and no hostname
 *   to resolve a tenant from, and the Svix signature over the raw body is the
 *   whole authorization instead (§16.3). Its wrapper is `clerkWebhookRoute`.
 * - **#140's scheduled re-check.** Vercel's cron scheduler calls it, on the
 *   deployment URL rather than a tenant's hostname, so there is neither a
 *   session nor a tenant; the `CRON_SECRET` Vercel sends on the `Authorization`
 *   header is the whole authorization, compared in constant time. Its wrapper
 *   is `cronRoute`, and unlike the webhook's it performs that check *itself* —
 *   reading a header consumes nothing, whereas verifying a Svix signature
 *   consumes the body and so cannot be done before the handler.
 *
 * Both are written with their own deliberately named wrapper, which keeps §85's
 * error contract and §86's correlation id and skips only the context resolution
 * it cannot satisfy.
 *
 * The exemption is not a free pass: the second `describe` below asserts that
 * each listed route still refuses a request that proves nothing, so a route
 * added here to make this file pass would have to actually be gated by
 * something (CODING_STANDARDS 8.5).
 */
const UNAUTHENTICATED_ROUTES: readonly string[] = [
  "src/app/api/webhooks/clerk/route.ts",
  "src/app/api/cron/domains/recheck/route.ts",
];

const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;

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

// The unit project loads no environment on purpose; this stands in for the
// variables the paths below read — the logging one behind a refusal, and the two
// secrets, without which neither gate could report a caller that proves nothing
// as *unauthenticated* rather than as a misconfiguration of ours.
vi.mock("@/lib/env", () => ({
  serverEnv: () => ({
    LOG_LEVEL: "silent",
    // Assembled for the reason the integration suite gives: the value is
    // invented here, but a `whsec_`-prefixed literal is what a scanner matches.
    CLERK_WEBHOOK_SIGNING_SECRET: `whsec_${Buffer.from("test-secret-not-a-real-one").toString("base64")}`,
    // #140's cron secret, present for exactly the same reason the signing
    // secret is: an *absent* one is an `INTERNAL_ERROR` by design — a
    // deployment that cannot authorize anything is our fault, not the caller's
    // — so a route left unconfigured here would answer 500 and the assertion
    // below would be checking the wrong refusal.
    CRON_SECRET: "cron-secret-not-a-real-one",
  }),
}));

/**
 * The database client, mocked: it opens its connection from `DATABASE_URL` at
 * import time, and the unit project deliberately has no environment. Nothing
 * reaches it — the refusal below happens before any handler runs — so an empty
 * stand-in is enough to let a route module be imported at all.
 */
vi.mock("@/db/client", () => ({
  db: {},
  transactionalDb: () => ({}),
}));

/**
 * The seam, mocked: a request with no session at all. Replacing the module
 * wholesale rather than spreading the original, because the original reaches
 * Clerk and the database client, and neither exists in the unit project. How
 * the refusal is *reported* stays real — that lives in `@/lib/auth/refusal`,
 * which is pure — and it is half of what this test checks.
 */
vi.mock("@/modules/auth", () => ({
  resolveRequestContext: () =>
    Promise.resolve({ kind: "REFUSED", reason: "UNAUTHENTICATED" } as const),
}));

const files = routeFiles(API_ROOT).filter(
  (file) => !UNAUTHENTICATED_ROUTES.includes(relative(process.cwd(), file)),
);

describe("every API route handler", () => {
  it("finds the routes to check, so an empty glob cannot pass this file", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it.each(files.map((file) => relative(process.cwd(), file)))(
    "%s refuses a request with no resolved context",
    async (file) => {
      vi.spyOn(console, "log").mockImplementation(() => {});

      const route = (await import(join(process.cwd(), file))) as Record<string, unknown>;
      const handlers = HTTP_METHODS.filter(
        (method) => typeof route[method] === "function",
      );

      expect(handlers.length).toBeGreaterThan(0);

      for (const method of handlers) {
        const handler = route[method] as (request: Request) => Promise<Response>;
        const response = await handler(
          new Request("http://sanroque.localhost:3000/api/probe", { method }),
        );

        expect(response.status).toBe(401);
        expect(await response.json()).toMatchObject({
          error: { code: "UNAUTHENTICATED", message: ERROR_MESSAGES.UNAUTHENTICATED },
        });
      }

      vi.restoreAllMocks();
    },
  );
});

/**
 * The other half of the exemption above: a route that answers without a session
 * still answers to *something*.
 *
 * Asserted here rather than in the webhook's own suite because this is the file
 * that grants the exemption. A future route added to `UNAUTHENTICATED_ROUTES`
 * has to be gated too, and an unsigned request is the request every such gate
 * must refuse.
 */
describe("a route exempt from the context check", () => {
  it.each(UNAUTHENTICATED_ROUTES)("%s refuses a request that proves nothing", async (file) => {
    vi.spyOn(console, "log").mockImplementation(() => {});

    const route = (await import(join(process.cwd(), file))) as Record<string, unknown>;
    const handlers = HTTP_METHODS.filter((method) => typeof route[method] === "function");

    expect(handlers.length).toBeGreaterThan(0);

    for (const method of handlers) {
      const handler = route[method] as (request: Request) => Promise<Response>;
      const response = await handler(
        new Request("http://localhost:3000/api/probe", {
          method,
          ...(method === "GET" || method === "HEAD" ? {} : { body: "{}" }),
        }),
      );

      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({
        error: { code: "UNAUTHENTICATED", message: ERROR_MESSAGES.UNAUTHENTICATED },
      });
    }

    vi.restoreAllMocks();
  });
});
