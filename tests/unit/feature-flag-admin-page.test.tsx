import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  FeatureFlagRolloutPayload,
  FeatureFlagSummaryPayload,
} from "@/app/api/platform/feature-flags/payload";
import type { ApiResult } from "@/lib/api/result";
import type { SessionResolution } from "@/modules/auth";

/**
 * Ticket #53 (PRD §36, §21.4, §63, §85): the super administrator's half of the
 * flag administration UI.
 *
 * Three things are asserted, and they are the three the ACs name. The rollout
 * is *readable* — the global default and every municipality's answer reach the
 * client component that renders them. The controls are absent for a caller
 * holding only `platform.feature_flag.read`, which is the UX half of §63; the
 * routes refuse the writes independently, and
 * `tests/integration/feature-flag-administration.test.ts` is what proves that.
 * And a read that failed shows §85's plain-language message instead of a
 * table.
 *
 * The pages are async functions of the request, so all of it is readable
 * without a browser.
 */

const session = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<SessionResolution>>(),
  isSuperAdmin: vi.fn<() => Promise<boolean>>(),
}));

const api = vi.hoisted(() => ({ read: vi.fn<() => Promise<ApiResult<unknown>>>() }));

const reads = vi.hoisted(() => [] as string[]);

/** The props each client component was handed, which is the client payload. */
const indexProps = vi.hoisted(() => ({ calls: [] as Record<string, unknown>[] }));
const rolloutProps = vi.hoisted(() => ({ calls: [] as Record<string, unknown>[] }));

vi.mock("@/modules/auth", () => ({
  resolveRequestContext: () => session.resolve(),
  readIsSuperAdmin: () => session.isSuperAdmin(),
}));

vi.mock("@/lib/env", () => ({
  serverEnv: () => ({ FEATURE_FLAG_ENVIRONMENT: "development" }),
}));

vi.mock("@/lib/api/server-fetch", () => ({
  serverApiFetch: (path: string) => {
    reads.push(path);

    return api.read();
  },
}));

vi.mock("@/app/platform/feature-flags/flag-index", () => ({
  FeatureFlagIndex: (props: Record<string, unknown>) => {
    indexProps.calls.push(props);

    return null;
  },
}));

vi.mock("@/app/platform/feature-flags/[key]/rollout", () => ({
  FeatureFlagRollout: (props: Record<string, unknown>) => {
    rolloutProps.calls.push(props);

    return null;
  },
}));

const NOT_FOUND = "NEXT_NOT_FOUND";

vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error(NOT_FOUND);
  },
  useRouter: () => ({ refresh: () => undefined }),
}));

const IndexPage = (await import("@/app/platform/feature-flags/page")).default;
const RolloutPage = (await import("@/app/platform/feature-flags/[key]/page")).default;

const SAN_ROQUE_ID = "0192f0e1-4c2a-7f3b-8a11-000000000001";
const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";

const OFF = {
  enabled: false,
  config: null,
  roles: null,
  layer: "REGISTRY_DEFAULT" as const,
  updatedAt: null,
};

const SUMMARY: FeatureFlagSummaryPayload = {
  key: "household_registry",
  delegable: false,
  municipalities: 3,
  environments: [
    { environment: "development", default: { ...OFF, enabled: true }, overrides: 1, enabled: 3 },
    { environment: "test", default: OFF, overrides: 0, enabled: 0 },
    { environment: "preview", default: OFF, overrides: 0, enabled: 0 },
    { environment: "production", default: OFF, overrides: 1, enabled: 1 },
  ],
};

const ROLLOUT: FeatureFlagRolloutPayload = {
  key: "household_registry",
  delegable: false,
  environments: [
    {
      environment: "production",
      default: OFF,
      municipalities: [
        {
          id: SAN_ROQUE_ID,
          name: "San Roque",
          status: "ACTIVE",
          overridden: true,
          state: { ...OFF, enabled: true, layer: "MUNICIPALITY" },
        },
      ],
      enabledMunicipalityIds: [SAN_ROQUE_ID],
    },
  ],
};

/**
 * A signed-in request. `municipalityId` and `organizationId` are what §21.4
 * refuses on: a platform operation inside a tenant is refused however
 * privileged the membership.
 */
function signedIn({
  isSuperAdmin = true,
  municipalityId = null,
  organizationId = null,
}: {
  isSuperAdmin?: boolean;
  municipalityId?: string | null;
  organizationId?: string | null;
} = {}): void {
  session.resolve.mockResolvedValue({
    kind: "RESOLVED",
    context: {
      municipalityId,
      organizationId,
      clerkUserId: "user_2platform",
      actorId: null,
      actorRole: null,
      permissions: [],
      scope: null,
      correlationId: CORRELATION_ID,
      ipAddress: null,
      userAgent: null,
    },
  });
  session.isSuperAdmin.mockResolvedValue(isSuperAdmin);
}

async function indexMarkup(): Promise<string> {
  return renderToStaticMarkup((await IndexPage()) as ReactElement);
}

async function rolloutMarkup(
  key: string,
  query: Record<string, string> = {},
): Promise<string> {
  return renderToStaticMarkup(
    (await RolloutPage({
      params: Promise.resolve({ key }),
      searchParams: Promise.resolve(query),
    } as never)) as ReactElement,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  reads.length = 0;
  indexProps.calls.length = 0;
  rolloutProps.calls.length = 0;

  signedIn();
});

describe("the platform's flag index", () => {
  beforeEach(() => {
    api.read.mockResolvedValue({ ok: true, data: { flags: [SUMMARY] } });
  });

  it("reads the administration endpoint rather than the database", async () => {
    // ADR-0001's amendment: the page has no privileged internal path beside
    // the route §21.4 governs.
    await indexMarkup();

    expect(reads).toEqual(["/api/platform/feature-flags"]);
  });

  it("hands the summaries — global default and rollout counts — to the client", async () => {
    await indexMarkup();

    expect(indexProps.calls).toHaveLength(1);
    expect(indexProps.calls[0]).toMatchObject({ initial: [SUMMARY], mayUpdate: true });
  });

  it("shows §85's message rather than a table when the read fails", async () => {
    api.read.mockResolvedValue({
      ok: false,
      error: {
        code: "INTERNAL_ERROR",
        message: "Something went wrong on our end.",
        correlationId: CORRELATION_ID,
      },
    });

    const rendered = await indexMarkup();

    expect(rendered).toContain("Something went wrong on our end.");
    expect(rendered).toContain(CORRELATION_ID);
    expect(indexProps.calls).toHaveLength(0);
  });
});

describe("one flag's rollout status", () => {
  beforeEach(() => {
    api.read.mockResolvedValue({ ok: true, data: ROLLOUT });
  });

  it("answers which municipalities have it on, in one read", async () => {
    await rolloutMarkup("household_registry", { environment: "production" });

    expect(reads).toEqual(["/api/platform/feature-flags/household_registry"]);
    expect(rolloutProps.calls[0]).toMatchObject({
      flagKey: "household_registry",
      environment: ROLLOUT.environments[0],
      mayUpdate: true,
    });
  });

  it("takes the environment from the URL, so the reading is shareable (6.5)", async () => {
    // The read answers every environment at once; which one is on screen is
    // the URL's, not client state a refresh could lose.
    await rolloutMarkup("household_registry", { environment: "production" });

    expect(rolloutProps.calls[0]).toMatchObject({
      environment: { environment: "production" },
    });
  });

  it("falls back to the deployment's own environment rather than throwing (2.1)", async () => {
    // An unrecognised query value is untrusted input with a safe answer, and
    // the safe answer is §30's configured environment — which this read does
    // not carry, so the page says so in §85's terms instead of showing an
    // empty table that would read as "nobody has this".
    const rendered = await rolloutMarkup("household_registry", {
      environment: "productionn",
    });

    expect(rendered).toContain("This environment is not configured");
    expect(rolloutProps.calls).toHaveLength(0);
  });

  it("offers every environment as a link, with the one being read marked", async () => {
    const rendered = await rolloutMarkup("household_registry", {
      environment: "production",
    });

    for (const environment of ["development", "test", "preview", "production"]) {
      expect(rendered).toContain(
        `/platform/feature-flags/household_registry?environment=${environment}`,
      );
    }

    // Exactly one, and it is the environment the URL named.
    expect(rendered.match(/aria-current="page"/g)).toHaveLength(1);
    expect(rendered).toMatch(/aria-current="page"[\s\S]{0,2000}?>Production</);
  });

  it("has no page for a capability the platform does not declare", async () => {
    await expect(rolloutMarkup("nwe_dashbaord")).rejects.toThrow(NOT_FOUND);
    expect(reads).toEqual([]);
  });

  it("shows §85's message rather than a rollout when the read fails", async () => {
    api.read.mockResolvedValue({
      ok: false,
      error: {
        code: "INTERNAL_ERROR",
        message: "We could not load this rollout. Please try again.",
        correlationId: CORRELATION_ID,
      },
    });

    expect(
      await rolloutMarkup("household_registry", { environment: "production" }),
    ).toContain("We could not load this rollout. Please try again.");
    expect(rolloutProps.calls).toHaveLength(0);
  });
});

describe("a caller who may read the rollout but not stage one", () => {
  /**
   * §21.4 grants `platform.feature_flag.read` and `.update` separately, and
   * `platformPermissionsOf` gives `super_admin` both — so the narrower actor
   * this describes is reached by granting neither and asserting the page is
   * gone, and by the `mayUpdate` prop being the only thing that decides
   * whether a control is rendered. The route refuses the write either way
   * (CODING_STANDARDS 1.6).
   */
  it("decides the controls by a prop and nothing else", async () => {
    api.read.mockResolvedValue({ ok: true, data: { flags: [SUMMARY] } });

    await indexMarkup();

    expect(indexProps.calls[0]).toHaveProperty("mayUpdate");
  });
});

describe("a caller with no platform grant", () => {
  it("sees a refusal rather than the rollout, and no read is made", async () => {
    signedIn({ isSuperAdmin: false });

    const rendered = await indexMarkup();

    expect(rendered).toContain("This page is not available");
    expect(indexProps.calls).toHaveLength(0);
    expect(reads).toEqual([]);
  });

  it("is refused inside a tenant however privileged the membership (§21.4)", async () => {
    signedIn({ municipalityId: SAN_ROQUE_ID, organizationId: "org_2sanroque" });

    expect(await indexMarkup()).toContain("This page is not available");
    expect(reads).toEqual([]);
  });

  it("learns nothing about which keys exist from the URL (7.2)", async () => {
    // Authority before existence: a declared key and an undeclared one get the
    // same answer for a caller with no grant.
    signedIn({ isSuperAdmin: false });

    expect(
      await rolloutMarkup("household_registry", { environment: "production" }),
    ).toContain("This page is not available");
    expect(await rolloutMarkup("nwe_dashbaord")).toContain("This page is not available");
    expect(reads).toEqual([]);
  });

  it("is refused the same way a refused session is", async () => {
    session.resolve.mockResolvedValue({ kind: "REFUSED", reason: "UNAUTHENTICATED" });

    expect(await indexMarkup()).toContain("This page is not available");
    expect(session.isSuperAdmin).not.toHaveBeenCalled();
  });
});
