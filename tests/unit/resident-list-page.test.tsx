import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type {
  ResidentListItemPayload,
  ResidentListPayload,
} from "@/app/api/residents/payload";
import type { ApiResult } from "@/lib/api/result";
import type { MaybeScope } from "@/lib/auth/scope";
import type { FeatureFlagEvaluation } from "@/modules/feature-flags";
import type { SessionResolution } from "@/modules/auth";
import { RESIDENT_REGISTRY_FLAG } from "@/modules/residents/capability";

/**
 * Ticket #77's screen (PRD §50, §50.1, §33, §63; #77): the registry, as one
 * page of rows with the window in the address.
 *
 * What the acceptance criteria name of the browser half. A municipality
 * without the capability has no page. The table shows §50's columns, including
 * the age and classification the route derived. The sort headers are links
 * carrying the state they ask for, and the pagination moves the window by
 * address — which is what makes a shared link come back as the same page.
 *
 * Every route refuses every caller independently
 * (`tests/integration/resident-list.test.ts`, CODING_STANDARDS 1.6). Nothing
 * here is about enforcement: in particular, that a barangay user's page holds
 * only their barangay's rows is a property of the query and not of this
 * render, so it is asserted there and not here.
 */

const session = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<SessionResolution>>(),
}));

const flags = vi.hoisted(() => ({
  available: vi.fn<() => Promise<FeatureFlagEvaluation | null>>(),
}));

const api = vi.hoisted(() => ({
  read: vi.fn<() => Promise<ApiResult<ResidentListPayload>>>(),
}));

const gateCalls = vi.hoisted(() => [] as unknown[]);
const reads = vi.hoisted(() => [] as { path: string; init: unknown }[]);

vi.mock("@/modules/auth", () => ({ resolveRequestContext: () => session.resolve() }));

vi.mock("@/modules/feature-flags", () => ({
  availableFeature: (...args: unknown[]) => {
    // The key the page gates on travels through the call, so a page gating on
    // a different capability than the endpoint would fail here.
    gateCalls.push(args[1]);

    return flags.available();
  },
}));

vi.mock("@/lib/api/server-fetch", () => ({
  serverApiFetch: (path: string, init: unknown) => {
    reads.push({ path, init });

    return api.read();
  },
}));

/**
 * `notFound()` throws in Next and unwinds the render. Replaced with a throw of
 * our own so a page that reached it is distinguishable from a page that
 * returned markup.
 */
const NOT_FOUND = "NEXT_NOT_FOUND";

vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error(NOT_FOUND);
  },
  useRouter: () => ({ push: () => {} }),
}));

const ResidentsPage = (await import("@/app/residents/page")).default;

const SAN_ROQUE_ID = "0192f0e1-4c2a-7f3b-8a11-000000000001";
const BARANGAY_ID = "0192f0e1-4c2a-7f3b-8a11-0000000000b1";
const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";

const READ = "org:resident:read";
const CREATE = "org:resident:create";
const UPDATE = "org:resident:update";

const BARANGAY_SCOPE: MaybeScope = { kind: "BARANGAY", barangayId: BARANGAY_ID };

/** One row as the route builds it, classified for the day of the request. */
function row(
  overrides: Partial<ResidentListItemPayload> = {},
): ResidentListItemPayload {
  return {
    id: "0192f0e1-4c2a-7f3b-8a11-0000000000a1",
    residentCode: "RES-000123",
    barangayId: BARANGAY_ID,
    barangayName: "San Isidro",
    firstName: "Juan",
    middleName: "Santos",
    lastName: "Dela Cruz",
    suffix: "Jr.",
    dateOfBirth: "1990-01-15",
    sex: "MALE",
    status: "ACTIVE",
    classification: {
      age: 36,
      ageGroup: "ADULT",
      isMinor: false,
      isSenior: false,
      asOf: "2026-01-15",
    },
    ...overrides,
  };
}

const SENIOR = row({
  id: "0192f0e1-4c2a-7f3b-8a11-0000000000a2",
  residentCode: "RES-000124",
  firstName: "Maria",
  middleName: null,
  lastName: "Santos",
  suffix: null,
  dateOfBirth: "1957-06-12",
  sex: "FEMALE",
  barangayName: "Poblacion",
  classification: {
    age: 69,
    ageGroup: "SENIOR",
    isMinor: false,
    isSenior: true,
    asOf: "2026-01-15",
  },
});

function signedInWith(
  permissions: readonly string[],
  scope: MaybeScope = BARANGAY_SCOPE,
  municipalityId: string | null = SAN_ROQUE_ID,
): void {
  session.resolve.mockResolvedValue({
    kind: "RESOLVED",
    context: {
      municipalityId,
      clerkUserId: "user_2clerk",
      organizationId: "org_2sanroque",
      actorId: null,
      actorRole: "org:barangay_employee",
      permissions,
      scope,
      correlationId: CORRELATION_ID,
      ipAddress: null,
      userAgent: null,
    },
  });
}

/** The capability, as the gate reports it (§28). */
function capability(available: boolean): void {
  flags.available.mockResolvedValue(
    available ? { key: RESIDENT_REGISTRY_FLAG, enabled: true, config: null } : null,
  );
}

function answeredWith(
  residents: readonly ResidentListItemPayload[],
  page: { total?: number; limit?: number; offset?: number } = {},
): void {
  api.read.mockResolvedValue({
    ok: true,
    data: {
      residents: [...residents],
      total: page.total ?? residents.length,
      limit: page.limit ?? 20,
      offset: page.offset ?? 0,
    },
  });
}

const markup = async (
  searchParams: Record<string, string | string[] | undefined> = {},
) =>
  renderToStaticMarkup(
    (await ResidentsPage({
      searchParams: Promise.resolve(searchParams),
    } as never)) as ReactElement,
  );

beforeEach(() => {
  vi.clearAllMocks();
  gateCalls.length = 0;
  reads.length = 0;

  signedInWith([READ, CREATE, UPDATE]);
  capability(true);
  answeredWith([row(), SENIOR]);
});

describe("a municipality without the resident registry (§33, ADR-0013)", () => {
  it("has no registry page, and reads nothing to decide that", async () => {
    capability(false);

    await expect(markup()).rejects.toThrow(NOT_FOUND);
    expect(gateCalls).toEqual([RESIDENT_REGISTRY_FLAG]);
    // Not even a read attempted: the surface is absent, so there is nothing to
    // fetch and nothing for a caller to learn from a timing difference.
    expect(reads).toEqual([]);
  });

  it("answers the platform's own hostname the same way", async () => {
    // A signed-in visitor where there is no tenant (§20.2) must not learn
    // anything about a municipality from which page they were served (§15).
    signedInWith([READ], BARANGAY_SCOPE, null);

    await expect(markup()).rejects.toThrow(NOT_FOUND);
  });
});

describe("a caller who may not read residents (§21.3)", () => {
  it("is told so, and no list is fetched on their behalf", async () => {
    signedInWith([CREATE]);

    const rendered = await markup();

    expect(rendered).toContain("This page is not available");
    expect(reads).toEqual([]);
  });

  it("is refused when their barangay role has no barangay yet (CODING_STANDARDS 1.4)", async () => {
    signedInWith([READ], null);

    expect(await markup()).toContain("This page is not available");
  });
});

describe("§50's table", () => {
  it("shows the columns §50 asks for", async () => {
    const rendered = await markup();

    for (const heading of [
      "Name",
      "Date of birth",
      "Age",
      "Sex",
      "Barangay",
      "Classification",
      "Status",
    ]) {
      expect(rendered, `${heading} should be a column`).toContain(heading);
    }
  });

  it("renders each resident's own row, with §43's code beside the name", async () => {
    const rendered = await markup();

    expect(rendered).toContain("Juan Santos Dela Cruz Jr.");
    expect(rendered).toContain("RES-000123");
    expect(rendered).toContain("Maria Santos");
    expect(rendered).toContain("San Isidro");
    expect(rendered).toContain("Poblacion");
    // The name is the way into the record.
    expect(rendered).toContain(`href="/residents/${row().id}"`);
  });

  it("shows §40's derived age and classification, and the day they were derived on", async () => {
    const rendered = await markup();

    expect(rendered).toContain(">36<");
    expect(rendered).toContain("Adult");
    expect(rendered).toContain(">69<");
    // "Senior citizen" and not "Senior": RA 9994's own term
    // (CODING_STANDARDS 9.3).
    expect(rendered).toContain("Senior citizen");
    // §40's claim is "correct on the day it is read", so the day is on the
    // page (ADR-0020).
    expect(rendered).toContain("2026-01-15");
  });

  it("derives nothing itself — it renders the reading it was served", async () => {
    // A classification that disagrees with the date of birth: the page has no
    // opinion, because §40's thresholds are the municipality's and live where
    // this component cannot see them.
    answeredWith([
      row({ classification: { age: 4, ageGroup: "MINOR", isMinor: true, isSenior: false, asOf: "2026-01-15" } }),
    ]);

    const rendered = await markup();

    expect(rendered).toContain(">4<");
    expect(rendered).toContain("Minor");
    expect(rendered).not.toContain("Adult");
  });
});

describe("the address is the state (§50.1, CODING_STANDARDS 6.5)", () => {
  it("passes the window and the order it parsed on to the API", async () => {
    await markup({ sort: "age", direction: "desc", limit: "50", offset: "100" });

    expect(reads).toHaveLength(1);
    expect(reads[0]!.path).toBe(
      "/api/residents?sort=age&direction=desc&limit=50&offset=100",
    );
    // Not cached: ADR-0004's key covers neither the capability's state nor the
    // day the ages were derived against.
    expect(reads[0]!.init).toMatchObject({ cache: "no-store" });
  });

  it("renders the first page for an address it cannot read, rather than failing", async () => {
    // A hand-edited parameter is untrusted input and answers with a page
    // (CODING_STANDARDS 2.1).
    await markup({ sort: "sideways", limit: "nonsense", offset: ["1", "2"] });

    expect(reads[0]!.path).toBe("/api/residents?sort=name&direction=asc&limit=20");
  });

  it("makes every sortable heading a link that asks for its own order", async () => {
    const rendered = await markup({ sort: "name", direction: "asc" });

    // The current column flips; a column that is not the current sort starts
    // ascending.
    expect(rendered).toContain("sort=name&amp;direction=desc");
    expect(rendered).toContain("sort=dateOfBirth&amp;direction=asc");
    expect(rendered).toContain("sort=age&amp;direction=asc");
    expect(rendered).toContain("sort=sex&amp;direction=asc");
    expect(rendered).toContain("sort=barangay&amp;direction=asc");
    expect(rendered).toContain("sort=status&amp;direction=asc");
    // §40's classification is not one of them: ordering by the group is
    // ordering by the age beside it (ADR-0020).
    expect(rendered).not.toContain("sort=classification");
  });

  it("resets the window when the order changes", async () => {
    const rendered = await markup({ sort: "name", limit: "20", offset: "100" });

    // Page six of one ordering is not page six of another.
    expect(rendered).toContain("sort=age&amp;direction=asc&amp;limit=20\"");
  });
});

describe("moving the window (§82)", () => {
  it("says how many rows matched, and how many of them are on this page", async () => {
    answeredWith([row(), SENIOR], { total: 137, limit: 20, offset: 20 });

    const rendered = await markup({ limit: "20", offset: "20" });

    expect(rendered).toContain("Showing 21–22 of 137 residents");
  });

  it("offers the next page as an address, and the previous one when there is one", async () => {
    answeredWith([row(), SENIOR], { total: 137, limit: 20, offset: 20 });

    const rendered = await markup({ limit: "20", offset: "20" });

    expect(rendered).toContain("Next");
    expect(rendered).toContain("offset=22");
    expect(rendered).toContain("Previous");
  });

  it("offers no next page at the end of the registry, and no previous at the start", async () => {
    answeredWith([row(), SENIOR], { total: 2 });

    const rendered = await markup();

    expect(rendered).not.toContain("Next");
    expect(rendered).not.toContain("Previous");
  });

  it("says so when there is nothing registered yet", async () => {
    answeredWith([], { total: 0 });

    const rendered = await markup();

    expect(rendered).toContain("No residents have been registered yet");
    expect(rendered).toContain("No residents");
  });

  it("offers the way back when the window is past the end, and states no range", async () => {
    // An old link or a hand-edited offset. The way out is an address, like
    // everything else on this page.
    answeredWith([], { total: 137, offset: 5000 });

    const rendered = await markup({ offset: "5000" });

    expect(rendered).toContain("There are no residents on this page");
    expect(rendered).toContain("Go to the first page");
    // And no range at all: a range computed from an empty page reads backwards
    // ("5001–5000 of 137"), which is the screen asserting something untrue
    // about a page nobody was served.
    expect(rendered).not.toContain("5001");
    expect(rendered).toContain("No residents on this page, of 137");
  });

  it("counts against the window the answer used, not the one the address asked for", async () => {
    // §82's ceiling is refused by the contract, so a caller asking for a
    // thousand rows is served the ordinary page — and the screen has to
    // describe the page that was served.
    answeredWith([row(), SENIOR], { total: 137, limit: 20, offset: 40 });

    const rendered = await markup({ limit: "5000", offset: "40" });

    expect(rendered).toContain("Showing 41–42 of 137 residents");
    // The next page is the served window's next page.
    expect(rendered).toContain("offset=42");
  });
});

describe("registering from the registry (§22.1, §63)", () => {
  it("offers it to a barangay employee", async () => {
    expect(await markup()).toContain("Register a resident");
  });

  it("does not offer it to a municipality-wide reader, whose every submission the route would refuse", async () => {
    // The permission is held — a municipal administrator holds every
    // organization permission — and the scope names no single barangay to file
    // in, so there is nothing to offer (CODING_STANDARDS 1.3).
    signedInWith([READ, CREATE, UPDATE], { kind: "MUNICIPALITY" });

    const rendered = await markup();

    expect(rendered).not.toContain("Register a resident");
    // They still read the registry, which is §78's "reads every barangay,
    // mutates none".
    expect(rendered).toContain("RES-000123");
  });
});

describe("when the read fails", () => {
  it("reports it rather than rendering an empty registry", async () => {
    api.read.mockResolvedValue({
      ok: false,
      error: {
        code: "INTERNAL_ERROR",
        message: "Something went wrong on our end.",
        correlationId: CORRELATION_ID,
      },
    });

    const rendered = await markup();

    expect(rendered).toContain("Something went wrong on our end.");
    expect(rendered).not.toContain("No residents have been registered yet");
  });
});
