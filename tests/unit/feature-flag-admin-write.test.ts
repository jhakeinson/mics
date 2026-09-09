import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ApiResult } from "@/lib/api/result";

/**
 * Ticket #53 (PRD §36, §85): the one request both administration screens
 * make, and what each outcome becomes.
 *
 * The reason this is worth its own file is that all four writes go through it
 * — the global default, one municipality's override, §28's configuration and a
 * municipality's own adoption — and §29's layer, along with *which tenant* is
 * being written, is which path was called, never anything in the body. A
 * helper that put a municipality id in the JSON would be the bug, and it would
 * be invisible in a screenshot.
 *
 * `applyFlagWrite` returns whether the write landed rather than the row it
 * answered with, because the caller's next move is to re-render from the
 * server: turning a global default off changes the answer for every
 * municipality that was inheriting it. That contract is what is pinned here.
 */

const http = vi.hoisted(() => ({ fetch: vi.fn<() => Promise<ApiResult<unknown>>>() }));
const calls = vi.hoisted(() => [] as { path: string; init: RequestInit }[]);
const toasts = vi.hoisted(() => ({ success: [] as unknown[], error: [] as unknown[] }));

vi.mock("@/lib/api/fetch", () => ({
  apiFetch: (path: string, init: RequestInit) => {
    calls.push({ path, init });

    return http.fetch();
  },
}));

vi.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toasts.success.push(args),
    error: (...args: unknown[]) => toasts.error.push(args),
  },
}));

const { applyFlagWrite } = await import("@/components/feature-flags/apply-write");

const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";
const SAN_ROQUE_ID = "0192f0e1-4c2a-7f3b-8a11-000000000001";

function landed(): void {
  http.fetch.mockResolvedValue({
    ok: true,
    data: {
      key: "household_registry",
      municipalityId: null,
      environment: "production",
      enabled: false,
      config: null,
      action: "feature_flag.disabled",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  calls.length = 0;
  toasts.success.length = 0;
  toasts.error.length = 0;

  landed();
});

describe("a platform flag write", () => {
  it("PUTs the contract's body to the path the layer is named by", async () => {
    await applyFlagWrite(
      "/api/platform/feature-flags/household_registry",
      { environment: "production", enabled: false },
      "Off by default in production.",
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]?.path).toBe("/api/platform/feature-flags/household_registry");
    expect(calls[0]?.init.method).toBe("PUT");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      environment: "production",
      enabled: false,
    });
  });

  it("carries the tenant's own adoption, whose body §36 narrows to one field", async () => {
    await applyFlagWrite(
      "/api/feature-flags/settings/bulk_import",
      { enabled: true },
      "Bulk import is on for your municipality.",
    );

    // No environment and no municipality: §30's value is the deployment's and
    // the municipality is the hostname's, so neither is the caller's to name
    // (CODING_STANDARDS 1.1).
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ enabled: true });
  });

  it("names a municipality in the path and never in the body", async () => {
    // CODING_STANDARDS 1.1's discipline one level up: the target of a platform
    // write is in the URL the route matched, not in the JSON.
    await applyFlagWrite(
      `/api/platform/feature-flags/household_registry/municipalities/${SAN_ROQUE_ID}`,
      { environment: "production", enabled: true },
      "On for San Roque.",
    );

    expect(calls[0]?.path).toContain(SAN_ROQUE_ID);
    expect(String(calls[0]?.init.body)).not.toContain(SAN_ROQUE_ID);
  });

  it("says it landed, and quotes the §37 event it appended", async () => {
    const outcome = await applyFlagWrite(
      "/api/platform/feature-flags/household_registry",
      { environment: "production", enabled: false },
      "Off by default in production.",
    );

    expect(outcome).toBe(true);
    expect(toasts.success).toEqual([
      ["Off by default in production.", { description: "Recorded as feature_flag.disabled." }],
    ]);
  });

  it("reports a refusal as §85's message and the id to quote, not a status", async () => {
    http.fetch.mockResolvedValue({
      ok: false,
      error: {
        code: "FORBIDDEN",
        message: "You do not have access to this.",
        correlationId: CORRELATION_ID,
      },
    });

    const outcome = await applyFlagWrite(
      "/api/platform/feature-flags/household_registry",
      { environment: "production", enabled: false },
      "Off by default in production.",
    );

    // False, so the caller leaves the screen as it is rather than re-rendering
    // a change that did not happen.
    expect(outcome).toBe(false);
    expect(toasts.success).toEqual([]);
    expect(toasts.error).toEqual([
      ["You do not have access to this.", { description: `Reference ${CORRELATION_ID}` }],
    ]);
  });
});
