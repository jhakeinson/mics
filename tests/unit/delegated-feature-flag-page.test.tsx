import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DelegatedFeatureFlagPayload } from "@/app/api/feature-flags/settings/payload";
import type { ApiResult } from "@/lib/api/result";
import type { MaybeScope } from "@/lib/auth/scope";
import type { SessionResolution } from "@/modules/auth";

/**
 * Ticket #53 (PRD §36, §21.3, §63, §85; #52): the municipal administrator's
 * half of the flag administration UI.
 *
 * The four things the acceptance criteria name. The page lists the delegable
 * flags and nothing else, and does not hint that the rest exist — which is
 * not a filter it applies, but the shape of the response it reads, so what is
 * asserted is that nothing on the page adds one back. It toggles them for the
 * caller's own municipality, with no id anywhere in the request. An actor
 * without the §21.3 grant gets something other than the form. And a read that
 * failed gets §85's message rather than a technical error.
 *
 * The route refuses every write independently
 * (`tests/integration/delegated-feature-flag-administration.test.ts`,
 * CODING_STANDARDS 1.6). Nothing here is about enforcement.
 */

const session = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<SessionResolution>>(),
}));

const api = vi.hoisted(() => ({
  read: vi.fn<() => Promise<ApiResult<{ flags: DelegatedFeatureFlagPayload[] }>>>(),
}));

const reads = vi.hoisted(() => [] as { path: string; init: unknown }[]);

vi.mock("@/modules/auth", () => ({ resolveRequestContext: () => session.resolve() }));

vi.mock("@/lib/api/server-fetch", () => ({
  serverApiFetch: (path: string, init: unknown) => {
    reads.push({ path, init });

    return api.read();
  },
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));

const OptionalFeaturesPage = (await import("@/app/settings/feature-flags/page")).default;
const { DelegatedFeatureFlags } = await import("@/app/settings/feature-flags/delegated-flags");

const SAN_ROQUE_ID = "0192f0e1-4c2a-7f3b-8a11-000000000001";
const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";

/** What the delegated read answers with: the two delegable keys, and only them. */
const FLAGS: DelegatedFeatureFlagPayload[] = [
  {
    key: "advanced_reports",
    enabled: true,
    overridden: true,
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  { key: "bulk_import", enabled: false, overridden: false, updatedAt: null },
];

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
      correlationId: CORRELATION_ID,
      ipAddress: null,
      userAgent: null,
    },
  });
}

async function markup(): Promise<string> {
  return renderToStaticMarkup((await OptionalFeaturesPage()) as ReactElement);
}

beforeEach(() => {
  vi.clearAllMocks();
  reads.length = 0;

  signedInWith(["org:feature_flag:read", "org:feature_flag:update"]);
  api.read.mockResolvedValue({ ok: true, data: { flags: FLAGS } });
});

describe("a municipal administrator", () => {
  it("reads the delegated endpoint, with no municipality named anywhere", async () => {
    // The municipality is the hostname's, and the route applies that predicate
    // itself (§61, CODING_STANDARDS 1.1). An id in the path or the query would
    // be a parameter this page has no business having.
    await markup();

    expect(reads).toHaveLength(1);
    expect(reads[0]?.path).toBe("/api/feature-flags/settings");
    expect(reads[0]?.path).not.toContain(SAN_ROQUE_ID);
  });

  it("re-reads rather than serving a cached list a toggle has outlived", async () => {
    await markup();

    expect(reads[0]?.init).toMatchObject({ cache: "no-store" });
  });

  it("lists the flags the response carried and adds none", async () => {
    const rendered = await markup();

    expect(rendered).toContain("Advanced reports");
    expect(rendered).toContain("Bulk import");
    // §88's platform-controlled keys, absent from the response and so from the
    // page. Nothing says how many there are either (CODING_STANDARDS 7.2).
    expect(rendered).not.toContain("household_registry");
    expect(rendered).not.toContain("Household registry");
    expect(rendered).not.toContain("new_dashboard");
    expect(rendered).not.toContain("New dashboard");
    expect(rendered).not.toContain("Resident registry");
    expect(rendered).not.toMatch(/platform.controlled/i);
  });

  it("offers a toggle for each of them", async () => {
    const rendered = await markup();

    expect(rendered).toContain("Turn off");
    expect(rendered).toContain("Turn on");
  });

  it("says whether the municipality chose the answer or inherited it (§29)", async () => {
    const rendered = await markup();

    expect(rendered).toContain("Your municipality chose this.");
    expect(rendered).toContain("Following the platform");
  });

  it("shows §85's message rather than a list when the read fails", async () => {
    api.read.mockResolvedValue({
      ok: false,
      error: {
        code: "INTERNAL_ERROR",
        message: "We could not load your optional features. Please try again.",
        correlationId: CORRELATION_ID,
      },
    });

    const rendered = await markup();

    expect(rendered).toContain("We could not load your optional features. Please try again.");
    expect(rendered).toContain(CORRELATION_ID);
    expect(rendered).not.toContain("Turn off");
  });
});

describe("an actor who may read the list but not change it", () => {
  it("sees the flags and no toggle (§21.3, §63)", async () => {
    signedInWith(["org:feature_flag:read"]);

    const rendered = await markup();

    expect(rendered).toContain("Advanced reports");
    expect(rendered).not.toContain("Turn off");
    expect(rendered).not.toContain("Turn on");
  });
});

describe("an actor with no flag grant at all", () => {
  it("sees a refusal rather than the form, and no read is made", async () => {
    signedInWith(["org:branding:read"]);

    const rendered = await markup();

    expect(rendered).toContain("This page is not available");
    expect(rendered).not.toContain("Advanced reports");
    expect(reads).toEqual([]);
  });

  it("is refused when scoped to a barangay, which reaches no municipality-wide row", async () => {
    // A flag row for a municipality carries no `barangay_id`, so a
    // barangay-scoped actor would be handed toggles the route refuses (§22.1,
    // CODING_STANDARDS 1.3).
    signedInWith(["org:feature_flag:read", "org:feature_flag:update"], {
      kind: "BARANGAY",
      barangayId: "0192f0e1-4c2a-7f3b-8a11-0000000000b1",
    });

    expect(await markup()).toContain("This page is not available");
    expect(reads).toEqual([]);
  });

  it("is refused when the scope is absent, rather than widened (1.4)", async () => {
    signedInWith(["org:feature_flag:read", "org:feature_flag:update"], null);

    expect(await markup()).toContain("This page is not available");
  });

  it("is refused the same way on a hostname that names no municipality (§15)", async () => {
    signedInWith(
      ["org:feature_flag:read", "org:feature_flag:update"],
      { kind: "MUNICIPALITY" },
      null,
    );

    expect(await markup()).toContain("This page is not available");
    expect(reads).toEqual([]);
  });

  it("is refused the same way a refused session is", async () => {
    session.resolve.mockResolvedValue({ kind: "REFUSED", reason: "NO_TENANT" });

    expect(await markup()).toContain("This page is not available");
  });
});

describe("the list itself", () => {
  it("renders a key the copy has no sentence for", () => {
    // A capability the platform has just delegated must not be hidden by a
    // missing sentence: the response is the source of the list, and the prose
    // beside each flag is only prose. `new_dashboard` stands in for such a
    // key — the delegated endpoint would not carry it today, and that is the
    // endpoint's job (`readDelegatedFeatureFlags` lists the delegable keys),
    // not something this component re-decides.
    const rendered = renderToStaticMarkup(
      <DelegatedFeatureFlags
        flags={[{ key: "new_dashboard", enabled: false, overridden: false, updatedAt: null }]}
        mayUpdate
      />,
    );

    expect(rendered).toContain("New dashboard");
    expect(rendered).toContain("Turn on");
  });

  it("says so when the municipality has nothing to choose from", () => {
    const rendered = renderToStaticMarkup(
      <DelegatedFeatureFlags flags={[]} mayUpdate />,
    );

    expect(rendered).toContain("no optional features to choose from");
  });
});
