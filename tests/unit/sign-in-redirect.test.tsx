import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { TenantResolution } from "@/modules/tenants/resolution";

const tenant = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<TenantResolution>>(),
}));

vi.mock("@/modules/tenants/current-tenant", () => ({
  currentTenant: () => tenant.resolve(),
}));

vi.mock("@clerk/nextjs", () => ({
  SignIn: "clerk-sign-in",
}));

const SignInPage = (await import("@/app/(auth)/sign-in/[[...sign-in]]/page")).default;

beforeEach(() => {
  tenant.resolve.mockReset();
});

describe("SignInPage fallback redirect", () => {
  it("redirects platform sign-ins to /platform/municipalities", async () => {
    tenant.resolve.mockResolvedValue({ kind: "PLATFORM" });

    const element = (await SignInPage()) as ReactElement<{
      fallbackRedirectUrl?: string;
    }>;

    expect(element.props.fallbackRedirectUrl).toBe("/platform/municipalities");
  });

  it("redirects tenant sign-ins to /dashboard", async () => {
    tenant.resolve.mockResolvedValue({
      kind: "TENANT",
      tenant: {
        municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000001",
        name: "Municipality of San Roque",
        clerkOrgId: null,
        hostname: "sanroque.localhost",
        branding: null,
      },
    });

    const element = (await SignInPage()) as ReactElement<{
      fallbackRedirectUrl?: string;
    }>;

    expect(element.props.fallbackRedirectUrl).toBe("/dashboard");
  });

  it("keeps rendering with /dashboard fallback when tenant lookup fails", async () => {
    tenant.resolve.mockRejectedValue(new Error("database unavailable"));

    const element = (await SignInPage()) as ReactElement<{
      fallbackRedirectUrl?: string;
    }>;

    expect(element.props.fallbackRedirectUrl).toBe("/dashboard");
  });
});
