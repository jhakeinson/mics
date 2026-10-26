import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { RequestContext } from "@/lib/auth/request-context";
import { AppError } from "@/lib/errors/app-error";
import { CORRELATION_HEADER, PARENT_CORRELATION_HEADER } from "@/lib/logging/correlation";
import type { LogRecord } from "@/lib/logging/logger";

const state = vi.hoisted(() => ({
  inbound: new Headers(),
  refused: false,
}));
const requests = new AsyncLocalStorage<Headers>();

vi.mock("next/headers", () => ({
  headers: async () => requests.getStore() ?? state.inbound,
}));
vi.mock("@/lib/env", () => ({
  serverEnv: () => ({ LOG_LEVEL: "info", CRON_SECRET: "unit-cron-secret" }),
}));
vi.mock("@/modules/auth", () => ({
  resolveRequestContext: async () => {
    if (state.refused) return { kind: "REFUSED", reason: "NO_TENANT" };
    const inbound = requests.getStore() ?? state.inbound;
    return {
      kind: "RESOLVED",
      context: {
        municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000001",
        organizationId: "org_unit",
        clerkUserId: "user_unit",
        actorId: null,
        actorRole: "org:municipal_admin",
        permissions: [],
        scope: { kind: "MUNICIPALITY" },
        correlationId: inbound.get("x-mics-correlation-id"),
        ipAddress: null,
        userAgent: null,
      },
    };
  },
}));

const { apiRoute } = await import("@/lib/api/route");
const { clerkWebhookRoute } = await import("@/lib/api/webhook-route");
const { cronRoute } = await import("@/lib/api/cron-route");
const { apiDownload } = await import("@/lib/api/response");
const ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";
const OTHER_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3340";
let lines: LogRecord[];

beforeEach(() => {
  state.inbound = new Headers({ [CORRELATION_HEADER]: ID });
  state.refused = false;
  lines = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    lines.push(JSON.parse(String(line)) as LogRecord);
  });
});
afterEach(() => vi.restoreAllMocks());

const request = () => new Request("http://localhost/api/probe?term=private-resident-name", {
  method: "POST",
  headers: { cookie: "private-session", authorization: "private-token" },
  body: "private-resident-body",
});
const completed = () => lines.filter((line) => line.event === "api.request.completed");

describe("API operational telemetry at production INFO", () => {
  it.each(["authenticated", "webhook", "cron"] as const)(
    "reports %s success, status and headers-ready latency with response correlation",
    async (kind) => {
      vi.spyOn(performance, "now").mockReturnValueOnce(100).mockReturnValueOnce(137);
      const handler = () => new Response("ok", { status: 201 });
      const route = kind === "authenticated" ? apiRoute(handler)
        : kind === "webhook" ? clerkWebhookRoute(handler) : cronRoute(handler);
      const input = request();
      input.headers.set("authorization", "Bearer unit-cron-secret");
      const response = await route(input);

      expect(response.headers.get(CORRELATION_HEADER)).toBe(ID);
      expect(await response.text()).toBe("ok");
      expect(completed()).toEqual([expect.objectContaining({
        level: "info", correlationId: ID, routeKind: kind,
        method: "POST", status: 201, durationMs: 37,
      })]);
      expect(JSON.stringify(lines)).not.toMatch(/private-|unit-cron-secret|term=/);
    },
  );

  it("correlates a refusal's body, header, detail and denominator sample", async () => {
    state.refused = true;
    const handler = vi.fn(() => new Response("unreachable"));
    const response = await apiRoute(handler)(request());

    expect(handler).not.toHaveBeenCalled();
    expect(response.status).toBe(404);
    expect(response.headers.get(CORRELATION_HEADER)).toBe(ID);
    expect((await response.json()).error.correlationId).toBe(ID);
    expect(lines).toContainEqual(expect.objectContaining({
      correlationId: ID, level: "warn", refusalReason: "NO_TENANT",
    }));
    expect(completed()).toEqual([expect.objectContaining({ status: 404, correlationId: ID })]);
  });

  it.each(["webhook", "cron"] as const)("counts %s failures once", async (kind) => {
    const fail = () => { throw new AppError("INTERNAL_ERROR"); };
    const route = kind === "webhook" ? clerkWebhookRoute(fail) : cronRoute(fail);
    const input = request();
    input.headers.set("authorization", "Bearer unit-cron-secret");
    const response = await route(input);
    expect(response.status).toBe(500);
    expect(completed()).toEqual([expect.objectContaining({ routeKind: kind, status: 500 })]);
    expect(lines.filter((line) => line.level === "error")).toHaveLength(1);
  });

  it("preserves the context id used for audit and links self-calls on success", async () => {
    state.inbound.set(PARENT_CORRELATION_HEADER, OTHER_ID);
    let auditContextId: string | undefined;
    const response = await apiRoute((context: RequestContext) => {
      auditContextId = context.correlationId;
      return Response.redirect("http://localhost/done");
    })(request());

    expect(response.status).toBe(302);
    expect(response.headers.get(CORRELATION_HEADER)).toBe(auditContextId);
    expect(completed()[0]).toMatchObject({ correlationId: auditContextId, parentCorrelationId: OTHER_ID });
  });

  it("keeps overlapping requests' responses and lines separate", async () => {
    const route = apiRoute(async () => {
      await Promise.resolve();
      return new Response("ok");
    });
    const responses = await Promise.all([ID, OTHER_ID].map((id) => requests.run(
      new Headers({ [CORRELATION_HEADER]: id }), () => route(request()),
    )));
    expect(responses.map((response) => response.headers.get(CORRELATION_HEADER))).toEqual([ID, OTHER_ID]);
    expect(completed().map((line) => line.correlationId).sort()).toEqual([ID, OTHER_ID].sort());
  });

  it("reports mid-stream failure safely under the response correlation id", async () => {
    const secret = "postgres://staff:password@db params=['private resident']";
    const body = new ReadableStream<Uint8Array>({
      start(controller) { controller.error(Object.assign(new Error(secret), { code: "ECONNRESET", name: secret })); },
    });
    const response = await apiDownload(body, { contentType: "text/csv", contentDisposition: "attachment" });
    await expect(response.text()).rejects.toThrow(secret);
    await Promise.resolve();
    expect(response.headers.get(CORRELATION_HEADER)).toBe(ID);
    expect(lines).toContainEqual(expect.objectContaining({
      event: "api.download.failed", correlationId: ID, level: "error",
      errorCategory: "network", diagnosticCode: "ECONNRESET",
    }));
    expect(JSON.stringify(lines)).not.toContain(secret);
  });

  it("does not fail a successful write when the metrics sink fails", async () => {
    vi.mocked(console.log).mockImplementation(() => { throw new Error("sink down"); });
    const response = await apiRoute(() => new Response("committed"))(request());
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("committed");
  });
});
