import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { SchemaDatabase } from "@/db/client";
import { auditLogs, municipalities, municipalityDomains } from "@/db/schema";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";
import type { LogRecord } from "@/lib/logging/logger";

/**
 * The request-scoped tenant accessor (PRD §13).
 *
 * It lives in `tests/integration` and not `tests/unit` for the reason the
 * ticket names: it reaches `serverEnv()` through `requestLogger()`, and the
 * unit project loads no environment on purpose, so a unit test of this would
 * pass locally off `.env` and fail in CI.
 */

/**
 * The request under test: the headers the module reads through `headers()`,
 * and the object standing in for the scope React's `cache` memoizes inside.
 * Hoisted because the mock factories below close over them.
 */
const request = vi.hoisted(() => ({
  headers: new Headers(),
  scope: {} as object,
}));

vi.mock("next/headers", () => ({
  headers: async () => request.headers,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();

  return {
    ...actual,
    /**
     * A stand-in for the request scope React's own `cache` memoizes inside.
     * There is no such scope in a Vitest process — the real `cache` falls
     * through and calls the function every time — so the property the ticket
     * asks for, one lookup however many callers ask, would be untestable
     * without this. `beginRequest` replaces the scope object, which is what
     * ends the memo, exactly as the end of a request does.
     */
    cache: <Args extends unknown[], Result>(fn: (...args: Args) => Result) => {
      const memo = new WeakMap<object, Result>();

      return (...args: Args): Result => {
        if (!memo.has(request.scope)) {
          memo.set(request.scope, fn(...args));
        }

        return memo.get(request.scope)!;
      };
    },
  };
});

const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";

/** Starts a fresh request on `hostname`, or on no Host header at all. */
function beginRequest(hostname: string | null): void {
  request.scope = {};
  request.headers = new Headers({ [CORRELATION_HEADER]: CORRELATION_ID });

  if (hostname !== null) {
    request.headers.set("host", hostname);
  }
}

/** The lines the logger wrote, which it emits as one JSON object per line. */
let lines: LogRecord[] = [];

const { db: appDb, closeClient } = await import("@/db/client");
const { currentTenant } = await import("@/modules/tenants/current-tenant");

/**
 * The application's own client, seen through the driver-agnostic view: `db` is
 * a union of both drivers, and the two expose incompatible query builders.
 */
const db: SchemaDatabase = appDb;

beforeAll(() => {
  // The app client reads DATABASE_URL at module scope, and this suite
  // truncates. `.env.test` points all three variables at the same throwaway
  // database; if that ever stops being true, stop rather than truncate
  // whatever DATABASE_URL happens to name (CODING_STANDARDS 8.3).
  expect(process.env.DATABASE_URL).toBe(process.env.TEST_DATABASE_URL);
});

beforeEach(async () => {
  lines = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => {
    lines.push(JSON.parse(line) as LogRecord);
  });

  await db.execute(sql`truncate table ${municipalities}, ${auditLogs} cascade`);
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await closeClient(appDb);
});

async function seedTenant(hostname: string): Promise<string> {
  const [row] = await db
    .insert(municipalities)
    .values({
      name: "Municipality of San Roque",
      province: "Northern Samar",
      region: "Region VIII (Eastern Visayas)",
      status: "ACTIVE",
    })
    .returning({ id: municipalities.id });

  await db.insert(municipalityDomains).values({
    municipalityId: row!.id,
    hostname,
    domainType: "PLATFORM_SUBDOMAIN",
    isPrimary: true,
    isVerified: true,
    isActive: true,
    // `status` has no column default (#137); a verified, serving row is ACTIVE.
    status: "ACTIVE",
  });

  return row!.id;
}

describe("currentTenant", () => {
  it("resolves the request's hostname to its municipality", async () => {
    const id = await seedTenant("sanroque.localhost");
    beginRequest("sanroque.localhost:3000");

    await expect(currentTenant()).resolves.toMatchObject({
      kind: "TENANT",
      tenant: { municipalityId: id, hostname: "sanroque.localhost" },
    });
  });

  it("costs one lookup however many callers ask", async () => {
    await seedTenant("sanroque.localhost");
    beginRequest("sanroque.localhost:3000");
    const select = vi.spyOn(db, "select");

    const [first, second] = await Promise.all([currentTenant(), currentTenant()]);

    expect(first).toBe(second);
    expect(select).toHaveBeenCalledTimes(1);
  });
});

describe("a failed resolution", () => {
  it("logs the hostname and the correlation id (PRD §86)", async () => {
    beginRequest("nowhere.localhost:3000");

    await expect(currentTenant()).resolves.toMatchObject({ kind: "NO_TENANT" });

    // Both, and in one line: the hostname says which tenant failed to
    // resolve, the id lets the rest of that request be read with it.
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: "warn",
      hostname: "nowhere.localhost",
      reason: "UNKNOWN_HOSTNAME",
      correlationId: CORRELATION_ID,
    });
  });

  it("logs a malformed host without inventing a hostname for it", async () => {
    beginRequest(null);

    await expect(currentTenant()).resolves.toMatchObject({
      kind: "NO_TENANT",
      reason: "MALFORMED_HOSTNAME",
    });
    expect(lines[0]).toMatchObject({
      hostname: null,
      correlationId: CORRELATION_ID,
    });
  });

  it("says nothing about which municipalities exist", async () => {
    await seedTenant("sanroque.localhost");
    beginRequest("nowhere.localhost:3000");

    const resolution = await currentTenant();

    // The value a page renders from carries the miss and nothing else: a
    // resolution that named the tenants it had considered would be a
    // disclosure (CODING_STANDARDS 7.2, PRD §15).
    expect(JSON.stringify(resolution)).not.toMatch(/san\s*roque/i);
  });
});

describe("the platform's own hostname", () => {
  it("resolves to the platform and logs no failure (PRD §20.2)", async () => {
    beginRequest("localhost:3000");

    await expect(currentTenant()).resolves.toEqual({ kind: "PLATFORM" });
    expect(lines).toEqual([]);
  });
});
