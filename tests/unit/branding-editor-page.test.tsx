import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { BrandingReadPayload } from "@/app/api/branding/payload";
import type { ApiResult } from "@/lib/api/result";
import type { SessionResolution } from "@/modules/auth";
import type { MaybeScope } from "@/lib/auth/scope";
import type { TenantResolution } from "@/modules/tenants/resolution";

type TenantScope = MaybeScope;

/**
 * Ticket #40 (PRD §17, §21.3, §63; stories 1, 4, 5, 6): who reaches the
 * branding editor, and what it starts out showing them.
 *
 * The page is an async function of the request, so both are readable without a
 * browser. Hiding the editor from an actor who may not publish branding is the
 * UX half of §63; the `PATCH` handler is the enforcement, and
 * `tests/integration/branding-route.test.ts` is where that is proven
 * (CODING_STANDARDS 1.6).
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

const tenant = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<TenantResolution>>(),
}));

const api = vi.hoisted(() => ({
  read: vi.fn<() => Promise<ApiResult<BrandingReadPayload>>>(),
}));

vi.mock("@/modules/auth", () => ({ resolveRequestContext: () => session.resolve() }));

vi.mock("@/modules/tenants/current-tenant", () => ({ currentTenant: () => tenant.resolve() }));

vi.mock("@/lib/api/server-fetch", () => ({ serverApiFetch: () => api.read() }));

/**
 * The editor is a client component and this is not a browser: `useRouter`
 * asserts a mounted app router, which only exists once Next has hydrated the
 * tree. Replaced for the same reason `layout-chrome.test.tsx` replaces the font
 * loader — it is the environment, not the behaviour under test. What the
 * refresh is *for* is covered where it is observable: the integration suite
 * proves the save invalidates the tenant's cached reads.
 */
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));

const BrandingPage = (await import("@/app/settings/branding/page")).default;

const SAN_ROQUE = "Municipality of San Roque";
const SAN_ROQUE_ID = "0192f0e1-4c2a-7f3b-8a11-000000000001";

const STORED = {
  appName: "San Roque Municipal Information System",
  logoUrl: null,
  faviconUrl: null,
  primaryColor: "#1d4ed8",
  secondaryColor: "#0e7490",
  accentColor: "#b45309",
  headerText: "Serving the people of San Roque",
  footerText: "Local Government Unit of San Roque",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function signedInWith(
  permissions: readonly string[],
  scope: TenantScope = { kind: "MUNICIPALITY" },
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
  return renderToStaticMarkup((await BrandingPage()) as ReactElement);
}

beforeEach(() => {
  vi.clearAllMocks();

  tenant.resolve.mockResolvedValue({
    kind: "TENANT",
    tenant: {
      municipalityId: SAN_ROQUE_ID,
      name: SAN_ROQUE,
      clerkOrgId: "org_2sanroque",
      hostname: "sanroque.localhost",
      branding: STORED,
    },
  });
  api.read.mockResolvedValue({ ok: true, data: STORED });
  signedInWith(["org:branding:read", "org:branding:update"]);
});

describe("an administrator holding org:branding:update", () => {
  it("gets the stored branding in the inputs", async () => {
    const rendered = await markup();

    expect(rendered).toContain(`value="${STORED.appName}"`);
    expect(rendered).toContain(`value="${STORED.primaryColor}"`);
    expect(rendered).toContain(`value="${STORED.footerText}"`);
  });

  it("gets a preview painted with the stored palette before anything hydrates", async () => {
    // Server-rendered, like the layout's own palette (§64.1,
    // CODING_STANDARDS 6.4): a preview that only appeared after hydration would
    // flash the platform theme in the one place an administrator is looking at
    // colour.
    expect(await markup()).toContain("--primary:");
  });

  it("starts with empty inputs for a municipality that has never been branded", async () => {
    api.read.mockResolvedValue({ ok: true, data: null });

    const rendered = await markup();

    expect(rendered).toContain(SAN_ROQUE);
    expect(rendered).not.toContain(`value="${STORED.appName}"`);
  });
});

describe("an actor who may not publish branding", () => {
  it("is refused, and reads no form", async () => {
    // Reading the palette is a separate grant from publishing one (§21.3), so
    // an actor holding only the read reaches no editor.
    signedInWith(["org:branding:read"]);

    const rendered = await markup();

    expect(rendered).not.toContain("<form");
    expect(rendered).not.toContain(`value="${STORED.appName}"`);
  });

  it("never reaches the read at all", async () => {
    signedInWith(["org:branding:read"]);

    await markup();

    expect(api.read).not.toHaveBeenCalled();
  });

  it("is refused when their scope reaches no municipality-wide row", async () => {
    // Both halves of authorization, as `src/app/api/branding/authorize.ts`
    // pairs them (§22.1, CODING_STANDARDS 1.3): a barangay-scoped actor
    // holding the permission still reaches no row branding lives on, and an
    // editor whose every save the route refuses is a worse answer than none.
    signedInWith(["org:branding:read", "org:branding:update"], {
      kind: "BARANGAY",
      barangayId: "0192f0e1-4c2a-7f3b-8a11-000000000011",
    });

    expect(await markup()).not.toContain("<form");
  });

  it("is refused when they hold no scope at all (CODING_STANDARDS 1.4)", async () => {
    signedInWith(["org:branding:read", "org:branding:update"], null);

    expect(await markup()).not.toContain("<form");
  });

  it("is told exactly what a request naming no tenant is told (§15)", async () => {
    signedInWith(["org:branding:read"]);

    const withoutPermission = await markup();

    session.resolve.mockResolvedValue({ kind: "REFUSED", reason: "NO_TENANT" });

    expect(await markup()).toBe(withoutPermission);
  });
});

describe("a branding read that fails", () => {
  it("shows the contract's message and the id to quote, not a form (§85)", async () => {
    api.read.mockResolvedValue({
      ok: false,
      error: {
        code: "INTERNAL_ERROR",
        message: "Something went wrong on our side.",
        correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
      },
    });

    const rendered = await markup();

    expect(rendered).toContain("Something went wrong on our side.");
    expect(rendered).toContain("3f2504e0-4f89-41d3-9a0c-0305e82c3339");
    expect(rendered).not.toContain("<form");
  });
});
