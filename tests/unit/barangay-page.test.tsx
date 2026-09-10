import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { BarangayPayload } from "@/app/api/barangays/payload";
import type { ApiResult } from "@/lib/api/result";
import type { MaybeScope } from "@/lib/auth/scope";
import type { SessionResolution } from "@/modules/auth";

/**
 * Ticket #57's screen (PRD §55, §21.3, §63, §85): the municipal
 * administrator's roster.
 *
 * What the acceptance criteria name. The screen lists the municipality's
 * barangays and drives create, edit and deactivate; a caller without
 * `org:barangay:create` is not shown a form they cannot submit; and a read that
 * failed gets §85's message rather than a technical error.
 *
 * Every route refuses every write independently
 * (`tests/integration/barangay-administration.test.ts`,
 * CODING_STANDARDS 1.6). Nothing here is about enforcement.
 */

const session = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<SessionResolution>>(),
}));

const api = vi.hoisted(() => ({
  read: vi.fn<() => Promise<ApiResult<{ barangays: BarangayPayload[] }>>>(),
}));

const reads = vi.hoisted(() => [] as { path: string; init: unknown }[]);

vi.mock("@/modules/auth", () => ({ resolveRequestContext: () => session.resolve() }));

vi.mock("@/lib/api/server-fetch", () => ({
  serverApiFetch: (path: string, init: unknown) => {
    reads.push({ path, init });

    return api.read();
  },
}));

const BarangaysPage = (await import("@/app/settings/barangays/page")).default;

const SAN_ROQUE_ID = "0192f0e1-4c2a-7f3b-8a11-000000000001";
const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";

const READ = "org:barangay:read";
const CREATE = "org:barangay:create";
const UPDATE = "org:barangay:update";

/** A roster with both states on it, because both are things the screen has to show. */
const BARANGAYS: BarangayPayload[] = [
  {
    id: "0192f0e1-4c2a-7f3b-8a11-0000000000a1",
    name: "Barangay 1",
    psgcCode: "0484822001",
    status: "ACTIVE",
    address: "Barangay Hall, Rizal Street",
    contactInformation: "barangay1@example.gov.ph",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  {
    id: "0192f0e1-4c2a-7f3b-8a11-0000000000a2",
    name: "Bagong Silang",
    psgcCode: "0484822004",
    status: "INACTIVE",
    address: null,
    contactInformation: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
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
  return renderToStaticMarkup((await BarangaysPage()) as ReactElement);
}

beforeEach(() => {
  vi.clearAllMocks();
  reads.length = 0;

  signedInWith([READ, CREATE, UPDATE]);
  api.read.mockResolvedValue({ ok: true, data: { barangays: BARANGAYS } });
});

describe("a municipal administrator", () => {
  it("reads the roster with no municipality named anywhere", async () => {
    // The municipality is the hostname's, and the route applies that predicate
    // itself (§61, CODING_STANDARDS 1.1). An id in the path or the query would
    // be a parameter this page has no business having.
    await markup();

    expect(reads).toHaveLength(1);
    expect(reads[0]?.path).toBe("/api/barangays");
    expect(reads[0]?.path).not.toContain(SAN_ROQUE_ID);
  });

  it("re-reads rather than serving a cached roster a write has outlived", async () => {
    await markup();

    expect(reads[0]?.init).toMatchObject({ cache: "no-store" });
  });

  it("lists the municipality's barangays, deactivated ones included (§47)", async () => {
    const rendered = await markup();

    expect(rendered).toContain("Barangay 1");
    expect(rendered).toContain("0484822001");
    // A merged unit an administrator cannot see is one they cannot reinstate.
    expect(rendered).toContain("Bagong Silang");
    expect(rendered).toContain("Accepting records");
    expect(rendered).toContain("Not accepting records");
  });

  it("drives create, edit and deactivate", async () => {
    const rendered = await markup();

    expect(rendered).toContain("Add barangay");
    expect(rendered).toContain("Edit");
    expect(rendered).toContain("Deactivate");
    // Both directions, because a deactivation nobody can undo is not the
    // reversible status change §47 asks for.
    expect(rendered).toContain("Reactivate");
  });

  it("says that deactivating deletes nothing", async () => {
    const rendered = await markup();

    expect(rendered).toMatch(/never deleted/i);
    expect(rendered).toMatch(/keeps its history/i);
  });

  it("says the name is unique only within the municipality (§60)", async () => {
    const rendered = await markup();

    expect(rendered).toContain("Unique within this municipality.");
  });

  it("shows §85's message rather than a roster when the read fails", async () => {
    api.read.mockResolvedValue({
      ok: false,
      error: {
        code: "INTERNAL_ERROR",
        message: "The barangays could not be loaded. Please try again.",
        correlationId: CORRELATION_ID,
      },
    });

    const rendered = await markup();

    expect(rendered).toContain(
      "The barangays could not be loaded. Please try again.",
    );
    expect(rendered).toContain(CORRELATION_ID);
    expect(rendered).not.toContain("Add barangay");
    expect(rendered).not.toContain("Barangay 1");
  });
});

describe("an actor who may read the roster but not add to it", () => {
  it("is not shown a form they cannot submit (§21.3, §63, CODING_STANDARDS 1.6)", async () => {
    signedInWith([READ, UPDATE]);

    const rendered = await markup();

    expect(rendered).toContain("Barangay 1");
    expect(rendered).not.toContain("Add barangay");
    // The actions they *do* hold are still there.
    expect(rendered).toContain("Edit");
  });
});

describe("an actor who may read the roster and nothing else", () => {
  it("sees it without any action on it", async () => {
    signedInWith([READ]);

    const rendered = await markup();

    expect(rendered).toContain("Barangay 1");
    expect(rendered).not.toContain("Add barangay");
    expect(rendered).not.toContain("Edit");
    expect(rendered).not.toContain("Deactivate");
    expect(rendered).not.toContain("Reactivate");
  });
});

describe("an actor with no barangay grant at all", () => {
  it("sees a refusal rather than the roster, and no read is made", async () => {
    signedInWith(["org:branding:read"]);

    const rendered = await markup();

    expect(rendered).toContain("This page is not available");
    expect(rendered).not.toContain("Barangay 1");
    expect(reads).toEqual([]);
  });

  it("is refused when scoped to a barangay, which reaches no municipality-wide row", async () => {
    // A barangay is the municipality's own record and carries no
    // `barangay_id`, so a barangay-scoped actor would be handed a roster whose
    // every action the route refuses (§22.1, CODING_STANDARDS 1.3, 1.4).
    signedInWith([READ, CREATE, UPDATE], {
      kind: "BARANGAY",
      barangayId: "0192f0e1-4c2a-7f3b-8a11-0000000000b1",
    });

    expect(await markup()).toContain("This page is not available");
    expect(reads).toEqual([]);
  });

  it("is refused with no scope at all, which denies rather than widens", async () => {
    signedInWith([READ, CREATE, UPDATE], null);

    expect(await markup()).toContain("This page is not available");
    expect(reads).toEqual([]);
  });

  it("is refused on a hostname with no municipality (§15, §20.2)", async () => {
    // A signed-in visitor on the platform's own hostname must learn nothing
    // about a municipality from which page they were served
    // (CODING_STANDARDS 7.2).
    signedInWith([READ, CREATE, UPDATE], { kind: "MUNICIPALITY" }, null);

    expect(await markup()).toContain("This page is not available");
    expect(reads).toEqual([]);
  });

  it("is refused when session resolution refused", async () => {
    session.resolve.mockResolvedValue({ kind: "REFUSED", reason: "UNAUTHENTICATED" });

    expect(await markup()).toContain("This page is not available");
    expect(reads).toEqual([]);
  });
});
