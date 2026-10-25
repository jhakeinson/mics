import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DomainListPayload, DomainPayload } from "@/app/api/domains/payload";
import type { ApiResult } from "@/lib/api/result";
import type { MaybeScope } from "@/lib/auth/scope";
import type { SessionResolution } from "@/modules/auth";
import type { TenantResolution } from "@/modules/tenants/resolution";

/**
 * Ticket #142 (PRD §12, §21.3, §63, §87): who reaches the domain settings
 * screen, which controls they are offered, and what each domain reads as.
 *
 * **Criterion 6 is the point of this file**: each of the five `org:domain:*`
 * keys governs its own control, and a control the actor may not use is absent
 * rather than present-and-refusing. That is the UX half only — the routes
 * refuse independently (`src/app/api/domains/authorize.ts`, CODING_STANDARDS
 * 1.6), and `tests/integration/domain-*.test.ts` is where that is proven.
 */

const session = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<SessionResolution>>(),
}));

const tenant = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<TenantResolution>>(),
}));

const api = vi.hoisted(() => ({
  read: vi.fn<() => Promise<ApiResult<DomainListPayload>>>(),
}));

vi.mock("@/modules/auth", () => ({ resolveRequestContext: () => session.resolve() }));

vi.mock("@/modules/tenants/current-tenant", () => ({ currentTenant: () => tenant.resolve() }));

vi.mock("@/lib/api/server-fetch", () => ({ serverApiFetch: () => api.read() }));

/** The environment, not the behaviour under test — see `branding-editor-page.test.tsx`. */
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));

const DomainSettingsPage = (await import("@/app/settings/domains/page")).default;

const SAN_ROQUE_ID = "0192f0e1-4c2a-7f3b-8a11-000000000001";

const ALL_DOMAIN_PERMISSIONS = [
  "org:domain:read",
  "org:domain:create",
  "org:domain:verify",
  "org:domain:update",
  "org:domain:remove",
] as const;

function domain(overrides: Partial<DomainPayload>): DomainPayload {
  return {
    id: "0192f0e1-4c2a-7f3b-8a11-0000000000d1",
    hostname: "portal.sanroque.gov.ph",
    domainType: "CUSTOM_DOMAIN",
    status: "PENDING_VERIFICATION",
    isPrimary: false,
    isVerified: false,
    isActive: false,
    verifiedAt: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    verificationCheckedAt: null,
    verificationFailureReason: null,
    verificationGivenUpAt: null,
    activationAttemptedAt: null,
    activationFailureReason: null,
    activationFailureDetail: null,
    isProviderRejection: false,
    activationRequiredRecords: [],
    dnsRecords: [
      { type: "TXT", name: "_vercel.portal", value: "token-abc", purpose: "Proves it." },
      { type: "CNAME", name: "portal", value: "cname.vercel-dns-0.com", purpose: "Points it." },
    ],
    removedAt: null,
    ...overrides,
  };
}

const SUBDOMAIN = domain({
  id: "0192f0e1-4c2a-7f3b-8a11-0000000000d0",
  hostname: "sanroque.localhost",
  domainType: "PLATFORM_SUBDOMAIN",
  status: "ACTIVE",
  isPrimary: true,
  isVerified: true,
  isActive: true,
  dnsRecords: [],
});

const PENDING = domain({ verificationFailureReason: "NO_DNS_RECORD" });

const SERVING = domain({
  id: "0192f0e1-4c2a-7f3b-8a11-0000000000d2",
  hostname: "mis.sanroque.gov.ph",
  status: "ACTIVE",
  isVerified: true,
  isActive: true,
  verifiedAt: "2026-10-02T00:00:00.000Z",
});

const REJECTED = domain({
  id: "0192f0e1-4c2a-7f3b-8a11-0000000000d3",
  hostname: "sanroque.gov.ph",
  status: "VERIFIED",
  isVerified: true,
  activationFailureReason: "OWNED_ELSEWHERE",
  activationFailureDetail: "Held by another Vercel account.",
  isProviderRejection: true,
  activationRequiredRecords: [
    { type: "TXT", name: "_vercel", value: "vc-domain-verify=abc", purpose: "Also required." },
  ],
});

const GIVEN_UP = domain({
  id: "0192f0e1-4c2a-7f3b-8a11-0000000000d4",
  hostname: "old.sanroque.gov.ph",
  status: "VERIFICATION_ABANDONED",
  verificationGivenUpAt: "2026-10-20T00:00:00.000Z",
  verificationFailureReason: "NO_TXT_RECORD",
});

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
  return renderToStaticMarkup((await DomainSettingsPage()) as ReactElement);
}

beforeEach(() => {
  vi.clearAllMocks();

  tenant.resolve.mockResolvedValue({
    kind: "TENANT",
    tenant: {
      municipalityId: SAN_ROQUE_ID,
      name: "Municipality of San Roque",
      clerkOrgId: "org_2sanroque",
      hostname: "sanroque.localhost",
      branding: null,
    },
  });
  api.read.mockResolvedValue({ ok: true, data: [SUBDOMAIN, PENDING, SERVING, REJECTED, GIVEN_UP] });
  signedInWith(ALL_DOMAIN_PERMISSIONS);
});

describe("an administrator holding every org:domain:* key", () => {
  it("lists each domain with its lifecycle state and reason", async () => {
    const rendered = await markup();

    expect(rendered).toContain("Platform subdomain");
    expect(rendered).toContain("Awaiting DNS verification");
    expect(rendered).toContain("No record found at that name yet");
    expect(rendered).toContain("Serving");
    expect(rendered).toContain("Rejected by the hosting provider");
    expect(rendered).toContain("Held by another Vercel account.");
    expect(rendered).toContain("Verification given up");
    expect(rendered).toContain("Automatic checks stopped on 2026-10-20");
  });

  it("shows the records to create, copyable, including the provider's further one", async () => {
    const rendered = await markup();

    expect(rendered).toContain("_vercel.portal");
    expect(rendered).toContain("token-abc");
    expect(rendered).toContain("vc-domain-verify=abc");
    expect(rendered).toContain("The hosting provider also requires these records.");
    expect(rendered).toContain("Copy value");
  });

  it("distinguishes the primary", async () => {
    // One badge, on the subdomain: the seeded primary.
    expect((await markup()).match(/>Primary</g)).toHaveLength(1);
  });

  it("offers every control, and the forced check on the given-up domain", async () => {
    const rendered = await markup();

    expect(rendered).toContain("Add domain");
    expect(rendered).toContain("Check again");
    expect(rendered).toContain("Check now and resume checks");
    expect(rendered).toContain("Make primary");
    expect(rendered).toContain("Remove");
  });

  it("offers no lifecycle control on the platform subdomain", async () => {
    api.read.mockResolvedValue({ ok: true, data: [SUBDOMAIN] });

    const rendered = await markup();

    expect(rendered).not.toContain("Check again");
    expect(rendered).not.toContain(">Remove<");
    expect(rendered).not.toContain("Awaiting DNS verification");
  });
});

describe("each org:domain:* key governs its own control (criterion 6)", () => {
  it.each([
    ["org:domain:create", "Add domain"],
    ["org:domain:verify", "Check again"],
    ["org:domain:update", "Make primary"],
    ["org:domain:remove", ">Remove<"],
  ] as const)("without %s there is no %s", async (withheld, control) => {
    signedInWith(ALL_DOMAIN_PERMISSIONS.filter((key) => key !== withheld));

    const rendered = await markup();

    expect(rendered).not.toContain(control);
    // The list itself is still there: reading is a separate grant.
    expect(rendered).toContain("portal.sanroque.gov.ph");
  });

  it("offers the read-only list to an actor holding only org:domain:read", async () => {
    signedInWith(["org:domain:read"]);

    const rendered = await markup();

    expect(rendered).toContain("portal.sanroque.gov.ph");

    // Copying a record is not a control over the domain, and stays.
    for (const control of ["Add domain", "Check again", "Check now", "Make primary", ">Remove<"]) {
      expect(rendered).not.toContain(control);
    }
  });
});

describe("an actor who may not read the domains", () => {
  it("is refused without the list being read at all", async () => {
    signedInWith(["org:branding:read"]);

    const rendered = await markup();

    expect(rendered).toContain("This page is not available");
    expect(rendered).not.toContain("portal.sanroque.gov.ph");
    expect(api.read).not.toHaveBeenCalled();
  });

  it("is refused when their scope is a barangay's", async () => {
    signedInWith(ALL_DOMAIN_PERMISSIONS, {
      kind: "BARANGAY",
      barangayId: "0192f0e1-4c2a-7f3b-8a11-000000000011",
    });

    expect(await markup()).toContain("This page is not available");
    expect(api.read).not.toHaveBeenCalled();
  });

  it("is told exactly what a request naming no tenant is told (§15)", async () => {
    signedInWith(["org:branding:read"]);

    const withoutPermission = await markup();

    session.resolve.mockResolvedValue({ kind: "REFUSED", reason: "NO_TENANT" });

    expect(await markup()).toBe(withoutPermission);
  });
});
