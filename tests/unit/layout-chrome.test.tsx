import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PLATFORM_APPLICATION_NAME, PLATFORM_FAVICON_URL } from "@/modules/branding/chrome";
import type { TenantResolution } from "@/modules/tenants/resolution";

/**
 * The document title, the favicon and the chrome the root layout renders
 * (PRD §17, §64.1, §65; stories 1, 2, 3, 5, 11).
 *
 * The title and the icon come from `generateMetadata`, which is a plain async
 * function of the request's tenant — so both are readable here without a
 * browser, and the browser suite is left to assert the one thing it cannot:
 * that two hostnames really do put two identities in two tabs.
 *
 * Everything the layout imports for its own sake is replaced, for the reason
 * `layout-theme.test.ts` gives: a font loader reaches the network,
 * `ClerkProvider` wants a publishable key, and the stylesheet is not
 * JavaScript.
 */
const tenant = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<TenantResolution>>(),
}));

const session = vi.hoisted(() => ({
  userId: null as string | null,
}));

vi.mock("@/modules/tenants/current-tenant", () => ({
  currentTenant: () => tenant.resolve(),
}));

vi.mock("@/modules/auth", () => ({
  hasAuthenticatedSession: async () => session.userId !== null,
}));

vi.mock("@/lib/logging/server", () => ({
  requestLogger: async () => ({ error: () => {} }),
}));

vi.mock("next/font/google", () => ({
  Geist: () => ({ variable: "--font-geist-sans" }),
  Geist_Mono: () => ({ variable: "--font-geist-mono" }),
}));

vi.mock("@clerk/nextjs", () => ({
  ClerkProvider: "clerk-provider",
  SignOutButton: ({ children }: { children?: ReactNode }) => children,
  useAuth: () => ({ isLoaded: false, isSignedIn: false }),
}));
vi.mock("@/components/ui/sonner", () => ({ Toaster: "toaster" }));
vi.mock("@/app/globals.css", () => ({}));

const layout = await import("@/app/layout");
const RootLayout = layout.default;
const { generateMetadata } = layout;

const SAN_ROQUE = "Municipality of San Roque";

/** A branded tenant, as `resolveTenant` returns one. */
const BRANDED: TenantResolution = {
  kind: "TENANT",
  tenant: {
    municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000001",
    name: SAN_ROQUE,
    clerkOrgId: null,
    hostname: "sanroque.localhost",
    branding: {
      appName: "San Roque Municipal Information System",
      logoUrl: "/brand/san-roque-logo.svg",
      faviconUrl: "/brand/san-roque-favicon.svg",
      headerText: "Serving the people of San Roque",
      footerText: "Local Government Unit of San Roque",
      primaryColor: null,
      secondaryColor: null,
      accentColor: null,
    },
  },
};

/** The state a municipality is created in: resolvable, and unbranded. */
const UNBRANDED: TenantResolution = {
  kind: "TENANT",
  tenant: { ...BRANDED.tenant, branding: null },
};

function resolvesAs(resolution: TenantResolution | (() => never)) {
  tenant.resolve.mockImplementation(async () =>
    typeof resolution === "function" ? resolution() : resolution,
  );
}

async function metadata() {
  // No argument: the title and the icon come from the request's tenant, which
  // the layout reads through `currentTenant`, not from a route parameter.
  return generateMetadata();
}

async function markup() {
  const root = (await RootLayout({
    children: null,
    params: Promise.resolve({}),
  })) as ReactElement;

  return renderToStaticMarkup(root);
}

beforeEach(() => {
  tenant.resolve.mockReset();
  session.userId = null;
});

describe("the document the layout generates", () => {
  it("is titled with the tenant's application name", async () => {
    resolvesAs(BRANDED);

    expect(await metadata()).toMatchObject({
      title: {
        default: "San Roque Municipal Information System",
        // A page that titles itself is appended to, not substituted for: the
        // vendor's product name must not be what a tenant's tab reads (#38).
        template: "%s · San Roque Municipal Information System",
      },
      icons: { icon: "/brand/san-roque-favicon.svg" },
    });
  });

  it("is titled with the municipality's name when it has set none", async () => {
    resolvesAs(UNBRANDED);

    expect(await metadata()).toMatchObject({ title: { default: SAN_ROQUE } });
  });

  it("carries the platform's favicon when the tenant has none of its own", async () => {
    resolvesAs(UNBRANDED);

    expect(await metadata()).toMatchObject({ icons: { icon: PLATFORM_FAVICON_URL } });
  });

  it("is the platform's own on the platform hostname", async () => {
    resolvesAs({ kind: "PLATFORM" });

    expect(await metadata()).toMatchObject({
      title: { default: PLATFORM_APPLICATION_NAME },
      icons: { icon: PLATFORM_FAVICON_URL },
    });
  });

  // The same outage the palette survives: the sign-in page and the token
  // showcase query nothing of their own and must still render.
  it("is the platform's own when the tenant cannot be resolved", async () => {
    resolvesAs(() => {
      throw new Error("no route to the database");
    });

    expect(await metadata()).toMatchObject({ title: { default: PLATFORM_APPLICATION_NAME } });
  });
});

describe("the chrome the layout wraps every page in", () => {
  it("is the tenant's name, seal and two lines", async () => {
    resolvesAs(BRANDED);

    const html = await markup();

    expect(html).toContain("San Roque Municipal Information System");
    expect(html).toContain('src="/brand/san-roque-logo.svg"');
    expect(html).toContain("Serving the people of San Roque");
    expect(html).toContain("Local Government Unit of San Roque");
  });

  it("names the platform on the platform hostname", async () => {
    resolvesAs({ kind: "PLATFORM" });

    const html = await markup();

    expect(html).toContain("Municipal Information &amp; Consolidation System");
    expect(html).not.toContain("<footer");
    expect(html).toContain('href="/sign-in"');
  });

  it("renders a sign-out button instead of sign-in when signed in", async () => {
    resolvesAs(BRANDED);
    session.userId = "user_123";

    const html = await markup();

    expect(html).not.toContain('href="/sign-in"');
    expect(html).toContain("Sign out");
  });

  it("omits auth actions on an unknown hostname", async () => {
    resolvesAs({
      kind: "NO_TENANT",
      reason: "UNKNOWN_HOSTNAME",
      hostname: "unknown.localhost",
    });

    const html = await markup();

    expect(html).not.toContain('href="/sign-in"');
    expect(html).not.toContain("Sign out");
  });
});
