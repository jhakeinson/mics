import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AuditEntryPayload } from "@/app/api/audit-logs/payload";
import type { ApiResult } from "@/lib/api/result";
import type { MaybeScope } from "@/lib/auth/scope";
import type { FeatureFlagEvaluation } from "@/modules/feature-flags";
import type { SessionResolution } from "@/modules/auth";
import { ADVANCED_REPORTS_FLAG } from "@/modules/reports";

/**
 * Ticket #54 (PRD §32, §33, §63, §81): the server-rendered half of the gating
 * seam.
 *
 * A capability a municipality does not have is *absent* — the page renders
 * nothing and calls `notFound`, which is a 404 — rather than rendering a
 * surface whose every read the endpoint would refuse. The page is an async
 * function of the request, so that is readable without a browser; the browser
 * suite (`tests/e2e/feature-flag-gating.spec.ts`) then proves the same thing
 * over two real hostnames, and the integration suite proves the endpoint
 * refuses whatever the page decided (CODING_STANDARDS 1.6).
 *
 * The second thing asserted here is what crosses to the browser: the props the
 * one client component receives, which are the whole of §32's "only the
 * necessary evaluated values". No flag key, no definition, and nothing the
 * browser could evaluate with.
 */

const session = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<SessionResolution>>(),
}));

const flags = vi.hoisted(() => ({
  available: vi.fn<() => Promise<FeatureFlagEvaluation | null>>(),
}));

const api = vi.hoisted(() => ({
  read: vi.fn<() => Promise<ApiResult<{ entries: AuditEntryPayload[] }>>>(),
}));

/** The props the client component was handed, in call order. */
const clientProps = vi.hoisted(() => ({ calls: [] as Record<string, unknown>[] }));

vi.mock("@/modules/auth", () => ({ resolveRequestContext: () => session.resolve() }));

vi.mock("@/modules/feature-flags", () => ({
  availableFeature: (...args: unknown[]) => {
    // The key the page gates on is asserted through the call, so a page that
    // gated on a different capability than the endpoint would fail here.
    gateCalls.push(args[1]);

    return flags.available();
  },
}));

const gateCalls = vi.hoisted(() => [] as unknown[]);

vi.mock("@/lib/api/server-fetch", () => ({
  serverApiFetch: (path: string) => {
    reads.push(path);

    return api.read();
  },
}));

const reads = vi.hoisted(() => [] as string[]);

/**
 * The client component, replaced so its props can be inspected. That boundary
 * *is* the client payload: what a server component passes a `"use client"`
 * component is what Next serializes into the response.
 */
vi.mock("@/app/reports/recent-activity", () => ({
  RecentActivity: (props: Record<string, unknown>) => {
    clientProps.calls.push(props);

    return null;
  },
}));

/**
 * `notFound()` throws in Next and unwinds the render. Replaced with a throw of
 * our own so a page that reached it is distinguishable from a page that
 * returned markup.
 */
const NOT_FOUND = "NEXT_NOT_FOUND";

vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error(NOT_FOUND);
  },
}));

const ReportsPage = (await import("@/app/reports/page")).default;

const SAN_ROQUE_ID = "0192f0e1-4c2a-7f3b-8a11-000000000001";

const ENTRY: AuditEntryPayload = {
  id: "0192f0e1-4c2a-7f3b-8a11-0000000000a1",
  entityType: "municipality",
  entityId: SAN_ROQUE_ID,
  action: "municipality.updated",
  // A Phase 3 entry's shape: a role, and no user row to resolve (#103).
  actor: { kind: "ROLE_ONLY" },
  actorRole: "org:municipal_admin",
  barangayId: null,
  correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
  createdAt: "2026-01-01T00:00:00.000Z",
  // #106's subject, resolved and decided on the server. A `municipality.*`
  // entry has neither a name to resolve nor a tenant surface to link to.
  subject: { kind: "Municipality", name: null, href: null },
  // Already rendered, because the payload carries no raw diff: the three
  // columns are labelled and filtered at serialisation (#104).
  changes: {
    hasPrevious: true,
    fields: [
      {
        field: "name",
        label: "Name",
        previous: { kind: "TEXT", text: "San Roque" },
        next: { kind: "TEXT", text: "City of San Roque" },
      },
    ],
  },
};

function signedInWith(
  permissions: readonly string[],
  scope: MaybeScope = { kind: "MUNICIPALITY" },
  municipalityId: string | null = SAN_ROQUE_ID,
): void {
  session.resolve.mockResolvedValue({
    kind: "RESOLVED",
    context: {
      municipalityId,
      clerkUserId: "user_2admin",
      organizationId: "org_2sanroque",
      actorId: null,
      actorRole: "org:municipal_admin",
      permissions,
      scope,
      correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
      ipAddress: null,
      userAgent: null,
    },
  });
}

/** The capability, on for this tenant, with whatever §28 configured. */
function capabilityOn(config: unknown = null): void {
  flags.available.mockResolvedValue({ key: ADVANCED_REPORTS_FLAG, enabled: true, config });
}

async function markup(): Promise<string> {
  return renderToStaticMarkup((await ReportsPage()) as ReactElement);
}

beforeEach(() => {
  vi.clearAllMocks();
  clientProps.calls.length = 0;
  gateCalls.length = 0;
  reads.length = 0;

  signedInWith(["org:audit:read"]);
  capabilityOn();
  api.read.mockResolvedValue({ ok: true, data: { entries: [ENTRY] } });
});

describe("a municipality the capability is enabled for", () => {
  it("renders the surface", async () => {
    const rendered = await markup();

    expect(rendered).toContain("Reports");
    expect(clientProps.calls).toHaveLength(1);
  });

  it("gates on the capability the endpoint gates on", async () => {
    await markup();

    expect(gateCalls).toEqual([ADVANCED_REPORTS_FLAG]);
  });

  it("reads the endpoint with §28's configured size", async () => {
    flags.available.mockResolvedValue({
      key: ADVANCED_REPORTS_FLAG,
      enabled: true,
      config: { recentActivityLimit: 9 },
    });

    await markup();

    expect(reads).toEqual(["/api/audit-logs?limit=9"]);
    expect(clientProps.calls[0]).toMatchObject({ limit: 9 });
  });

  it("shows the contract's message rather than a panel when the read fails (§85)", async () => {
    api.read.mockResolvedValue({
      ok: false,
      error: {
        code: "INTERNAL_ERROR",
        message: "Something went wrong on our end.",
        correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
      },
    });

    expect(await markup()).toContain("3f2504e0-4f89-41d3-9a0c-0305e82c3339");
    expect(clientProps.calls).toHaveLength(0);
  });
});

describe("a municipality the capability is disabled for", () => {
  beforeEach(() => {
    flags.available.mockResolvedValue(null);
  });

  it("has no surface at all, rather than a broken one (§33, §63)", async () => {
    await expect(markup()).rejects.toThrow(NOT_FOUND);
    expect(clientProps.calls).toHaveLength(0);
  });

  it("never reaches the endpoint behind it", async () => {
    // Not because the endpoint would answer — it refuses independently
    // (CODING_STANDARDS 1.6) — but because a page that read first and hid
    // afterwards would be one refactor away from rendering what it read.
    await expect(markup()).rejects.toThrow(NOT_FOUND);
    expect(reads).toEqual([]);
  });

  it("is absent for an actor holding every permission (§33)", async () => {
    // A flag is not a permission and a permission is not a flag: holding both
    // grants reaches a capability that does not exist here.
    signedInWith(["org:audit:read", "org:feature_flag:read", "org:feature_flag:update"]);

    await expect(markup()).rejects.toThrow(NOT_FOUND);
  });

  it("is the same absence a hostname with no tenant gets (§15)", async () => {
    // A signed-in visitor on the platform's own hostname must not learn which
    // municipalities have the capability from which refusal they get.
    capabilityOn();
    signedInWith(["org:audit:read"], { kind: "MUNICIPALITY" }, null);

    await expect(markup()).rejects.toThrow(NOT_FOUND);
    expect(gateCalls).toEqual([]);
  });

  it("is the same absence a refused session gets", async () => {
    session.resolve.mockResolvedValue({ kind: "REFUSED", reason: "NO_TENANT" });

    await expect(markup()).rejects.toThrow(NOT_FOUND);
  });
});

describe("the capability on, the actor unauthorized", () => {
  it("is told they may not read it, which is not the same as absent", async () => {
    // The flag being on grants nothing (§33, CODING_STANDARDS 1.5). The page
    // hides the panel as a UX decision; the endpoint refuses them anyway,
    // which `tests/integration/feature-flag-gating.test.ts` proves.
    signedInWith([]);

    const rendered = await markup();

    expect(rendered).toContain("not available");
    expect(clientProps.calls).toHaveLength(0);
    expect(reads).toEqual([]);
  });

  it("is refused when they hold no scope at all (CODING_STANDARDS 1.4)", async () => {
    signedInWith(["org:audit:read"], null);

    expect(await markup()).toContain("not available");
    expect(reads).toEqual([]);
  });
});

describe("what crosses into the client payload (§32)", () => {
  it("is the evaluated values and nothing else", async () => {
    flags.available.mockResolvedValue({
      key: ADVANCED_REPORTS_FLAG,
      enabled: true,
      // A row carrying the rollout's role targeting and a parameter the
      // browser has no business seeing.
      config: { recentActivityLimit: 3, roles: ["org:municipal_admin"] },
    });

    await markup();

    const props = clientProps.calls[0]!;

    // The evaluated number and the events. No key, no `enabled`, no `config`,
    // no targeting, and nothing to evaluate with.
    expect(Object.keys(props).sort()).toEqual(["entries", "limit"]);
    expect(props.limit).toBe(3);

    // The events are the endpoint's own payload, unchanged: an actor's role
    // on an audit row is §46's record of who changed what, not §27's rollout.
    expect(props.entries).toEqual([ENTRY]);

    const serialized = JSON.stringify(props);

    for (const forbidden of [ADVANCED_REPORTS_FLAG, "roles", "config", "enabled"]) {
      expect(serialized).not.toContain(forbidden);
    }
  });

  it("carries nothing a client could not have been sent", async () => {
    await markup();

    const props = clientProps.calls[0]!;

    // A function or a class instance among the props is a server capability
    // crossing the boundary; Next would refuse to serialize it, and this says
    // so in the project that runs on every pull request.
    expect(JSON.parse(JSON.stringify(props))).toEqual(props);
  });
});
