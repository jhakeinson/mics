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
const scopeKey = vi.hoisted(() => ({ value: "scopekey0000000000000000000000ab" as string | null }));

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
  /**
   * ADR-0004's key, which §54's export control mints so a browser can follow
   * its link (#128). A fixed string: what the tests below assert is that the
   * parameter is *there* and that nothing else joins it, not what it hashes to
   * — `tests/unit/scope-key.test.ts` owns the hash.
   */
  currentScopeKey: () => Promise.resolve(scopeKey.value),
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
/** §21.3's export grant — the municipal roles hold it and neither barangay
 * role does (#128). */
const EXPORT = "org:report:export";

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
  page: {
    total?: number;
    limit?: number;
    offset?: number;
    /** §52's barangay filter's options, as the route answers them: the
     * municipality's barangays for a municipality-wide reader and nothing at
     * all for a barangay one (#79). */
    barangays?: { id: string; name: string }[];
  } = {},
): void {
  api.read.mockResolvedValue({
    ok: true,
    data: {
      residents: [...residents],
      total: page.total ?? residents.length,
      limit: page.limit ?? 20,
      offset: page.offset ?? 0,
      barangays: page.barangays ?? [],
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
  scopeKey.value = "scopekey0000000000000000000000ab";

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

describe("§51's search box, and the address it puts a term in (#78)", () => {
  it("offers one box for everything §51 lists", async () => {
    const rendered = await markup();

    // One input and not a field per key: the person at the counter types what
    // the resident said and the server decides what it was.
    expect(rendered).toContain('name="q"');
    expect(rendered).toContain(
      "Resident code, name, date of birth, address or mobile number",
    );
    // A `GET` form to this same route, so the term lands in the address like
    // the sort and the window (CODING_STANDARDS 6.5).
    expect(rendered).toContain('action="/residents"');
    // The label is bound to the input, and the submit button is named — the
    // two handles `tests/e2e/resident-registration.spec.ts` drives this box
    // by. Pinned here because that suite skips without a Clerk fixture user,
    // so a rename would otherwise break a journey nothing runs
    // (CODING_STANDARDS 8.5).
    expect(rendered).toContain('for="resident-search"');
    expect(rendered).toContain("Search the registry");
    expect(rendered).toContain('type="submit"');
  });

  it("does not offer a mobile number to a caller who may not search one", async () => {
    // §78's municipal employee: reads every barangay, holds no
    // `org:resident:update`, and is not invited to type a number the query
    // would refuse (§51's "where permitted").
    signedInWith([READ], { kind: "MUNICIPALITY" });

    const rendered = await markup();

    expect(rendered).toContain("Resident code, name, date of birth or address");
    expect(rendered).not.toContain("or mobile number");
  });

  it("carries the sort and the window through the form, so searching does not reset them", async () => {
    // A `GET` submission replaces the query string, so anything not in the
    // form is lost. `offset` is deliberately not there — page three of the
    // registry is not page three of a search.
    const rendered = await markup({
      sort: "age",
      direction: "desc",
      limit: "50",
      offset: "100",
    });

    expect(rendered).toContain('name="sort" value="age"');
    expect(rendered).toContain('name="direction" value="desc"');
    expect(rendered).toContain('name="limit" value="50"');
    expect(rendered).not.toContain('name="offset"');
  });

  it("passes the term on to the API and shows it back in the box", async () => {
    await markup({ q: "Peña", sort: "age", direction: "desc", limit: "50" });

    expect(reads).toHaveLength(1);
    expect(reads[0]!.path).toBe(
      "/api/residents?q=Pe%C3%B1a&sort=age&direction=desc&limit=50",
    );
    // Seeded from the address, so a reader who followed a shared link can see
    // what was searched and edit it rather than guess.
    expect(await markup({ q: "Peña" })).toContain('value="Peña"');
  });

  it("offers a way back to the whole registry, and only when there is one", async () => {
    expect(await markup({ q: "cruz" })).toContain("Clear");
    expect(await markup()).not.toContain("Clear");
  });

  it("silences the sort links rather than removing them", async () => {
    const rendered = await markup({ q: "cruz", sort: "name" });

    // Still headings, in the same place, no longer links: a search orders by
    // relevance, so a sort link would offer something the query ignores and
    // an arrow would claim an order the rows are not in. Removing them would
    // move every column under the reader's eye.
    for (const heading of [
      "Name",
      "Date of birth",
      "Age",
      "Sex",
      "Barangay",
      "Status",
    ]) {
      expect(rendered, heading).toContain(heading);
    }

    expect(rendered).not.toContain("sort=dateOfBirth");
    expect(rendered).not.toContain("sort=age&amp;direction");
    expect(rendered).not.toContain("↑");
    expect(rendered).not.toContain("↓");
    // And says why, rather than reading as broken.
    expect(rendered).toContain("Ordered by how closely each resident matches");
  });

  it("restores the sort links the moment the term is gone", async () => {
    const rendered = await markup({ sort: "name", direction: "asc" });

    expect(rendered).toContain("sort=dateOfBirth&amp;direction=asc");
    expect(rendered).toContain("↑");
  });

  it("tells a search that matched nobody apart from an empty registry", async () => {
    answeredWith([], { total: 0 });

    const searched = await markup({ q: "Nonexistent" });

    // Two different nothings: one is a term to correct, the other is
    // something to do something about.
    expect(searched).toContain("No residents match");
    expect(searched).toContain("Nonexistent");
    expect(searched).toContain("Clear the search");
    expect(searched).not.toContain("No residents have been registered yet");

    expect(await markup()).toContain("No residents have been registered yet");
  });

  it("keeps the box on the page when the read failed", async () => {
    // A search that errored has to be editable, not stranded behind an alert.
    api.read.mockResolvedValue({
      ok: false,
      error: {
        code: "INTERNAL_ERROR",
        message: "Something went wrong on our end.",
        correlationId: CORRELATION_ID,
      },
    });

    const rendered = await markup({ q: "cruz" });

    expect(rendered).toContain("Something went wrong on our end.");
    expect(rendered).toContain('name="q"');
  });

  it("counts the search's own total, so paging over a search behaves", async () => {
    // The total the route reports is the total the *search* matched — the
    // count shares the search's predicate — so the range and the next link
    // describe the narrowed set (§82).
    answeredWith([row(), SENIOR], { total: 37, limit: 20, offset: 20 });

    const rendered = await markup({ q: "cruz", limit: "20", offset: "20" });

    expect(rendered).toContain("Showing 21–22 of 37 residents");
    expect(rendered).toContain("q=cruz");
    expect(rendered).toContain("offset=22");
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

/**
 * §52's filter controls, and the two things about them only a render shows
 * (PRD §52, §61; #79): who is offered the barangay selector, and that every
 * filter in the address travels on to the API rather than being applied here.
 *
 * What the filters *do* to a row set is
 * `tests/integration/resident-list.test.ts`'s, against real SQL. In
 * particular that a barangay user's rows stay their barangay's is a property
 * of the query and not of this render, so it is asserted there.
 */
describe("§52's filters (#79)", () => {
  const POBLACION = "0192f0e1-4c2a-7f3b-8a11-0000000000b2";

  /** A municipality-wide reader, whom §52's barangay filter is for. */
  function asMunicipalReader(barangays = [{ id: POBLACION, name: "Poblacion" }]): void {
    signedInWith([READ], { kind: "MUNICIPALITY" });
    answeredWith([row(), SENIOR], { barangays });
  }

  it("offers every filter §52 names", async () => {
    asMunicipalReader();

    const rendered = await markup();

    for (const label of [
      "Barangay",
      "Age group",
      "Sex",
      "Civil status",
      "Record",
      "Registered between",
      "Updated between",
    ]) {
      expect(rendered, `${label} should be a filter`).toContain(label);
    }
  });

  it("offers the barangay selector to a municipality-wide reader", async () => {
    asMunicipalReader([
      { id: BARANGAY_ID, name: "San Isidro" },
      { id: POBLACION, name: "Poblacion" },
    ]);

    const rendered = await markup();

    // The control, not its options: Radix renders the list in a portal when
    // the trigger is opened, so what it *offers* is the browser suite's to
    // check. That the options are this municipality's barangays and no
    // other's is the route's answer, and
    // `tests/integration/resident-list.test.ts` asserts it there.
    expect(rendered).toContain('id="filter-barangay"');
    expect(rendered).toContain("Barangay</label>");
  });


  it("offers a barangay actor no selector at all (§52, §61)", async () => {
    // Every row they can reach is in their barangay already, so the control
    // would hold one legal value and change nothing. Absent rather than
    // disabled — and the route's answer carries no roster for them either.
    const rendered = await markup();

    expect(rendered).not.toContain("filter-barangay");
    expect(rendered).not.toContain("Barangay</label>");
    // The rest of §52 is still theirs: they narrow within their own barangay.
    expect(rendered).toContain("Age group");
  });

  it("passes every filter on to the API rather than narrowing anything itself", async () => {
    asMunicipalReader();

    await markup({
      barangayId: POBLACION,
      ageGroup: "SENIOR",
      sex: "FEMALE",
      civilStatus: "WIDOWED",
      registeredFrom: "2026-01-01",
      registeredTo: "2026-03-31",
      updatedFrom: "2026-02-01",
      updatedTo: "2026-02-28",
      status: "ACTIVE",
      sort: "dateOfBirth",
      direction: "desc",
      offset: "40",
    });

    const [read] = reads;

    expect(read?.path).toContain(`barangayId=${POBLACION}`);
    expect(read?.path).toContain("ageGroup=SENIOR");
    expect(read?.path).toContain("sex=FEMALE");
    expect(read?.path).toContain("civilStatus=WIDOWED");
    expect(read?.path).toContain("registeredFrom=2026-01-01");
    expect(read?.path).toContain("registeredTo=2026-03-31");
    expect(read?.path).toContain("updatedFrom=2026-02-01");
    expect(read?.path).toContain("updatedTo=2026-02-28");
    expect(read?.path).toContain("status=ACTIVE");
    // And the sort and the window with them, which is what makes a filtered,
    // sorted, paged address reload identically.
    expect(read?.path).toContain("sort=dateOfBirth");
    expect(read?.path).toContain("direction=desc");
    expect(read?.path).toContain("offset=40");
  });

  it("carries the filters through §51's search form, so searching does not widen them", async () => {
    asMunicipalReader();

    const rendered = await markup({ barangayId: POBLACION, ageGroup: "SENIOR" });

    // A `GET` form replaces the query string, so a filter that is not a hidden
    // input is a filter a search silently drops (#78, #79).
    expect(rendered).toContain(`name="barangayId" value="${POBLACION}"`);
    expect(rendered).toContain('name="ageGroup" value="SENIOR"');
  });

  it("offers a way back to the unfiltered registry, and only when there is one", async () => {
    asMunicipalReader();

    expect(await markup({ ageGroup: "MINOR" })).toContain("Clear filters");
    // Nothing to clear on a bare page, and a search term is not a filter.
    expect(await markup()).not.toContain("Clear filters");
    expect(await markup({ q: "pena" })).not.toContain("Clear filters");
  });

  it("tells filters that matched nobody apart from an empty registry", async () => {
    signedInWith([READ], { kind: "MUNICIPALITY" });
    answeredWith([], { total: 0 });

    const filtered = await markup({ ageGroup: "SENIOR" });

    expect(filtered).toContain("No residents match these filters");
    // The way out is an address, like everything else on this screen — and it
    // drops the filters without dropping the sort.
    expect(filtered).toContain("Clear the filters");
    expect(filtered).not.toContain("No residents have been registered yet");

    expect(await markup()).toContain("No residents have been registered yet");
  });

  it("keeps the filters on the page when the read failed", async () => {
    signedInWith([READ], { kind: "MUNICIPALITY" });
    api.read.mockResolvedValue({
      ok: false,
      error: {
        code: "INTERNAL_ERROR",
        message: "boom",
        correlationId: CORRELATION_ID,
      },
    });

    const rendered = await markup({ ageGroup: "SENIOR" });

    // A filter narrowed too far is one of the things that makes a page not
    // worth looking at, so the control that undoes it survives the alert.
    expect(rendered).toContain("Age group");
    expect(rendered).toContain("Clear filters");
  });
});

/**
 * §50's column visibility, at the one seam a render can speak to: **it is not
 * in the address** (§50.1, CODING_STANDARDS 6.5; #79).
 *
 * The menu's contents are Radix's and are not in the DOM until it is opened,
 * so what it offers and what hiding a column does are the browser suite's
 * (`tests/e2e/resident-registration.spec.ts`). What belongs here is the
 * separation: the server renders every column, whatever the address says, and
 * nothing about columns reaches the API.
 */
describe("§47's archived records, which §52's status filter makes reachable (#79, #97)", () => {
  /**
   * **This assertion was inverted by #97, deliberately** (CODING_STANDARDS
   * 8.5).
   *
   * Until Phase 7 it read `not.toContain` and pinned #79's recorded decision:
   * `findResident` excluded the soft-deleted, so `/residents/<id>` answered an
   * archived resident with §85's `NOT_FOUND`, and a linked name would have been
   * a table of names that all led to a 404. #97 is the ticket that closes that
   * asymmetry — the record's own page now opens to exactly the readers who
   * could already list it, so a row this table shows is a row whose page this
   * caller can read, and the link is the correct rendering rather than a
   * relaxation of the old one. The decision is argued at `findResident` and in
   * `ResidentTable`'s own comment.
   */
  it("links an archived resident to the record, which #97 gave it a page for", async () => {
    const archived = row({ status: "ARCHIVED" });

    answeredWith([archived]);

    const rendered = await markup({ status: "ARCHIVED" });

    expect(rendered).toContain("Juan Santos Dela Cruz Jr.");
    expect(rendered).toContain("Archived");
    expect(rendered).toContain(`href="/residents/${archived.id}"`);
  });

  it("still links an active resident, which is every row of the ordinary registry", async () => {
    expect(await markup()).toContain(`href="/residents/${row().id}"`);
  });
});

describe("§50's column visibility (#79)", () => {
  it("offers the control above the table", async () => {
    expect(await markup()).toContain("Columns");
  });

  it("renders every column server-side, and asks the API for nothing about them", async () => {
    // A hand-edited address that tries to hide a column: it is not a parameter,
    // so the server renders the full table and the read carries nothing.
    const rendered = await markup({ columns: "name", hiddenColumns: "age,sex" });

    for (const heading of ["Date of birth", "Age", "Sex", "Barangay", "Classification"]) {
      expect(rendered, heading).toContain(heading);
    }

    expect(reads[0]?.path).not.toContain("column");
    expect(reads[0]?.path).not.toContain("hidden");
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

/**
 * §54's export control (#128).
 *
 * What a render can speak to, and it is most of the ticket's browser half: who
 * is offered the control, what address it carries, and — the criterion that
 * needs saying out loud — that **nothing about which columns the reader has
 * hidden is in it**. The file the link produces is the integration suite's
 * subject; the route refuses every caller independently either way (§63,
 * CODING_STANDARDS 1.6).
 */
describe("§54's export control (#128)", () => {
  const EXPORT_PATH = "/api/residents/export";

  /** The control's address, or null when it was not rendered at all. */
  function exportHref(rendered: string): URL | null {
    const match = /href="(\/api\/residents\/export[^"]*)"/.exec(rendered);

    return match === null
      ? null
      : new URL(match[1]!.replaceAll("&amp;", "&"), "http://sanroque.localhost");
  }

  it("offers it to a municipal employee, who holds the grant", async () => {
    signedInWith([READ, EXPORT], { kind: "MUNICIPALITY" });

    expect(await markup()).toContain("Export CSV");
  });

  it("does not offer it to a barangay employee, whom §21.3 does not grant it", async () => {
    // The default fixture: `org:resident:read`, `create` and `update`, and no
    // `org:report:export` — which is the matrix, not a rule invented here. The
    // route refuses them independently (CODING_STANDARDS 1.6); hiding the
    // control is the courtesy that stops an Export button always answering 403.
    const rendered = await markup();

    expect(rendered).not.toContain("Export CSV");
    expect(exportHref(rendered)).toBeNull();
  });

  it("does not offer it to somebody holding the grant with no barangay assigned yet", async () => {
    // CODING_STANDARDS 1.3: the permission without a scope reaches no rows, and
    // `requireResidentExporter` refuses it — so the control would be a download
    // that always fails (§56.1).
    signedInWith([READ, EXPORT], null);

    expect(await markup()).not.toContain("Export CSV");
  });

  it("carries the reader's filters, term and order, so the file is what is on screen", async () => {
    signedInWith([READ, EXPORT], { kind: "MUNICIPALITY" });

    const href = exportHref(
      await markup({ q: "pena", ageGroup: "SENIOR", sex: "FEMALE", sort: "age", direction: "desc" }),
    );

    expect(href?.pathname).toBe(EXPORT_PATH);
    expect(Object.fromEntries(href!.searchParams)).toMatchObject({
      q: "pena",
      ageGroup: "SENIOR",
      sex: "FEMALE",
      sort: "age",
      direction: "desc",
    });
  });

  it("carries ADR-0004's scope key, without which the route refuses the read", async () => {
    signedInWith([READ, EXPORT], { kind: "MUNICIPALITY" });

    expect(exportHref(await markup())?.searchParams.get("scopeKey")).toBe(
      "scopekey0000000000000000000000ab",
    );
  });

  it("renders nothing when the request resolved to no key to mint", async () => {
    signedInWith([READ, EXPORT], { kind: "MUNICIPALITY" });
    scopeKey.value = null;

    expect(await markup()).not.toContain("Export CSV");
  });

  /**
   * §50.1's own division, asserted at the seam: *"column visibility is client
   * state and may stay in the browser; the row set must not."*
   *
   * A hand-edited address naming columns is not a parameter of anything — the
   * contract does not name one, so zod strips it — and the control's href is
   * built from the parsed query. So there is no shape of request in which a
   * column choice reaches the export, and the file's columns are §21.3's
   * (`tests/unit/resident-export-columns.test.ts`).
   */
  it("carries nothing about which columns the reader has hidden", async () => {
    signedInWith([READ, EXPORT], { kind: "MUNICIPALITY" });

    const href = exportHref(
      await markup({ columns: "name", hiddenColumns: "age,sex", visibleColumns: "name" }),
    );
    const address = href!.toString();

    expect(address).not.toContain("column");
    expect(address).not.toContain("hidden");
    expect(address).not.toContain("visible");
  });
});
