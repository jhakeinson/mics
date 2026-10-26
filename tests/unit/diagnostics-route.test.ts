import { afterEach, describe, expect, it, vi } from "vitest";

import { ERROR_MESSAGES } from "@/lib/errors/codes";
import { CORRELATION_HEADER } from "@/lib/logging/correlation";

const CORRELATION_ID = "11111111-2222-4333-8444-555555555555";

const PARENT_ID = "99999999-8888-4777-8666-555555555555";

const inbound = vi.hoisted(() => ({
  headers: new Headers({
    "x-mics-correlation-id": "11111111-2222-4333-8444-555555555555",
    "x-mics-parent-correlation-id": "99999999-8888-4777-8666-555555555555",
  }),
}));

vi.mock("next/headers", () => ({
  headers: () => Promise.resolve(inbound.headers),
}));

// serverEnv() validates the whole deployment configuration; the unit project
// deliberately loads no environment, so this stands in for the one variable
// the logging path behind these tests reads.
vi.mock("@/lib/env", () => ({
  serverEnv: () => ({ LOG_LEVEL: "debug" }),
}));

/**
 * Session resolution is the one seam a route test mocks (#26): the route runs
 * behind a resolved context, and what happens when resolution *refuses* is
 * `tests/unit/api-route-context.test.ts` and the integration suite. Replaced
 * wholesale rather than spread, because the real module reaches Clerk and the
 * database client and this project has neither.
 */
vi.mock("@/modules/auth", () => ({
  resolveRequestContext: () =>
    Promise.resolve({
      kind: "RESOLVED",
      context: {
        municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000001",
        clerkUserId: "user_2abc",
        organizationId: "org_sanroque",
        actorId: null,
        actorRole: "org:municipal_employee",
        permissions: ["org:resident:read"],
        scope: { kind: "MUNICIPALITY" },
        // The id the context carries is the request's one id, so the payload
        // and the log line agree without the handler reading a header again.
        correlationId: "11111111-2222-4333-8444-555555555555",
        ipAddress: null,
        userAgent: null,
      },
    } as const),
}));

const { GET } = await import("@/app/api/diagnostics/route");
const { SCOPE_KEY_PARAM, computeScopeKey } = await import("@/lib/api/scope-key");

/** The key the mocked context computes — what a real read arrives with (ADR-0004). */
const SCOPE_KEY = computeScopeKey({
  municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000001",
  actorRole: "org:municipal_employee",
  permissions: ["org:resident:read"],
  scope: { kind: "MUNICIPALITY" },
});

function url(query = "", scopeKey: string | null = SCOPE_KEY): URL {
  const target = new URL(`http://san-mateo.localhost:3000/api/diagnostics${query}`);

  if (scopeKey !== null) {
    target.searchParams.set(SCOPE_KEY_PARAM, scopeKey);
  }

  return target;
}

function get(query = ""): Promise<Response> {
  return GET(new Request(url(query)));
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET /api/diagnostics", () => {
  it("returns the success payload with the request's correlation id", async () => {
    const response = await get();

    expect(response.status).toBe(200);
    expect(response.headers.get(CORRELATION_HEADER)).toBe(CORRELATION_ID);

    const body = (await response.json()) as { data: { status: string; correlationId: string } };
    expect(body.data.status).toBe("ok");
    expect(body.data.correlationId).toBe(CORRELATION_ID);
  });

  it("reports a deliberate unexpected failure as the generic contract failure", async () => {
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});

    const response = await get("?fail=unexpected");

    expect(response.status).toBe(500);

    const body = (await response.json()) as { error: Record<string, string> };
    expect(body).toEqual({
      error: {
        code: "INTERNAL_ERROR",
        message: ERROR_MESSAGES.INTERNAL_ERROR,
        correlationId: CORRELATION_ID,
      },
    });
    expect(JSON.stringify(body)).not.toContain("residents");

    // The detail the caller was not given is in the log, under the same id.
    const line = logged.mock.calls
      .map(([value]) => JSON.parse(String(value)) as Record<string, unknown>)
      .find((record) => record.level !== "info")!;
    expect(line.correlationId).toBe(CORRELATION_ID);
    expect(line.level).toBe("error");
    expect(line.errorCategory).toBe("unexpected");
    expect(line.errorMessage).toBe("An unexpected operation failed");
    expect(line).not.toHaveProperty("stack");
    expect(JSON.stringify(line)).not.toContain('relation "residents"');
    expect(line.path).toBe("/api/diagnostics");
    // The render that provoked the read, so the hop reads as one story (§86).
    expect(line.parentCorrelationId).toBe(PARENT_ID);
  });

  it("reports an intended failure under its own code", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});

    const response = await get("?fail=not-found");

    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      error: {
        code: "NOT_FOUND",
        message: ERROR_MESSAGES.NOT_FOUND,
        correlationId: CORRELATION_ID,
      },
    });
  });

  it("reports an unsupported failure mode as a validation failure", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});

    const response = await get("?fail=nonsense");

    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error: {
        code: "VALIDATION_FAILED",
        message: ERROR_MESSAGES.VALIDATION_FAILED,
        correlationId: CORRELATION_ID,
      },
    });
  });
});

/**
 * The read half of ADR-0004 at the route seam: the handler recomputes the key
 * from the resolved context, so the parameter cannot widen access.
 */
describe("GET /api/diagnostics without this request's scope key", () => {
  async function answer(response: Response) {
    return {
      status: response.status,
      body: await response.text(),
      headers: [...response.headers].sort(),
    };
  }

  it("refuses a read that carries none", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});

    const response = await GET(new Request(url("", null)));

    expect(response.status).toBe(422);
    expect((await response.json()).error.code).toBe("VALIDATION_FAILED");
  });

  it("refuses a key borrowed from another scope, and says no more than that", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const borrowed = computeScopeKey({
      municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000002",
      actorRole: "org:municipal_admin",
      permissions: ["org:resident:read"],
      scope: { kind: "MUNICIPALITY" },
    });

    // Byte-identical to the absent case: a forged or borrowed key buys an
    // attacker nothing at all, not even a distinguishable refusal
    // (CODING_STANDARDS 7.2).
    expect(await answer(await GET(new Request(url("", borrowed))))).toEqual(
      await answer(await GET(new Request(url("", null)))),
    );
  });

  it("records which of the two happened, for the operator", async () => {
    const logged = vi.spyOn(console, "log").mockImplementation(() => {});

    await GET(new Request(url("", null)));

    const line = logged.mock.calls
      .map(([value]) => JSON.parse(String(value)) as Record<string, unknown>)
      .find((record) => record.level !== "info")!;
    expect(line.refusalReason).toBe("SCOPE_KEY_ABSENT");
  });

  it("is not asked of a write, whose response is never cached", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});

    // The route exports no POST in production; driving the wrapper's own
    // handler is the only way to put a method in front of it, and the point is
    // that the read requirement is not applied to one.
    const response = await GET(
      new Request(url("", null), { method: "POST" }),
    );

    expect(response.status).toBe(200);
  });
});
