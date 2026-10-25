import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  DomainRegisterEntryPayload,
  DomainRegisterPayload,
} from "@/app/api/platform/domains/payload";
import type { ApiResult } from "@/lib/api/result";
import type { SessionResolution } from "@/modules/auth";

/**
 * Ticket #142, criteria 7 and 8: the platform's domain register, in the
 * browser's half — who is offered it, and that a platform subdomain reads as
 * one.
 *
 * Nothing here is enforcement. `/api/platform/domains` refuses every caller
 * independently on its own read of the §21.1 grant (CODING_STANDARDS 1.6), and
 * `tests/integration/platform-domain-register.test.ts` is where that is proved.
 */

const session = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<SessionResolution>>(),
  isSuperAdmin: vi.fn<() => Promise<boolean>>(),
}));

const api = vi.hoisted(() => ({
  read: vi.fn<() => Promise<ApiResult<DomainRegisterPayload>>>(),
}));

vi.mock("@/modules/auth", () => ({
  resolveRequestContext: () => session.resolve(),
  readIsSuperAdmin: () => session.isSuperAdmin(),
}));

vi.mock("@/lib/api/server-fetch", () => ({ serverApiFetch: () => api.read() }));

const DomainRegisterPage = (await import("@/app/platform/domains/page")).default;

function entry(overrides: Partial<DomainRegisterEntryPayload>): DomainRegisterEntryPayload {
  return {
    id: "0192f0e1-4c2a-7f3b-8a11-0000000000d0",
    municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000001",
    municipalityName: "Municipality of San Roque",
    hostname: "sanroque.localhost",
    domainType: "PLATFORM_SUBDOMAIN",
    status: "ACTIVE",
    isPrimary: true,
    isVerified: true,
    isActive: true,
    verifiedAt: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    verificationCheckedAt: null,
    verificationFailureReason: null,
    verificationGivenUpAt: null,
    activationAttemptedAt: null,
    activationFailureReason: null,
    activationFailureDetail: null,
    isProviderRejection: false,
    removedAt: null,
    ...overrides,
  };
}

function signedIn(context: { municipalityId: string | null; organizationId: string | null }) {
  session.resolve.mockResolvedValue({
    kind: "RESOLVED",
    context: {
      ...context,
      clerkUserId: "user_2super",
      actorId: null,
      actorRole: null,
      permissions: [],
      scope: null,
      correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
      ipAddress: null,
      userAgent: null,
    },
  });
}

async function markup(): Promise<string> {
  return renderToStaticMarkup((await DomainRegisterPage()) as ReactElement);
}

beforeEach(() => {
  vi.clearAllMocks();

  signedIn({ municipalityId: null, organizationId: null });
  session.isSuperAdmin.mockResolvedValue(true);
  api.read.mockResolvedValue({
    ok: true,
    data: [
      entry({}),
      entry({
        id: "0192f0e1-4c2a-7f3b-8a11-0000000000d1",
        hostname: "portal.sanroque.gov.ph",
        domainType: "CUSTOM_DOMAIN",
        status: "PENDING_VERIFICATION",
        isPrimary: false,
        isVerified: false,
        isActive: false,
        verificationCheckedAt: "2026-10-25T08:30:00.000Z",
        verificationFailureReason: "TOKEN_MISMATCH",
      }),
      entry({
        id: "0192f0e1-4c2a-7f3b-8a11-0000000000d2",
        municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000002",
        municipalityName: "City of Example",
        hostname: "examplecity.localhost",
      }),
    ],
  });
});

describe("a super_admin on the platform's hostname", () => {
  it("sees every municipality's domains with their state", async () => {
    const rendered = await markup();

    expect(rendered).toContain("Municipality of San Roque");
    expect(rendered).toContain("City of Example");
    expect(rendered).toContain("portal.sanroque.gov.ph");
    expect(rendered).toContain("Awaiting DNS verification");
    expect(rendered).toContain("A TXT record is published, but not this domain");
    expect(rendered).toContain("2026-10-25 08:30 UTC");
  });

  it("shows a platform subdomain as one, never as an unverified custom domain", async () => {
    api.read.mockResolvedValue({ ok: true, data: [entry({})] });

    const rendered = await markup();

    expect(rendered).toContain("Platform subdomain");
    expect(rendered).not.toContain("Awaiting DNS verification");
    expect(rendered).not.toContain("Custom domain");
  });
});

describe("anyone else", () => {
  it("is refused without the register being read, an organization member included", async () => {
    // A super_admin who is also browsing on a municipality's hostname, as that
    // municipality's member: §21.4 refuses the tenant before the grant.
    signedIn({ municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000001", organizationId: "org_2" });

    const rendered = await markup();

    expect(rendered).toContain("This page is not available");
    expect(rendered).not.toContain("sanroque.localhost");
    expect(api.read).not.toHaveBeenCalled();
  });

  it("is refused without the platform grant", async () => {
    session.isSuperAdmin.mockResolvedValue(false);

    expect(await markup()).toContain("This page is not available");
    expect(api.read).not.toHaveBeenCalled();
  });
});
