import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ClassificationThresholdsPayload } from "@/app/api/settings/thresholds/payload";
import type { ApiResult } from "@/lib/api/result";
import type { MaybeScope } from "@/lib/auth/scope";
import type { SessionResolution } from "@/modules/auth";

/**
 * #76 (PRD §40, §21.3, §63; story 8): who reaches the thresholds settings
 * surface, and what it shows them.
 *
 * The page is an async function of the request, so all of that is readable
 * without a browser. Hiding the save button from an actor who may read the
 * numbers and not move them is the UX half of §63; the `PUT` handler is the
 * enforcement, and `tests/integration/classification-thresholds.test.ts` is
 * where that is proven (CODING_STANDARDS 1.6).
 *
 * The refusal is asserted to be the *same* refusal for an actor who lacks the
 * permission and for a request that names no tenant at all, because the second
 * of those is a signed-in visitor on the platform's hostname and must learn
 * nothing about a municipality from which page they were shown
 * (CODING_STANDARDS 7.2).
 */

const session = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<SessionResolution>>(),
}));

const api = vi.hoisted(() => ({
  read: vi.fn<() => Promise<ApiResult<ClassificationThresholdsPayload>>>(),
}));

vi.mock("@/modules/auth", () => ({ resolveRequestContext: () => session.resolve() }));

vi.mock("@/lib/api/server-fetch", () => ({ serverApiFetch: () => api.read() }));

/**
 * The editor is a client component and this is not a browser: `useRouter`
 * asserts a mounted app router, which only exists once Next has hydrated the
 * tree. What the refresh is *for* is covered where it is observable — the
 * integration suite proves the save invalidates the tenant's cached reads.
 */
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));

const ThresholdsPage = (await import("@/app/settings/thresholds/page")).default;

const SAN_ROQUE_ID = "0192f0e1-4c2a-7f3b-8a11-000000000001";

const READ = "org:setting:read";
const UPDATE = "org:setting:update";

const INHERITED: ClassificationThresholdsPayload = {
  minorMaxAge: { value: 17, source: "PLATFORM" },
  seniorMinAge: { value: 60, source: "PLATFORM" },
};

const CONFIGURED: ClassificationThresholdsPayload = {
  minorMaxAge: { value: 20, source: "MUNICIPALITY" },
  seniorMinAge: { value: 65, source: "MUNICIPALITY" },
};

function signedInWith(
  permissions: readonly string[],
  scope: MaybeScope = { kind: "MUNICIPALITY" },
): void {
  session.resolve.mockResolvedValue({
    kind: "RESOLVED",
    context: {
      municipalityId: SAN_ROQUE_ID,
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

async function markup(): Promise<string> {
  return renderToStaticMarkup((await ThresholdsPage()) as ReactElement);
}

beforeEach(() => {
  vi.clearAllMocks();

  api.read.mockResolvedValue({ ok: true, data: INHERITED });
  signedInWith([READ, UPDATE]);
});

describe("an administrator holding org:setting:update", () => {
  it("gets the resolved pair in the inputs, and a way to save them", async () => {
    const rendered = await markup();

    expect(rendered).toContain('value="17"');
    expect(rendered).toContain('value="60"');
    expect(rendered).toContain("Save thresholds");
  });

  it("is told which of the two numbers the municipality has chosen", async () => {
    api.read.mockResolvedValue({ ok: true, data: CONFIGURED });

    const rendered = await markup();

    expect(rendered).toContain('value="20"');
    expect(rendered).toContain("Set by your municipality");
  });

  it("is told when a number is only inherited", async () => {
    // §29's shape applied to settings: a municipality with no row of its own
    // reads the platform default, and the difference between "we chose this"
    // and "this is what we inherit" is the whole of what the page is about.
    expect(await markup()).toContain("Inherited");
  });
});

describe("a reader who may not move them", () => {
  it("sees the numbers and no save button (§21.3, ADR-0021)", async () => {
    // §78's municipal employee: they consolidate across barangays, and §40's
    // classification is stored nowhere (ADR-0020), so the setting is the only
    // way to check the derivation behind a Senior citizen.
    signedInWith([READ]);

    const rendered = await markup();

    expect(rendered).toContain('value="17"');
    expect(rendered).not.toContain("Save thresholds");
    expect(rendered).toContain('readOnly=""');
  });

  it("still reads through the same route the editor writes to", async () => {
    signedInWith([READ]);

    await markup();

    expect(api.read).toHaveBeenCalledTimes(1);
  });
});

describe("an actor who may not read the settings", () => {
  it("gets no surface at all", async () => {
    signedInWith([]);

    const rendered = await markup();

    expect(rendered).not.toContain("<form");
    expect(rendered).not.toContain('value="17"');
  });

  it("never reaches the read at all", async () => {
    signedInWith([]);

    await markup();

    expect(api.read).not.toHaveBeenCalled();
  });

  it("is refused when their scope reaches no municipality-wide row", async () => {
    // Both halves of authorization, as `src/app/api/settings/authorize.ts`
    // pairs them (§22.1, CODING_STANDARDS 1.3). A barangay administrator holds
    // neither `org:setting:*` key, so this is the case that could only arise
    // from a token the matrix does not describe — and it is still refused.
    signedInWith([READ, UPDATE], {
      kind: "BARANGAY",
      barangayId: "0192f0e1-4c2a-7f3b-8a11-000000000011",
    });

    expect(await markup()).not.toContain("<form");
  });

  it("is refused when they hold no scope at all (CODING_STANDARDS 1.4)", async () => {
    signedInWith([READ, UPDATE], null);

    expect(await markup()).not.toContain("<form");
  });

  it("is told exactly what a request naming no tenant is told (§15)", async () => {
    signedInWith([]);

    const withoutPermission = await markup();

    session.resolve.mockResolvedValue({ kind: "REFUSED", reason: "NO_TENANT" });

    expect(await markup()).toBe(withoutPermission);
  });

  it("is told the same thing on a hostname with no tenant at all", async () => {
    signedInWith([]);

    const withoutPermission = await markup();

    session.resolve.mockResolvedValue({
      kind: "RESOLVED",
      context: {
        municipalityId: null,
        clerkUserId: "user_2admin",
        organizationId: null,
        actorId: null,
        actorRole: null,
        permissions: [READ, UPDATE],
        scope: null,
        correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
        ipAddress: null,
        userAgent: null,
      },
    });

    expect(await markup()).toBe(withoutPermission);
  });
});
