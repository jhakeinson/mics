import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AuditTrailPayload, AuditEntryPayload } from "@/app/api/audit-logs/payload";
import type { ApiResult } from "@/lib/api/result";
import type { MaybeScope } from "@/lib/auth/scope";
import type { SessionResolution } from "@/modules/auth";
import { permissionsForRole } from "@/lib/authorization/role-matrix";
import { DEFAULT_PAGE_SIZE } from "@/modules/audit/list-contract";

/**
 * Ticket 106 (PRD §46, §22.1, §63, §82, CODING_STANDARDS 4.7, 6.5): §46's
 * viewer, in the browser's half.
 *
 * **The read's address is the point of this file**, and it is a property no
 * integration test can see: those import the route handler and call it
 * directly, so a page that paged in memory — fetching everything and slicing —
 * would pass every one of them and fail only against a real trail. Here the
 * fetch is a spy, so the window the page asked the database for is an
 * assertion.
 *
 * The rest is what the acceptance criteria name of the screen: a barangay
 * employee is offered no viewer, an entry whose subject the server linked is a
 * link and one it did not is not, and a non-resident entry reads as its own
 * subject rather than as a column name.
 *
 * `renderToStaticMarkup` rather than a DOM: the unit project runs in Node and
 * the page has no interactive part at all — the pager is links
 * (`tests/unit/duplicate-merge-page.test.tsx`'s reason).
 *
 * Nothing here is about enforcement. `/api/audit-logs` refuses every caller
 * independently, on its own checks (§63, CODING_STANDARDS 1.6), and
 * `tests/integration/audit-trail-viewer.test.ts` is where that is proved.
 */

const session = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<SessionResolution>>(),
}));

const api = vi.hoisted(() => ({
  read: vi.fn<() => Promise<ApiResult<AuditTrailPayload>>>(),
}));

const reads = vi.hoisted(() => [] as { path: string; init: unknown }[]);

vi.mock("@/modules/auth", () => ({ resolveRequestContext: () => session.resolve() }));

vi.mock("@/lib/api/server-fetch", () => ({
  serverApiFetch: (path: string, init: unknown) => {
    reads.push({ path, init });

    return api.read();
  },
  /*
    ADR-0004's key, which §54's export control carries on its address
    (ticket 133). A constant rather than a spy: what the cases below assert is
    that the *control* is offered or withheld by §21.3, and the key is the one
    thing on that address a browser could not have computed.
  */
  currentScopeKey: async () => SCOPE_KEY,
}));

/** The scope key the mocked `currentScopeKey` mints. */
const SCOPE_KEY = "scope-key-for-this-reader";

/** `notFound()` throws in Next and unwinds the render. */
const NOT_FOUND = "NEXT_NOT_FOUND";

vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error(NOT_FOUND);
  },
  /*
    The filter controls are a `"use client"` component, so rendering the page
    renders them — and `useRouter` throws outside a router
    (ticket 107). `renderToStaticMarkup` never runs an event handler, so the
    push below is never called; what the mock buys is that the controls' own
    markup is part of what the cases assert, which is how "an empty page still
    shows what was asked" is checked at all.
  */
  useRouter: () => ({ push: () => {} }),
}));

const AuditTrailPage = (await import("@/app/audit/page")).default;

const SAN_ROQUE_ID = "0192f0e1-4c2a-7f3b-8a11-000000000001";
const BARANGAY_ID = "0192f0e1-4c2a-7f3b-8a11-0000000000b1";
const RESIDENT_ID = "0192f0e1-4c2a-7f3b-8a11-0000000000a1";

function entry(overrides: Partial<AuditEntryPayload> = {}): AuditEntryPayload {
  return {
    id: "0192f0e1-4c2a-7f3b-8a11-0000000000e1",
    entityType: "resident",
    entityId: RESIDENT_ID,
    action: "resident.created",
    actor: { kind: "USER", clerkUserId: "user_2clerk", status: "ACTIVE" },
    actorRole: "org:barangay_employee",
    barangayId: BARANGAY_ID,
    correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
    createdAt: "2026-01-02T03:04:05.000Z",
    subject: { kind: "Resident", name: "Ana Dela Cruz", href: `/residents/${RESIDENT_ID}` },
    changes: { hasPrevious: false, fields: [] },
    ...overrides,
  };
}

/** §40's entry: no resident behind it, and the one this viewer exists for. */
const THRESHOLDS = entry({
  id: "0192f0e1-4c2a-7f3b-8a11-0000000000e2",
  entityType: "classification_thresholds",
  entityId: null,
  action: "classification_thresholds.updated",
  subject: {
    kind: "Resident classification thresholds",
    name: null,
    href: "/settings/thresholds",
  },
  changes: {
    hasPrevious: true,
    fields: [
      {
        field: "seniorMinAge",
        label: "Senior citizen from age",
        previous: { kind: "TEXT", text: "60" },
        next: { kind: "TEXT", text: "58" },
      },
    ],
  },
});

function signedInAs(
  role: "org:municipal_admin" | "org:barangay_admin" | "org:barangay_employee",
  scope: MaybeScope = { kind: "MUNICIPALITY" },
  municipalityId: string | null = SAN_ROQUE_ID,
): void {
  session.resolve.mockResolvedValue({
    kind: "RESOLVED",
    context: {
      municipalityId,
      clerkUserId: "user_2reader",
      organizationId: "org_2sanroque",
      actorId: null,
      actorRole: role,
      permissions: [...permissionsForRole(role)],
      scope,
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
      // §46's filter options (#107). Empty by default, so a case that is about
      // the window or the entries says nothing about who is in the trail — the
      // cases that are about the filters set them.
      actors: [],
      barangays: [],
      ...payload,
    },
  });
}

async function markup(searchParams: Record<string, string> = {}): Promise<string> {
  return renderToStaticMarkup(
    (await AuditTrailPage({
      searchParams: Promise.resolve(searchParams),
      params: Promise.resolve({}),
    } as never)) as ReactElement,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  reads.length = 0;

  signedInAs("org:municipal_admin");
  served();
});

describe("the window", () => {
  it("goes to the database, and is the address's rather than the page's", async () => {
    await markup({ limit: "25", offset: "50" });

    expect(reads).toHaveLength(1);
    expect(reads[0]!.path).toBe("/api/audit-logs?limit=25&offset=50");
  });

  it("asks for the first page when the address carries nothing", async () => {
    await markup();

    expect(reads[0]!.path).toBe(`/api/audit-logs?limit=${DEFAULT_PAGE_SIZE}`);
  });

  it("asks for the first page rather than failing on an unusable address", async () => {
    await markup({ limit: "everything", offset: "-3" });

    expect(reads[0]!.path).toBe(`/api/audit-logs?limit=${DEFAULT_PAGE_SIZE}`);
  });

  it("reads uncached, because the trail grows on every mutation", async () => {
    await markup();

    expect(reads[0]!.init).toMatchObject({ cache: "no-store" });
  });

  it("describes the page it was served rather than the one it asked for", async () => {
    // §82's ceiling is re-applied in the repository, so the two can differ.
    served({ entries: [entry()], total: 140, limit: 20, offset: 20 });

    const rendered = await markup({ limit: "500", offset: "20" });

    expect(rendered).toContain("Showing 21–21 of 140");
    // Both ways out of the page, as addresses.
    expect(rendered).toContain("/audit?limit=20");
    expect(rendered).toContain("offset=21");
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
    expect(rendered).not.toContain("Audit trail pages");
  });
});

describe("an entry", () => {
  it("names the action, the subject, the actor and the time in the reader's words", async () => {
    const rendered = await markup();

    expect(rendered).toContain("Registered");
    expect(rendered).toContain("Resident");
    expect(rendered).toContain("Ana Dela Cruz");
    expect(rendered).toContain("user_2clerk");
    expect(rendered).toContain("Barangay Employee");
    // The municipality's own zone, decided on the server: a trail whose times
    // shift with the reader's browser is not evidence.
    expect(rendered).toContain("Jan 2, 2026");
    expect(rendered).not.toContain("resident.created");
  });

  it("is listed and readable when its subject is not a resident", async () => {
    served({ entries: [THRESHOLDS], total: 1 });

    const rendered = await markup();

    expect(rendered).toContain("Resident classification thresholds");
    expect(rendered).toContain("Senior citizen from age");
    expect(rendered).not.toContain("classification_thresholds.updated");
    expect(rendered).not.toContain("seniorMinAge");
  });

  it("links to the record when the server established this reader may reach it", async () => {
    const rendered = await markup();

    expect(rendered).toContain(`href="/residents/${RESIDENT_ID}"`);
  });

  it("offers no link when the server did not", async () => {
    served({
      entries: [
        entry({ subject: { kind: "Resident", name: "Ana Dela Cruz", href: null } }),
      ],
      total: 1,
    });

    const rendered = await markup();

    // The subject is still named — what the entry concerned is not the secret.
    expect(rendered).toContain("Ana Dela Cruz");
    expect(rendered).not.toContain("/residents/");
  });

  it("names only its kind when the subject is gone", async () => {
    served({
      entries: [entry({ subject: { kind: "Resident", name: null, href: null } })],
      total: 1,
    });

    const rendered = await markup();

    expect(rendered).toContain("Resident");
    expect(rendered).not.toContain("href=\"/residents/");
  });
});

describe("a caller who may not read the trail", () => {
  it("is offered no viewer", async () => {
    // §21.3 gives a barangay employee no `org:audit:read` at all.
    signedInAs("org:barangay_employee", { kind: "BARANGAY", barangayId: BARANGAY_ID });

    const rendered = await markup();

    expect(rendered).toContain("This page is not available");
    expect(rendered).not.toContain("Audit trail pages");
    // Nothing was even asked for: the refusal is before the read.
    expect(reads).toHaveLength(0);
  });

  it("is offered none when they hold the permission and no scope either", async () => {
    // The pairing, not the permission alone: a scope that reaches nothing is
    // a viewer whose every read the endpoint refuses (CODING_STANDARDS 1.3).
    signedInAs("org:municipal_admin", null);

    const rendered = await markup();

    expect(rendered).toContain("This page is not available");
    expect(reads).toHaveLength(0);
  });
});

describe("a request with no municipality behind it", () => {
  it("has no page at all, whatever the caller holds", async () => {
    // The platform's own hostname, or one belonging to nobody. Neither may
    // learn anything about a municipality from which page they were served.
    signedInAs("org:municipal_admin", { kind: "MUNICIPALITY" }, null);

    await expect(markup()).rejects.toThrow(NOT_FOUND);
  });

  it("has none when the session did not resolve", async () => {
    session.resolve.mockResolvedValue({ kind: "REFUSED", reason: "NO_ORGANIZATION" } as never);

    await expect(markup()).rejects.toThrow(NOT_FOUND);
  });
});

/**
 * §46's filters, in the half only a rendered page can show (ticket 107): the
 * controls are on screen whatever the answer was, and the address is what they
 * are built from.
 *
 * The narrowing itself — which rows come back — is the query's, and
 * `tests/integration/audit-trail-filters.test.ts` is where that is proved. What
 * is here is the screen's own obligation: that a filter reaches the *read* as a
 * parameter rather than being applied to what arrived, and that an empty answer
 * still says what was asked.
 */
describe("the filters", () => {
  const ACTOR = "user:user_2somebody";

  it("go to the database, as parameters of the read", async () => {
    await markup({ actor: ACTOR, action: "resident.archived", recordedFrom: "2026-09-12" });

    expect(reads).toHaveLength(1);
    // The page holds no list to filter: everything it was asked for is in the
    // address it asked the route for (CODING_STANDARDS 4.7, 6.5).
    expect(reads[0]!.path).toContain("actor=user%3Auser_2somebody");
    expect(reads[0]!.path).toContain("action=resident.archived");
    expect(reads[0]!.path).toContain("recordedFrom=2026-09-12");
  });

  it("say what was asked when the combination matched nothing", async () => {
    served({ entries: [], total: 0, actors: [] });

    const rendered = await markup({ actor: ACTOR, recordedFrom: "2000-01-01" });

    // Not an error boundary, and not the empty-trail sentence — the two are
    // different nothings and a reader following a colleague's link has no other
    // way to tell them apart.
    expect(rendered).toContain("No entries match these filters.");
    expect(rendered).not.toContain("Nothing has been recorded yet");
    // The date is still in the control, and the way out is a link.
    expect(rendered).toContain('value="2000-01-01"');
    expect(rendered).toContain("Clear the filters");
  });

  it("offer no barangay selector to a reader whose scope is one barangay", async () => {
    signedInAs("org:municipal_admin", { kind: "BARANGAY", barangayId: BARANGAY_ID });

    const rendered = await markup();

    // Every value but their own would answer with nothing, because the filter
    // is `and`-ed on top of their scope rather than replacing it (§22.1, §61).
    expect(rendered).not.toContain('id="filter-barangay"');
    expect(rendered).toContain('id="filter-actor"');
  });
});

/**
 * §54's control on the viewer (PRD §21.3, §54, §63; ticket 133).
 *
 * The screen's half only. Whether the *route* serves a file is
 * `requireAuditExporter`'s and is proved in
 * `tests/integration/audit-trail-export.test.ts`; what these cases hold is
 * that the button offered here and the refusal there cannot disagree, because
 * both read the same pairing (CODING_STANDARDS 1.3, 1.6).
 *
 * The roles are the two §21.3 separates: a municipal administrator holds
 * `org:report:export` and a barangay administrator — who holds
 * `org:audit:read` and reads this very page — does not. The permissions come
 * from `permissionsForRole`, so a matrix change that granted or withdrew the
 * export moves these cases rather than leaving them asserting yesterday's
 * matrix.
 */
describe("§54's export control", () => {
  const EXPORT_PATH = "/api/audit-logs/export";

  it("carries the address the reader is looking at, and ADR-0004's key", async () => {
    const rendered = await markup({
      action: "resident.archived",
      recordedFrom: "2026-09-12",
      limit: "25",
      offset: "50",
    });

    expect(rendered).toContain("Export CSV");
    // The same filters the page read the trail with, so the file is what is on
    // screen rather than a second reading of the state (CODING_STANDARDS 6.5).
    expect(rendered).toContain(`${EXPORT_PATH}?limit=25&amp;`);
    expect(rendered).toContain("action=resident.archived");
    expect(rendered).toContain("recordedFrom=2026-09-12");
    // The window travels too, and the route ignores it: the file is the whole
    // filtered set. Stripping it here would be a second rule about the window
    // kept in the browser, which the server does not enforce.
    expect(rendered).toContain("offset=50");
    expect(rendered).toContain(`scopeKey=${SCOPE_KEY}`);
  });

  it("is withheld from a reader who may read the trail and not export it", async () => {
    // §21.3's barangay administrator: `org:audit:read` and no
    // `org:report:export`. They still get the viewer — the two are different
    // questions, and folding them together would hide the trail from them.
    signedInAs("org:barangay_admin", { kind: "BARANGAY", barangayId: BARANGAY_ID });

    const rendered = await markup();

    expect(rendered).toContain("Audit entries");
    expect(rendered).not.toContain(EXPORT_PATH);
    expect(rendered).not.toContain("Export CSV");
  });

  it("is withheld from a reader holding the grant with no scope yet (§56.1)", async () => {
    // The offer has to fail on the *pairing* and not on the permission alone:
    // a control shown here would be a download `requireScope` refuses.
    signedInAs("org:municipal_admin", null);

    const rendered = await markup();

    expect(rendered).not.toContain(EXPORT_PATH);
  });

  it("is still offered when the trail itself could not be read", async () => {
    api.read.mockResolvedValue({
      ok: false,
      error: { code: "INTERNAL", message: "no", correlationId: "x" },
    } as never);

    const rendered = await markup();

    // The file is the server's answer to the address, not to what this page
    // managed to render — and a reader whose page failed is precisely the one
    // who wants the entries out.
    expect(rendered).toContain(EXPORT_PATH);
  });
});
