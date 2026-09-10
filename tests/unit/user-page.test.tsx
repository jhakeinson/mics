import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { BarangayPayload } from "@/app/api/barangays/payload";
import type { UserPayload } from "@/app/api/users/payload";
import type { ApiResult } from "@/lib/api/result";
import type { MaybeScope } from "@/lib/auth/scope";
import type { SessionResolution } from "@/modules/auth";

/**
 * Ticket #61's screen (PRD §56, §21.3, §63, §85): the municipal
 * administrator's staff list.
 *
 * What the acceptance criteria name about the render. The screen lists every
 * member with their role, barangay and status; it filters, sorts and pages
 * through the URL rather than in memory; actions the actor may not perform are
 * not rendered as controls they cannot use (§63,
 * CODING_STANDARDS 1.6); and a read that failed gets §85's message rather than
 * a technical error.
 *
 * Every route refuses every write independently
 * (`tests/integration/user-administration.test.ts`). Nothing here is about
 * enforcement.
 */

const session = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<SessionResolution>>(),
}));

const api = vi.hoisted(() => ({
  read: vi.fn<(path: string) => Promise<ApiResult<unknown>>>(),
}));

const reads = vi.hoisted(() => [] as { path: string; init: unknown }[]);

/**
 * The client router, which `renderToStaticMarkup` has nothing to mount.
 *
 * The filters push the selection into the URL and the dialogs refresh the
 * server's answer after a write, which is what keeps the row set the address's
 * rather than the client's (CODING_STANDARDS 6.5). Neither is exercised by a
 * static render — nothing here clicks — so the hooks only need to exist.
 */
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {}, refresh: () => {}, replace: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@/modules/auth", () => ({ resolveRequestContext: () => session.resolve() }));

vi.mock("@/lib/api/server-fetch", () => ({
  serverApiFetch: (path: string, init: unknown) => {
    reads.push({ path, init });

    return api.read(path);
  },
}));

const UsersPage = (await import("@/app/settings/users/page")).default;

const SAN_ROQUE_ID = "0192f0e1-4c2a-7f3b-8a11-000000000001";
const SAN_ROQUE_BARANGAY = "0192f0e1-4c2a-7f3b-8a11-0000000000a1";
const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3341";

const READ = "org:user:read";
const INVITE = "org:user:invite";
const UPDATE = "org:user:update";
const DEACTIVATE = "org:user:deactivate";

const BARANGAYS: BarangayPayload[] = [
  {
    id: SAN_ROQUE_BARANGAY,
    name: "Poblacion",
    psgcCode: "0484822001",
    status: "ACTIVE",
    address: null,
    contactInformation: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
];

/**
 * §56's own example table, plus the row it does not have: a barangay role with
 * no barangay, which is §56.1's newly accepted member.
 */
const USERS: UserPayload[] = [
  {
    id: "0192f0e1-4c2a-7f3b-8a11-0000000000b1",
    clerkUserId: "user_2juansantos",
    role: "org:municipal_admin",
    barangayId: null,
    barangayName: null,
    droppedBarangayName: null,
    status: "ACTIVE",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  {
    id: "0192f0e1-4c2a-7f3b-8a11-0000000000b2",
    clerkUserId: "user_2pedrogarcia",
    role: "org:barangay_admin",
    barangayId: SAN_ROQUE_BARANGAY,
    barangayName: "Poblacion",
    droppedBarangayName: null,
    status: "ACTIVE",
    createdAt: "2026-01-02T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
  },
  {
    id: "0192f0e1-4c2a-7f3b-8a11-0000000000b3",
    clerkUserId: "user_2anareyes",
    role: "org:barangay_employee",
    barangayId: null,
    barangayName: null,
    droppedBarangayName: null,
    status: "INACTIVE",
    createdAt: "2026-01-03T00:00:00.000Z",
    updatedAt: "2026-01-03T00:00:00.000Z",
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

async function markup(
  searchParams: Record<string, string> = {},
  total = USERS.length,
  users = USERS,
): Promise<string> {
  api.read.mockImplementation(async (path: string) =>
    path.startsWith("/api/users")
      ? { ok: true, data: { users, total, limit: 20, offset: 0 } }
      : { ok: true, data: { barangays: BARANGAYS } },
  );

  return renderToStaticMarkup(
    (await UsersPage({
      params: Promise.resolve({}),
      searchParams: Promise.resolve(searchParams),
    })) as ReactElement,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  reads.length = 0;

  signedInWith([READ, INVITE, UPDATE, DEACTIVATE]);
});

describe("a municipal administrator", () => {
  it("reads the staff list with no municipality named anywhere", async () => {
    // The municipality is the hostname's, and the repository applies that
    // predicate itself (§61, CODING_STANDARDS 1.1). An id in the path or the
    // query would be a parameter this page has no business having.
    await markup();

    const list = reads.find((read) => read.path.startsWith("/api/users"));

    expect(list).toBeDefined();
    expect(list!.path).not.toContain(SAN_ROQUE_ID);
  });

  it("re-reads rather than serving a list a write has outlived", async () => {
    await markup();

    for (const read of reads) {
      expect(read.init).toMatchObject({ cache: "no-store" });
    }
  });

  it("shows role, barangay and status for every member (§56)", async () => {
    const rendered = await markup();

    expect(rendered).toContain("Municipal Admin");
    expect(rendered).toContain("Barangay Admin");
    expect(rendered).toContain("Poblacion");
    expect(rendered).toContain("Active");
    // A closed account is listed rather than hidden — somebody on leave has to
    // be findable to be brought back (§56.2).
    expect(rendered).toContain("Inactive");
  });

  it("says which member has no barangay and therefore no access (§56.1)", async () => {
    const rendered = await markup();

    // The question the screen exists to answer. A municipality-wide role with
    // no barangay is a different fact and must not read as a problem.
    expect(rendered).toContain("No barangay yet — no access");
    expect(rendered).toContain("Municipality");
  });

  /**
   * #66's warning, and the only thing on this screen that explains a scope
   * nobody dropped on purpose (ADR-0017): the barangay an administrator chose
   * at invite time was deactivated before the invitation was accepted, so the
   * webhook refused to apply it and the member arrived with none.
   */
  it("explains a member whose invited barangay was deactivated (#66)", async () => {
    const rendered = await markup({}, 1, [
      { ...USERS[2]!, status: "ACTIVE", droppedBarangayName: "San Roque" },
    ]);

    // Beside the unassigned state rather than instead of it: the state is the
    // same state, and the fix is the same fix.
    expect(rendered).toContain("No barangay yet — no access");
    expect(rendered).toContain(
      "Arrived without a scope: Barangay San Roque was deactivated after the invitation was sent. Assign a barangay.",
    );
  });

  it("explains nothing about a member who was simply never given one", async () => {
    // The ordinary case §56.1 describes, which needs no explanation: nobody
    // chose a barangay, so nothing was dropped.
    const rendered = await markup();

    expect(rendered).toContain("No barangay yet — no access");
    expect(rendered).not.toMatch(/Arrived without a scope/);
  });

  it("carries the filter, the sort and the window into the query, not the page", async () => {
    await markup({ role: "org:barangay_admin", status: "ACTIVE", sort: "status", offset: "20" });

    const list = reads.find((read) => read.path.startsWith("/api/users"))!;
    const params = new URLSearchParams(list.path.slice(list.path.indexOf("?")));

    expect(params.get("role")).toBe("org:barangay_admin");
    expect(params.get("status")).toBe("ACTIVE");
    expect(params.get("sort")).toBe("status");
    expect(params.get("offset")).toBe("20");
  });

  it("falls back to the first page for an address that will not parse", async () => {
    // An administrator who hand-edited a parameter gets the first page rather
    // than an error boundary (CODING_STANDARDS 2.1).
    const rendered = await markup({ sort: "clerkUserId", limit: "-4" });

    expect(rendered).toContain("Municipal Admin");
  });

  it("says how many accounts matched, so a large staff is manageable (§82)", async () => {
    const rendered = await markup({}, 137);

    expect(rendered).toContain("of 137 accounts");
    expect(rendered).toContain("Next");
  });

  it("offers §56.1's invitation as a control rather than as an API call (#65)", async () => {
    const rendered = await markup();

    expect(rendered).toContain("Invite a colleague");
  });

  it("drives both writes, in both directions", async () => {
    const rendered = await markup();

    expect(rendered).toContain("Set role and barangay");
    expect(rendered).toContain("Deactivate");
    // A deactivation nobody can undo is not the reversible state §56.2 asks
    // for.
    expect(rendered).toContain("Reactivate");
  });

  it("says on the page that an unassigned barangay role has no access (§56.1)", async () => {
    // Each dialog's own copy — what a deactivation actually does, that a
    // cleared assignment removes access — is inside a Radix dialog and so is
    // not in a static render. The consequence an administrator has to see
    // *before* opening anything is on the page itself: who is waiting on them.
    const rendered = await markup();

    expect(rendered).toMatch(/no access at all until a barangay is assigned/i);
    expect(rendered).toMatch(/still waiting on you/i);
  });

  it("shows §85's message rather than a list when the read fails", async () => {
    api.read.mockImplementation(async (path: string) =>
      path.startsWith("/api/users")
        ? {
            ok: false,
            error: {
              code: "INTERNAL_ERROR",
              message: "The users could not be loaded. Please try again.",
              correlationId: CORRELATION_ID,
            },
          }
        : { ok: true, data: { barangays: BARANGAYS } },
    );

    const rendered = renderToStaticMarkup(
      (await UsersPage({
        params: Promise.resolve({}),
        searchParams: Promise.resolve({}),
      })) as ReactElement,
    );

    expect(rendered).toContain("The users could not be loaded. Please try again.");
    expect(rendered).toContain(CORRELATION_ID);
    expect(rendered).not.toContain("Set role and barangay");
    // The invitation is the screen's action rather than the list's, so it
    // survives a failed read: an administrator can still bring a colleague in
    // when the roster would not load.
    expect(rendered).toContain("Invite a colleague");
  });
});

describe("an actor who may see the staff list but not change it", () => {
  it("is shown no control they cannot use (§21.3, §63, CODING_STANDARDS 1.6)", async () => {
    // §21.3 grants `org:user:read` to `barangay_admin` and neither write.
    signedInWith([READ], { kind: "BARANGAY", barangayId: SAN_ROQUE_BARANGAY });

    const rendered = await markup();

    expect(rendered).toContain("Barangay Admin");
    // Membership is the municipality's to grant (§56): §21.3 gives them
    // `org:user:read` and not `org:user:invite`, so the invite control is
    // absent rather than rendered and refused.
    expect(rendered).not.toContain("Invite a colleague");
    expect(rendered).not.toContain("Set role and barangay");
    expect(rendered).not.toContain("Deactivate");
    expect(rendered).not.toContain("Reactivate");
  });

  it("is not offered a barangay filter whose every row is already in it (§61)", async () => {
    signedInWith([READ], { kind: "BARANGAY", barangayId: SAN_ROQUE_BARANGAY });

    const rendered = await markup();

    expect(rendered).not.toContain("Any barangay");
    // And the roster it could not read is not asked for.
    expect(reads.some((read) => read.path.startsWith("/api/barangays"))).toBe(false);
  });

  it("keeps the deactivate control from an actor holding only the assignment grant", async () => {
    signedInWith([READ, UPDATE]);

    const rendered = await markup();

    expect(rendered).toContain("Set role and barangay");
    expect(rendered).not.toContain("Deactivate");
    // `org:user:invite` is its own grant in §21.3 and neither of the others
    // implies it (#65).
    expect(rendered).not.toContain("Invite a colleague");
  });

  it("keeps the invite control from a municipality-wide actor without the grant", async () => {
    signedInWith([READ, INVITE], { kind: "BARANGAY", barangayId: SAN_ROQUE_BARANGAY });

    const rendered = await markup();

    // Both halves of the pair, and this is the half a permission check alone
    // would miss: a membership belongs to the municipality and to no barangay,
    // so `requireUserInviter` refuses a barangay-scoped actor on the scope even
    // holding the permission (§22.1, CODING_STANDARDS 1.3, 1.4).
    expect(rendered).toContain("Barangay Admin");
    expect(rendered).not.toContain("Invite a colleague");
  });
});

describe("an actor with no standing in a municipality", () => {
  it("is refused the page without learning anything about one (§15)", async () => {
    signedInWith([]);

    const rendered = await markup();

    expect(rendered).toContain("This page is not available");
    expect(rendered).not.toContain("Municipal Admin");
  });

  it("is refused when a barangay role has no barangay assigned (1.4)", async () => {
    // An absent scope reaches no rows, so it reaches no page.
    signedInWith([READ], null);

    const rendered = await markup();

    expect(rendered).toContain("This page is not available");
  });

  it("is refused on the platform's own hostname, which has no staff to manage", async () => {
    signedInWith([READ], { kind: "MUNICIPALITY" }, null);

    const rendered = await markup();

    expect(rendered).toContain("This page is not available");
  });
});
