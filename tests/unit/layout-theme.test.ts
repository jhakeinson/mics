import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { brandingTokenDeclarations } from "@/modules/branding/token-declarations";
import type { TenantResolution } from "@/modules/tenants/resolution";

/**
 * What the root layout puts on `<html>` (PRD §64.1, CODING_STANDARDS 6.4).
 *
 * The layout is a plain async function returning an element, so its style
 * attribute is readable without a DOM, a browser or a render — which is what
 * makes the outage case testable at all. The browser suite asserts the rest:
 * that the attribute is in the first painted frame.
 *
 * Everything the layout imports for its own sake is replaced. A font loader
 * reaches the network, `ClerkProvider` wants a publishable key, and the
 * stylesheet is not JavaScript; none of them decide which tokens are
 * declared.
 */
const tenant = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<TenantResolution>>(),
}));

const logged = vi.hoisted(() => ({ errors: [] as unknown[] }));

vi.mock("@/modules/tenants/current-tenant", () => ({
  currentTenant: () => tenant.resolve(),
}));

vi.mock("@/modules/auth", () => ({
  hasAuthenticatedSession: async () => false,
}));

vi.mock("@/lib/logging/server", () => ({
  requestLogger: async () => ({
    error: (message: string, context: unknown) => {
      logged.errors.push({ message, context });
    },
  }),
}));

vi.mock("next/font/google", () => ({
  Geist: () => ({ variable: "--font-geist-sans" }),
  Geist_Mono: () => ({ variable: "--font-geist-mono" }),
}));

vi.mock("@clerk/nextjs", () => ({ ClerkProvider: "clerk-provider" }));
vi.mock("@/components/ui/sonner", () => ({ Toaster: "toaster" }));
vi.mock("@/app/globals.css", () => ({}));

const RootLayout = (await import("@/app/layout")).default;

/** The palette the first seeded municipality carries. */
const SEEDED_PALETTE = {
  primaryColor: "#1d4ed8",
  secondaryColor: "#0f172a",
  accentColor: "#0e7490",
} as const;

/** A branded tenant, as `resolveTenant` returns one. */
const BRANDED: TenantResolution = {
  kind: "TENANT",
  tenant: {
    municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000001",
    name: "Municipality of San Roque",
    clerkOrgId: null,
    hostname: "sanroque.localhost",
    branding: {
      ...SEEDED_PALETTE,
      appName: "San Roque Municipal Information System",
      logoUrl: null,
      faviconUrl: null,
      headerText: null,
      footerText: null,
    },
  },
};

async function styleOfRoot(resolution: () => Promise<TenantResolution>) {
  tenant.resolve.mockImplementation(resolution);

  const root = (await RootLayout({ children: null, params: Promise.resolve({}) })) as
    ReactElement<{ style?: Record<string, string> }>;

  return root.props.style;
}

beforeEach(() => {
  logged.errors = [];
  tenant.resolve.mockReset();
});

describe("the tokens the root layout declares", () => {
  it("are the tenant's palette for a branded tenant", async () => {
    const emitted = brandingTokenDeclarations(SEEDED_PALETTE);

    expect(emitted.ok).toBe(true);
    expect(await styleOfRoot(async () => BRANDED)).toEqual(
      emitted.ok ? emitted.declarations : undefined,
    );
  });

  it("are none for the platform's own hostname", async () => {
    expect(await styleOfRoot(async () => ({ kind: "PLATFORM" }))).toBeUndefined();
  });

  it("are none for a hostname that names no tenant", async () => {
    expect(
      await styleOfRoot(async () => ({
        kind: "NO_TENANT",
        reason: "UNKNOWN_HOSTNAME",
        hostname: "nowhere.localhost",
      })),
    ).toBeUndefined();
  });

  // The regression this guards: the layout is the one component every route
  // renders through, including the sign-in page and the token showcase, which
  // query nothing of their own. An unreachable database must leave them
  // rendering on the platform theme rather than replace them with
  // `global-error.tsx`.
  it("are none, and the failure logged, when resolution throws", async () => {
    const style = await styleOfRoot(async () => {
      throw new Error("no route to the database");
    });

    expect(style).toBeUndefined();
    expect(logged.errors).toHaveLength(1);
  });
});
