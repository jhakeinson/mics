import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AuditEntryPayload, AuditTrailPayload } from "@/app/api/audit-logs/payload";
import type { ApiResult } from "@/lib/api/result";
import type { SessionResolution } from "@/modules/auth";
import { DEFAULT_PAGE_SIZE } from "@/modules/audit/list-contract";

/**
 * Ticket 108 (PRD §37, §46, §21.4, §82; CODING_STANDARDS 4.7, 6.5): the
 * platform's viewer, in the browser's half.
 *
 * **The read's address is the point of this file**, exactly as it is of
 * `tests/unit/audit-viewer-page.test.tsx`: an integration test calls the route
 * handler directly, so a page that paged in memory would pass every one of them
 * and fail only against a real trail. Here the fetch is a spy.
 *
 * The rest is what the criteria name of the screen: an organization member is
 * offered no viewer and nothing is even asked for on their behalf, and an entry
 * renders through the same component a tenant entry does.
 *
 * Nothing here is about enforcement. `/api/platform/audit` refuses every caller
 * independently, on its own read of the §21.1 grant (§63,
 * CODING_STANDARDS 1.6), and `tests/integration/platform-audit-viewer.test.ts`
 * is where that is proved.
 */

const session = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<SessionResolution>>(),
  isSuperAdmin: vi.fn<() => Promise<boolean>>(),
}));

const api = vi.hoisted(() => ({
  read: vi.fn<() => Promise<ApiResult<AuditTrailPayload>>>(),
}));

const reads = vi.hoisted(() => [] as { path: string; init: unknown }[]);

vi.mock("@/modules/auth", () => ({
  resolveRequestContext: () => session.resolve(),
  readIsSuperAdmin: () => session.isSuperAdmin(),
}));

vi.mock("@/lib/api/server-fetch", () => ({
  serverApiFetch: (path: string, init: unknown) => {
    reads.push({ path, init });

    return api.read();
  },
}));

const PlatformAuditTrailPage = (await import("@/app/platform/audit/page")).default;

const AUDIT_PATH = "/api/platform/audit";
const MUNICIPALITY_ID = "0192f0e1-4c2a-7f3b-8a11-000000000001";

function entry(overrides: Partial<AuditEntryPayload> = {}): AuditEntryPayload {
  return {
    id: "0192f0e1-4c2a-7f3b-8a11-0000000000e1",
    entityType: "municipality",
    entityId: MUNICIPALITY_ID,
    action: "municipality.created",
    // What `platformAuditContext` writes: no mirror row on the platform's own
    // hostname (§20.2), and §21.1's role as the capacity recorded.
    actor: { kind: "ROLE_ONLY" },
    actorRole: "super_admin",
    barangayId: null,
    correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
    createdAt: "2026-01-02T03:04:05.000Z",
    subject: { kind: "Municipality", name: "San Roque", href: "/platform/municipalities" },
    changes: {
      hasPrevious: false,
      fields: [
        { field: "name", label: "Name", previous: null, next: { kind: "TEXT", text: "San Roque" } },
      ],
    },
    ...overrides,
  };
}

/**
 * The caller's standing, as `platformAuditViewerAccess` reads it: a resolved
 * context — whose tenant is what §21.4 refuses on — and the Clerk grant.
 */
function signedIn(options: {
  isSuperAdmin: boolean;
  municipalityId?: string | null;
  organizationId?: string | null;
}): void {
  session.isSuperAdmin.mockResolvedValue(options.isSuperAdmin);
  session.resolve.mockResolvedValue({
    kind: "RESOLVED",
    context: {
      municipalityId: options.municipalityId ?? null,
      clerkUserId: "user_2super",
      organizationId: options.organizationId ?? null,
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

function served(payload: Partial<AuditTrailPayload> = {}): void {
  api.read.mockResolvedValue({
    ok: true,
    data: {
      entries: [entry()],
      total: 1,
      limit: DEFAULT_PAGE_SIZE,
      offset: 0,
      // #107's filter rosters. The platform trail names nobody, so its actor
      // options are roles; it has no barangays at all.
      actors: [],
      barangays: [],
      ...payload,
    },
  });
}

async function markup(searchParams: Record<string, string> = {}): Promise<string> {
  return renderToStaticMarkup(
    (await PlatformAuditTrailPage({
      searchParams: Promise.resolve(searchParams),
      params: Promise.resolve({}),
    } as never)) as ReactElement,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  reads.length = 0;

  signedIn({ isSuperAdmin: true });
  served();
});

describe("the window", () => {
  it("goes to the database, and is the address's rather than the page's", async () => {
    await markup({ limit: "25", offset: "50" });

    expect(reads).toHaveLength(1);
    expect(reads[0]!.path).toBe(`${AUDIT_PATH}?limit=25&offset=50`);
  });

  it("asks for the first page when the address carries nothing", async () => {
    await markup();

    expect(reads[0]!.path).toBe(`${AUDIT_PATH}?limit=${DEFAULT_PAGE_SIZE}`);
  });

  it("asks for the first page rather than failing on an unusable address", async () => {
    await markup({ limit: "everything", offset: "-3" });

    expect(reads[0]!.path).toBe(`${AUDIT_PATH}?limit=${DEFAULT_PAGE_SIZE}`);
  });

  it("reads uncached, because the trail grows on every platform write", async () => {
    await markup();

    expect(reads[0]!.init).toMatchObject({ cache: "no-store" });
  });

  it("pages by link, and describes the page it was served", async () => {
    // §82's ceiling is re-applied in the repository, so the window asked for
    // and the window served can differ — it is the served one that is described.
    served({ entries: [entry()], total: 140, limit: 20, offset: 20 });

    const rendered = await markup({ limit: "500", offset: "20" });

    expect(rendered).toContain("Showing 21–21 of 140");
    expect(rendered).toContain("/platform/audit?limit=20");
    expect(rendered).toContain("offset=21");
    // The pager announces *this* trail, not the municipality's: one label for
    // both would announce the second as the first.
    expect(rendered).toContain("Platform audit trail pages");
  });

  it("offers a way back from a window past the end of the trail", async () => {
    served({ entries: [], total: 3, limit: 20, offset: 200 });

    const rendered = await markup({ offset: "200" });

    expect(rendered).toContain("There is nothing on this page of the trail");
    expect(rendered).toContain("Nothing on this page, of 3 recorded");
  });

  it("says so plainly when nothing has been recorded, and renders no pager", async () => {
    served({ entries: [], total: 0 });

    const rendered = await markup();

    expect(rendered).toContain("Nothing has been recorded yet");
    expect(rendered).not.toContain("Platform audit trail pages");
  });
});

describe("an entry", () => {
  it("renders the action, subject, actor and role as a tenant entry does", async () => {
    const rendered = await markup();

    expect(rendered).toContain(">Created<");
    expect(rendered).toContain("The municipality was created and began provisioning.");
    expect(rendered).toContain("San Roque");
    // §21.1's role in the reader's words, and the honest account of the actor:
    // a platform write records no mirror row, so somebody acted and this
    // surface cannot name them.
    expect(rendered).toContain("Platform Administrator");
    expect(rendered).toContain("not identified");
    expect(rendered).toContain("Name");
    expect(rendered).toContain("Jan 2, 2026");
    // The column's vocabulary never reaches the screen (ticket 104).
    expect(rendered).not.toContain("municipality.created");
    expect(rendered).not.toContain("super_admin");
  });

  it("links to the register when the server established the reader may reach it", async () => {
    const rendered = await markup();

    expect(rendered).toContain('href="/platform/municipalities"');
  });

  it("offers no link when the server did not, and still names the subject", async () => {
    served({
      entries: [entry({ subject: { kind: "Municipality", name: "San Roque", href: null } })],
      total: 1,
    });

    const rendered = await markup();

    expect(rendered).toContain("San Roque");
    expect(rendered).not.toContain('href="/platform/municipalities"');
  });
});

describe("a caller with no platform standing", () => {
  it("is offered no viewer, and nothing is asked for on their behalf", async () => {
    signedIn({ isSuperAdmin: false });

    const rendered = await markup();

    expect(rendered).toContain("This page is not available");
    expect(rendered).not.toContain("Platform audit trail pages");
    expect(reads).toHaveLength(0);
  });

  it("is refused while browsing inside a tenant, however privileged there (§21.4)", async () => {
    // The `super_admin` grant is real; the request arrived on a municipality's
    // hostname, and a permission carried in an organization token can never
    // authorize a platform-scoped read. The screen must not render a viewer
    // whose every read the endpoint answers `TENANT_SCOPED`.
    signedIn({
      isSuperAdmin: true,
      municipalityId: MUNICIPALITY_ID,
      organizationId: "org_2sanroque",
    });

    const rendered = await markup();

    expect(rendered).toContain("This page is not available");
    expect(reads).toHaveLength(0);
  });

  it("tells a refused caller nothing about what is behind the page", async () => {
    signedIn({ isSuperAdmin: false, municipalityId: MUNICIPALITY_ID, organizationId: "org_2x" });

    const rendered = await markup();

    // Not which municipalities exist, not what the trail holds, and not which
    // of the two checks refused them (§15, CODING_STANDARDS 7.2).
    expect(rendered).not.toContain("San Roque");
    expect(rendered).not.toContain("TENANT_SCOPED");
    expect(rendered).not.toContain("PERMISSION_NOT_GRANTED");
  });

  it("is offered none when the session did not resolve at all", async () => {
    session.resolve.mockResolvedValue({ kind: "REFUSED", reason: "UNAUTHENTICATED" } as never);

    const rendered = await markup();

    expect(rendered).toContain("This page is not available");
    expect(reads).toHaveLength(0);
  });
});
