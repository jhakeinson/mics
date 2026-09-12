import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ResidentPayload } from "@/app/api/residents/payload";
import type { ApiResult } from "@/lib/api/result";
import type { MaybeScope } from "@/lib/auth/scope";
import type { FeatureFlagEvaluation } from "@/modules/feature-flags";
import type { SessionResolution } from "@/modules/auth";
import { RESIDENT_REGISTRY_FLAG } from "@/modules/residents/capability";

/**
 * Tickets #73 and #74's three screens (PRD §38, §39, §33, §63, §85): the
 * registration form, the resident's own page, and the form a correction is
 * made on.
 *
 * What the acceptance criteria name of the browser half. A municipality
 * without the capability has neither page. The form offers no barangay and no
 * municipality, because there is nothing to offer. The resident's page shows
 * what was entered and the code the system allocated — and the mobile number
 * only when the payload carried one, which is the route's decision and not
 * this page's.
 *
 * Every route refuses every caller independently
 * (`tests/integration/resident-registration.test.ts`,
 * CODING_STANDARDS 1.6). Nothing here is about enforcement.
 */

const session = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<SessionResolution>>(),
}));

const flags = vi.hoisted(() => ({
  available: vi.fn<() => Promise<FeatureFlagEvaluation | null>>(),
}));

const api = vi.hoisted(() => ({
  /**
   * The path is passed through, because the record's page makes two reads
   * since ticket 105 — the record and its history — and a test about one of
   * them has to answer the other (`historyOf` below).
   */
  read: vi.fn<(path: string) => Promise<ApiResult<unknown>>>(),
}));

const gateCalls = vi.hoisted(() => [] as unknown[]);
const reads = vi.hoisted(() => [] as { path: string; init: unknown }[]);

vi.mock("@/modules/auth", () => ({ resolveRequestContext: () => session.resolve() }));

vi.mock("@/modules/feature-flags", () => ({
  availableFeature: (...args: unknown[]) => {
    // The key the pages gate on travels through the call, so a page gating on
    // a different capability than the endpoint would fail here.
    gateCalls.push(args[1]);

    return flags.available();
  },
}));

vi.mock("@/lib/api/server-fetch", () => ({
  serverApiFetch: (path: string, init: unknown) => {
    reads.push({ path, init });

    return api.read(path);
  },
}));

/**
 * `notFound()` throws in Next and unwinds the render. Replaced with a throw of
 * our own so a page that reached it is distinguishable from a page that
 * returned markup.
 */
const NOT_FOUND = "NEXT_NOT_FOUND";

/**
 * `redirect()` throws in Next too, and a test has to be able to tell where it
 * was sent (#96): the resident's page redirects to the survivor when the route
 * answered with a different record than the id asked about.
 */
const REDIRECTED = "NEXT_REDIRECT";

vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error(NOT_FOUND);
  },
  redirect: (destination: string) => {
    throw new Error(`${REDIRECTED}:${destination}`);
  },
  useRouter: () => ({ push: () => {} }),
}));

const RegisterResidentPage = (await import("@/app/residents/new/page")).default;
const ResidentPage = (await import("@/app/residents/[id]/page")).default;
const EditResidentPage = (await import("@/app/residents/[id]/edit/page")).default;

const SAN_ROQUE_ID = "0192f0e1-4c2a-7f3b-8a11-000000000001";
const RESIDENT_ID = "0192f0e1-4c2a-7f3b-8a11-0000000000a1";
const BARANGAY_ID = "0192f0e1-4c2a-7f3b-8a11-0000000000b1";
const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";

const READ = "org:resident:read";
const CREATE = "org:resident:create";
const UPDATE = "org:resident:update";
const ARCHIVE = "org:resident:archive";
const RESTORE = "org:resident:restore";

const BARANGAY_SCOPE: MaybeScope = { kind: "BARANGAY", barangayId: BARANGAY_ID };

/** A payload as the route builds it for a caller entitled to the number. */
const RESIDENT: ResidentPayload = {
  id: RESIDENT_ID,
  residentCode: "RES-000123",
  barangayId: BARANGAY_ID,
  barangayName: "San Isidro",
  firstName: "Juan",
  middleName: "Santos",
  lastName: "Dela Cruz",
  suffix: "Jr.",
  dateOfBirth: "1990-01-15",
  sex: "MALE",
  civilStatus: "SINGLE",
  citizenship: "Filipino",
  purokSitio: "Purok 3",
  houseNumber: "12-A",
  street: "Rizal Street",
  additionalAddress: null,
  mobileNumber: "0917 123 4567",
  email: "juan@example.com",
  status: "ACTIVE",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  /** §47's archival, absent: this is a resident in circulation (#97). */
  archived: null,
  /**
   * §40's reading, as the route derived it for the day of the request (#75).
   * A fixture and not a computation: the page renders what it was served, and
   * the arithmetic is `tests/unit/resident-classification.test.ts`'s.
   */
  classification: {
    age: 36,
    ageGroup: "ADULT",
    isMinor: false,
    isSenior: false,
    asOf: "2026-01-01",
  },
};

/**
 * The same record as a caller without `org:resident:update` is served it: the
 * key is *absent*, which is what the route builds and what the page has to
 * tell apart from a `null` (§51, §73).
 */
const WITHOUT_MOBILE: ResidentPayload = Object.fromEntries(
  Object.entries(RESIDENT).filter(([field]) => field !== "mobileNumber"),
) as ResidentPayload;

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

const registrationMarkup = async () =>
  renderToStaticMarkup((await RegisterResidentPage()) as ReactElement);

/**
 * The record's page, rendered.
 *
 * `searchParams` is passed because §46's history keeps its window there
 * (CODING_STANDARDS 6.5; ticket 105) — empty unless a test is about the
 * window. Next always supplies it; a fixture that omitted it would be testing
 * a shape the framework does not produce.
 */
const residentMarkup = async (query: Record<string, string | string[]> = {}) =>
  renderToStaticMarkup(
    (await ResidentPage({
      params: Promise.resolve({ id: RESIDENT_ID }),
      searchParams: Promise.resolve(query),
    } as never)) as ReactElement,
  );

const editMarkup = async () =>
  renderToStaticMarkup(
    (await EditResidentPage({
      params: Promise.resolve({ id: RESIDENT_ID }),
    } as never)) as ReactElement,
  );

beforeEach(() => {
  vi.clearAllMocks();
  gateCalls.length = 0;
  reads.length = 0;

  signedInWith([READ, CREATE, UPDATE]);
  capability(true);
  api.read.mockResolvedValue({ ok: true, data: RESIDENT });
});

describe("a municipality without the resident registry (§33, ADR-0013)", () => {
  it("has no registration page", async () => {
    capability(false);

    await expect(registrationMarkup()).rejects.toThrow(NOT_FOUND);
    // The gate ran before anything else, and on the module's own key.
    expect(gateCalls).toEqual([RESIDENT_REGISTRY_FLAG]);
  });

  it("has no resident page either, and reads nothing to decide that", async () => {
    capability(false);

    await expect(residentMarkup()).rejects.toThrow(NOT_FOUND);
    // Not even a read attempted: the surface is absent, so there is nothing to
    // fetch and nothing for a caller to learn from a timing difference.
    expect(reads).toEqual([]);
  });

  it("has no edit page, and no link to one (#74)", async () => {
    capability(false);

    await expect(editMarkup()).rejects.toThrow(NOT_FOUND);
    expect(reads).toEqual([]);
  });

  it("answers the platform's own hostname the same way", async () => {
    // A signed-in visitor where there is no tenant (§20.2) must not learn
    // anything about a municipality from which page they were served (§15).
    signedInWith([READ, CREATE, UPDATE], BARANGAY_SCOPE, null);

    await expect(registrationMarkup()).rejects.toThrow(NOT_FOUND);
    await expect(residentMarkup()).rejects.toThrow(NOT_FOUND);
    await expect(editMarkup()).rejects.toThrow(NOT_FOUND);
  });
});

describe("the registration form (§39, §45)", () => {
  it("asks for §39's fields, in §39's groups", async () => {
    const rendered = await registrationMarkup();

    expect(rendered).toContain("Register a resident");
    for (const label of [
      "First name",
      "Middle name",
      "Last name",
      "Suffix",
      "Date of birth",
      "Sex",
      "Civil status",
      "Citizenship",
      "Purok / Sitio",
      "House number",
      "Street",
      "Mobile number",
      "Email",
    ]) {
      expect(rendered, `${label} should be on the form`).toContain(label);
    }
  });

  it("offers no barangay and no municipality to choose", async () => {
    const rendered = await registrationMarkup();

    // Not a disabled input either: the contract has no field for one, so
    // there is nothing to render — which is what makes filing a record
    // against the wrong unit impossible rather than merely discouraged
    // (§14, §22.1, CODING_STANDARDS 1.1).
    expect(rendered).not.toContain('name="barangayId"');
    expect(rendered).not.toContain('name="municipalityId"');
    expect(rendered).not.toContain(SAN_ROQUE_ID);
    expect(rendered).not.toContain(BARANGAY_ID);
    // And says so, so a clerk is not left looking for the field.
    expect(rendered).toMatch(/filed in your own barangay/i);
  });

  it("is not shown to somebody who cannot submit it (§63, CODING_STANDARDS 1.6)", async () => {
    // A municipal administrator: every §21.3 grant, and a municipality-wide
    // scope that names no barangay to file a record in.
    signedInWith([READ, CREATE, UPDATE], { kind: "MUNICIPALITY" });

    const rendered = await registrationMarkup();

    expect(rendered).toContain("This page is not available");
    expect(rendered).not.toContain("Register resident");
  });

  it("is not shown to a barangay role with no barangay assigned yet (§56.1)", async () => {
    signedInWith([READ, CREATE, UPDATE], null);

    expect(await registrationMarkup()).toContain("This page is not available");
  });

  it("is not shown to somebody holding no create grant", async () => {
    signedInWith([READ]);

    expect(await registrationMarkup()).toContain("This page is not available");
  });
});

describe("the resident's own page (§39, §43)", () => {
  it("shows what was entered, and the code the system allocated", async () => {
    const rendered = await residentMarkup();

    expect(rendered).toContain("Juan Santos Dela Cruz Jr.");
    // ADR-0003's readable identifier, which is the point of the page for
    // anybody holding a piece of paper.
    expect(rendered).toContain("RES-000123");
    expect(rendered).toContain("San Isidro");
    expect(rendered).toContain("1990-01-15");
    expect(rendered).toContain("Purok 3");
    expect(rendered).toContain("Rizal Street");
    // The column's vocabulary is not what a person reads.
    expect(rendered).toContain("Single");
    expect(rendered).not.toContain("MALE");
  });

  it("shows §40's age, age group and minor/senior reading (#75)", async () => {
    const rendered = await residentMarkup();

    expect(rendered).toContain("Age");
    expect(rendered).toContain("36 years");
    expect(rendered).toContain("Age group");
    expect(rendered).toContain("Adult");
    // The two statuses are stated either way. A badge shown only when true
    // would leave "not a senior citizen" indistinguishable from "the page did
    // not answer", and it is the negative a clerk refusing a discount needs.
    expect(rendered).toContain("Minor");
    expect(rendered).toContain("Senior citizen");
    // And the day it was derived on: §40's claim is "correct on the day it is
    // read", and an age without that day asks to be believed rather than
    // checked — by a person holding a week-old printout, among others.
    expect(rendered).toContain("derived on 2026-01-01");
  });

  it("renders the reading it was served rather than deriving one (#75)", async () => {
    // The thresholds are the municipality's and live in the database, so a
    // page that worked out an age from the date of birth would be §40
    // implemented a second time in the one place that cannot see them. Served
    // a classification that disagrees with the date of birth, the page shows
    // the classification — which is what proves it is not computing.
    api.read.mockResolvedValue({
      ok: true,
      data: {
        ...RESIDENT,
        classification: {
          age: 12,
          ageGroup: "MINOR",
          isMinor: true,
          isSenior: false,
          asOf: "2026-01-01",
        },
      },
    });

    const rendered = await residentMarkup();

    expect(rendered).toContain("12 years");
    expect(rendered).toContain("1990-01-15");
    expect(rendered).not.toContain("36 years");
  });

  it("never renders ADR-0007's normalized form of the name", async () => {
    const rendered = await residentMarkup();

    expect(rendered).not.toContain("cruz dela");
  });

  it("reads the record with no municipality named in the path", async () => {
    await residentMarkup();

    expect(reads).toHaveLength(1);
    expect(reads[0]?.path).toBe(`/api/residents/${RESIDENT_ID}`);
    expect(reads[0]?.path).not.toContain(SAN_ROQUE_ID);
  });

  it("re-reads rather than serving an entry the capability's state has outlived", async () => {
    await residentMarkup();

    expect(reads[0]?.init).toMatchObject({ cache: "no-store", tags: ["residents"] });
  });

  it("shows the number when the payload carried one, and nothing when it did not", async () => {
    expect(await residentMarkup()).toContain("0917 123 4567");

    api.read.mockResolvedValue({ ok: true, data: WITHOUT_MOBILE });

    const withheld = await residentMarkup();

    // The row is not rendered at all — there is nothing on the page to
    // reveal, because the field never left the server (§51, §73).
    expect(withheld).not.toContain("0917 123 4567");
    expect(withheld).not.toContain("Mobile number");
    // The rest of the record is unchanged.
    expect(withheld).toContain("RES-000123");
    expect(withheld).toContain("juan@example.com");
  });

  it("distinguishes 'this resident gave no number' from 'you may not know'", async () => {
    api.read.mockResolvedValue({
      ok: true,
      data: { ...RESIDENT, mobileNumber: null },
    });

    const rendered = await residentMarkup();

    // The row is there, and empty: the system is saying there is no number
    // rather than declining to say.
    expect(rendered).toContain("Mobile number");
    expect(rendered).toContain("—");
  });

  it("answers 404 for an id the route refused, whatever it refused it for (§79)", async () => {
    api.read.mockResolvedValue({
      ok: false,
      error: {
        code: "NOT_FOUND",
        message: "We couldn't find that, or you don't have access to it.",
        correlationId: CORRELATION_ID,
      },
    });

    // An unknown id, another municipality's id and a barangay out of scope are
    // one answer at the route and one page here.
    await expect(residentMarkup()).rejects.toThrow(NOT_FOUND);
  });

  it("shows §85's message rather than a record when the read fails for another reason", async () => {
    api.read.mockResolvedValue({
      ok: false,
      error: {
        code: "INTERNAL_ERROR",
        message: "Something went wrong on our end. Please try again.",
        correlationId: CORRELATION_ID,
      },
    });

    const rendered = await residentMarkup();

    expect(rendered).toContain("Something went wrong on our end. Please try again.");
    expect(rendered).toContain(CORRELATION_ID);
    expect(rendered).not.toContain("RES-000123");
  });

  it("is not shown to somebody holding no read grant", async () => {
    signedInWith([]);

    const rendered = await residentMarkup();

    expect(rendered).toContain("This page is not available");
    expect(reads).toEqual([]);
  });
});

describe("a merged-away record's id (§44, §53; ADR-0006; #96)", () => {
  it("redirects to the record that absorbed it", async () => {
    /*
      The route answers a merged id with the *survivor*, so an answer whose id
      is not the id in the address is this page having been reached by a record
      that was absorbed into another — an old resident code on a form, or a
      bookmark from before the consolidation. ADR-0006's promise is that such
      an id keeps resolving to the person it was always about.
    */
    const survivorId = "0192f0e1-4c2a-7f3b-8a11-0000000000a9";

    api.read.mockResolvedValue({ ok: true, data: { ...RESIDENT, id: survivorId } });

    await expect(residentMarkup()).rejects.toThrow(
      `${REDIRECTED}:/residents/${survivorId}`,
    );
    // The id in the address is what was asked for; the redirect is the page
    // acting on the answer rather than on a second lookup of its own.
    expect(reads[0]?.path).toBe(`/api/residents/${RESIDENT_ID}`);
  });

  it("renders in place when the answer is the record that was asked for", async () => {
    // The ordinary case, asserted beside it so the comparison cannot become a
    // redirect that fires on every page.
    expect(await residentMarkup()).toContain("RES-000123");
  });
});

describe("finding the way back (#77)", () => {
  it("links the resident's page to the registry it was reached from", async () => {
    const rendered = await residentMarkup();

    expect(rendered).toContain('href="/residents"');
    expect(rendered).toContain("All residents");
  });
});

describe("the edit surface (§39, §46, §63; #74)", () => {
  it("is offered on the resident's page to somebody who may correct it", async () => {
    const rendered = await residentMarkup();

    expect(rendered).toContain("Edit resident");
    expect(rendered).toContain(`/residents/${RESIDENT_ID}/edit`);
  });

  it("is absent — not disabled — for somebody who may not (§78)", async () => {
    // §78's municipal employee: reads every barangay, mutates none.
    signedInWith([READ], { kind: "MUNICIPALITY" });

    const rendered = await residentMarkup();

    // A greyed-out button says a capability is being withheld; editing is
    // simply not this role's job, and the record still reads in full.
    expect(rendered).not.toContain("Edit resident");
    expect(rendered).not.toContain(`/residents/${RESIDENT_ID}/edit`);
    expect(rendered).toContain("RES-000123");
  });

  it("is offered to a municipal administrator, whose scope is the municipality", async () => {
    // Unlike registration, an edit has no barangay to choose — the record
    // names one already — so a municipality-wide scope is not a refusal here
    // and the page must not hide a form the route would accept (§22.1).
    signedInWith([READ, CREATE, UPDATE], { kind: "MUNICIPALITY" });

    expect(await residentMarkup()).toContain("Edit resident");
  });

  it("asks for §39's fields, filled in with the record", async () => {
    const rendered = await editMarkup();

    expect(rendered).toContain("Edit resident");
    for (const label of [
      "First name",
      "Middle name",
      "Last name",
      "Suffix",
      "Date of birth",
      "Citizenship",
      "Purok / Sitio",
      "Mobile number",
      "Email",
    ]) {
      expect(rendered, `${label} should be on the form`).toContain(label);
    }

    // Filled in, which is what makes it an edit rather than a re-registration.
    expect(rendered).toContain('value="Juan"');
    expect(rendered).toContain('value="Dela Cruz"');
    expect(rendered).toContain('value="1990-01-15"');
    expect(rendered).toContain('value="0917 123 4567"');
  });

  it("offers no input for the code, the barangay or the municipality", async () => {
    const rendered = await editMarkup();

    // Not disabled inputs: the contract has no key for any of the three, so
    // the groups the form iterates cannot produce one (ADR-0003, §14, §22.1).
    expect(rendered).not.toContain('name="residentCode"');
    expect(rendered).not.toContain('name="barangayId"');
    expect(rendered).not.toContain('name="municipalityId"');
    expect(rendered).not.toContain(BARANGAY_ID);
    expect(rendered).not.toContain(SAN_ROQUE_ID);
    // The code is shown as the immutable fact it is, and said to be one.
    expect(rendered).toContain("RES-000123");
    expect(rendered).toMatch(/Neither changes/i);
  });

  it("is not shown to somebody holding no update grant", async () => {
    signedInWith([READ]);

    const rendered = await editMarkup();

    expect(rendered).toContain("This page is not available");
    // And nothing is read for them either.
    expect(reads).toEqual([]);
  });

  it("is not shown to a barangay role with no barangay assigned yet (§56.1)", async () => {
    signedInWith([READ, CREATE, UPDATE], null);

    expect(await editMarkup()).toContain("This page is not available");
  });

  it("answers 404 for an id the route refused, whatever it refused it for (§79)", async () => {
    api.read.mockResolvedValue({
      ok: false,
      error: {
        code: "NOT_FOUND",
        message: "We couldn't find that, or you don't have access to it.",
        correlationId: CORRELATION_ID,
      },
    });

    await expect(editMarkup()).rejects.toThrow(NOT_FOUND);
  });

  it("re-reads rather than serving an entry a colleague's save has replaced", async () => {
    await editMarkup();

    expect(reads).toHaveLength(1);
    expect(reads[0]?.path).toBe(`/api/residents/${RESIDENT_ID}`);
    expect(reads[0]?.init).toMatchObject({ cache: "no-store", tags: ["residents"] });
  });

  it("never renders ADR-0007's normalized form of the name into an input", async () => {
    expect(await editMarkup()).not.toContain("cruz dela");
  });
});

/**
 * §47's archived record on screen (#97) — the half of the ticket that is a
 * render rather than a route.
 *
 * The page is the payload rendered, so every case below is a different payload
 * and nothing here decides anything: which of §47's two actions is offered is
 * the record's own state, and whether the caller is offered either at all is
 * `../access.ts`'s answer, taken from the route's own authorizers. The routes
 * refuse every caller independently
 * (`tests/integration/resident-archival.test.ts`,
 * CODING_STANDARDS 1.6) — none of this is enforcement.
 */
const ARCHIVED: ResidentPayload = {
  ...RESIDENT,
  status: "ARCHIVED",
  archived: {
    at: "2026-03-04T05:06:07.000Z",
    by: "user_2barangay_one_admin",
    reason: "Moved to Cebu City in March.",
  },
};

describe("an archived record's page (§47, §63; #97)", () => {
  it("says that it is archived, by whom, when and why", async () => {
    api.read.mockResolvedValue({ ok: true, data: ARCHIVED });

    const rendered = await residentMarkup();

    expect(rendered).toContain("This record is archived");
    expect(rendered).toContain("Moved to Cebu City in March.");
    // The Clerk id §56's roster prints, because §16.2's mirror holds no name.
    expect(rendered).toContain("user_2barangay_one_admin");
    // And the record still reads in full: an archive removes a resident from
    // circulation, not their details from the page.
    expect(rendered).toContain("RES-000123");
  });

  it("offers no edit surface, whatever the caller holds", async () => {
    api.read.mockResolvedValue({ ok: true, data: ARCHIVED });
    // Every grant there is, including the one the edit needs.
    signedInWith([READ, CREATE, UPDATE, ARCHIVE, RESTORE]);

    const rendered = await residentMarkup();

    // Not hidden by permission but by the record's state: the route refuses
    // the patch on it, so a link here would be a link to a form every save is
    // refused on (§47).
    expect(rendered).not.toContain("Edit resident");
    expect(rendered).not.toContain(`/residents/${RESIDENT_ID}/edit`);
  });

  it("offers restore to somebody the route would accept, and no archive form", async () => {
    api.read.mockResolvedValue({ ok: true, data: ARCHIVED });
    signedInWith([READ, ARCHIVE, RESTORE]);

    const rendered = await residentMarkup();

    expect(rendered).toContain("Restore record");
    // The pair is the record's state and never the caller's: an archived
    // record is not also archivable.
    expect(rendered).not.toContain("Archive record");
  });

  it("offers no restore to somebody without §21.3's own key for it", async () => {
    api.read.mockResolvedValue({ ok: true, data: ARCHIVED });
    // A barangay employee: reads and corrects, and holds neither lifecycle
    // permission (`src/lib/authorization/role-matrix.ts`).
    signedInWith([READ, CREATE, UPDATE]);

    const rendered = await residentMarkup();

    expect(rendered).not.toContain("Restore record");
    // Absent rather than disabled, and the record still reads: nothing is
    // being withheld from them, archiving is simply not their job (§78).
    expect(rendered).toContain("This record is archived");
    expect(rendered).toContain("RES-000123");
  });

  it("has no edit page: the form is refused rather than offered", async () => {
    api.read.mockResolvedValue({ ok: true, data: ARCHIVED });
    signedInWith([READ, CREATE, UPDATE]);

    const rendered = await editMarkup();

    // Not a 404 — the reader can read the record — and not a form either.
    expect(rendered).toContain("This record is archived");
    expect(rendered).not.toContain("First name");
  });
});

describe("§47's archive surface on a record in circulation (#97)", () => {
  it("is offered to somebody holding org:resident:archive, with the reason required", async () => {
    signedInWith([READ, CREATE, UPDATE, ARCHIVE, RESTORE]);

    const rendered = await residentMarkup();

    expect(rendered).toContain("Archive record");
    expect(rendered).toContain("Reason for archiving");
    // Said before the refusal rather than only after it: the reason is the
    // whole value of a soft delete (§47).
    expect(rendered).toContain("Required.");
    // And no restore, because there is nothing to restore.
    expect(rendered).not.toContain("Restore record");
  });

  it("is absent for a barangay employee, who holds neither key (§21.3)", async () => {
    signedInWith([READ, CREATE, UPDATE]);

    const rendered = await residentMarkup();

    expect(rendered).not.toContain("Archive record");
    expect(rendered).not.toContain("Reason for archiving");
    // The edit they *do* hold is still offered, so this is the archive being
    // withheld rather than the page failing.
    expect(rendered).toContain("Edit resident");
  });
});

/**
 * §46's change history on the record's own page (ticket 105).
 *
 * What the browser half of the ticket asks for, and only that: whether the
 * section is offered, what it is read with, and which record it is read about.
 * Its *contents* are `tests/unit/resident-history-section.test.tsx`, and the
 * endpoint refuses every caller independently
 * (`tests/integration/resident-history.test.ts`, CODING_STANDARDS 1.6).
 */
const AUDIT = "org:audit:read";

const HISTORY_ENTRY = {
  id: "0192f0e1-4c2a-7f3b-8a11-0000000000e1",
  entityType: "resident",
  entityId: RESIDENT_ID,
  action: "resident.updated",
  actor: { kind: "USER", clerkUserId: "user_2clerk", status: "ACTIVE" },
  actorRole: "org:barangay_admin",
  barangayId: BARANGAY_ID,
  correlationId: CORRELATION_ID,
  createdAt: "2026-02-02T03:04:05.000Z",
  changes: {
    hasPrevious: true,
    fields: [
      {
        field: "dateOfBirth",
        label: "Date of birth",
        previous: { kind: "TEXT", text: "15 January 1990" },
        next: { kind: "TEXT", text: "16 January 1990" },
      },
    ],
  },
};

/**
 * The two reads the page makes, answered by path.
 *
 * `total` is the whole history and not this page of it, which is what the
 * pagination is rendered from — a fixture that conflated them would let a
 * broken window pass.
 */
function historyOf(
  entries: readonly unknown[],
  page: { total?: number; limit?: number; offset?: number } = {},
): void {
  api.read.mockImplementation(async (path: string) =>
    path.includes("/history")
      ? {
          ok: true,
          data: {
            entries,
            total: page.total ?? entries.length,
            limit: page.limit ?? 20,
            offset: page.offset ?? 0,
          },
        }
      : { ok: true, data: RESIDENT },
  );
}

describe("§46's change history on the record's page (ticket 105)", () => {
  it("is offered to a reader holding org:audit:read, and read as them", async () => {
    signedInWith([READ, AUDIT]);
    historyOf([HISTORY_ENTRY]);

    const rendered = await residentMarkup();

    expect(rendered).toContain("Change history");
    expect(rendered).toContain("Date of birth");

    const history = reads.find((read) => read.path.includes("/history"));

    expect(history?.path).toBe(`/api/residents/${RESIDENT_ID}/history?offset=0`);
    // No municipality anywhere in it: the tenant is the hostname's (§14,
    // CODING_STANDARDS 1.1).
    expect(history?.path).not.toContain(SAN_ROQUE_ID);
    // An entry is written in the same transaction as the mutation, so a
    // correction made a moment ago has to be in the list the corrector comes
    // back to (ADR-0004).
    expect(history?.init).toMatchObject({ cache: "no-store", tags: ["residents"] });
  });

  it("is absent for a barangay employee, who holds no audit grant (§21.3)", async () => {
    signedInWith([READ, CREATE, UPDATE]);
    historyOf([HISTORY_ENTRY]);

    const rendered = await residentMarkup();

    // Absent rather than empty: no heading, and nothing read to fill one.
    expect(rendered).not.toContain("Change history");
    expect(reads.some((read) => read.path.includes("/history"))).toBe(false);
    // The record itself still renders, so this is the section being withheld
    // rather than the page failing.
    expect(rendered).toContain("RES-000123");
  });

  it("is absent for an audit reader with no scope (§22.1, CODING_STANDARDS 1.4)", async () => {
    signedInWith([READ, AUDIT], null);
    historyOf([HISTORY_ENTRY]);

    // A barangay role with no barangay assigned reaches no rows, and the
    // page's own refusal comes first.
    expect(await residentMarkup()).toContain("This page is not available");
  });

  it("carries the window from the address (CODING_STANDARDS 6.5)", async () => {
    signedInWith([READ, AUDIT]);
    historyOf([HISTORY_ENTRY], { total: 60, offset: 40 });

    await residentMarkup({ historyOffset: "40" });

    expect(reads.find((read) => read.path.includes("/history"))?.path).toBe(
      `/api/residents/${RESIDENT_ID}/history?offset=40`,
    );
  });

  it.each([
    ["not a number", "banana"],
    ["negative", "-10"],
    ["repeated", ["10", "20"]],
  ])("falls back to the first page on a %s window", async (_why, raw) => {
    signedInWith([READ, AUDIT]);
    historyOf([HISTORY_ENTRY]);

    await residentMarkup({ historyOffset: raw });

    expect(reads.find((read) => read.path.includes("/history"))?.path).toBe(
      `/api/residents/${RESIDENT_ID}/history?offset=0`,
    );
  });

  it("is read about the survivor when the id was merged away (ADR-0006)", async () => {
    const survivorId = "0192f0e1-4c2a-7f3b-8a11-0000000000c1";

    signedInWith([READ, AUDIT]);
    api.read.mockImplementation(async (path: string) =>
      path.includes("/history")
        ? { ok: true, data: { entries: [], total: 0, limit: 20, offset: 0 } }
        : { ok: true, data: { ...RESIDENT, id: survivorId } },
    );

    // The page redirects rather than rendering, so the history is never read
    // for a record the browser is leaving.
    await expect(residentMarkup()).rejects.toThrow(
      `${REDIRECTED}:/residents/${survivorId}`,
    );
    expect(reads.some((read) => read.path.includes("/history"))).toBe(false);
  });

  it("reports a failed history where the history would be, and keeps the record", async () => {
    signedInWith([READ, AUDIT]);
    api.read.mockImplementation(async (path: string) =>
      path.includes("/history")
        ? {
            ok: false,
            error: {
              code: "INTERNAL_ERROR",
              message: "Something went wrong.",
              correlationId: CORRELATION_ID,
            },
          }
        : { ok: true, data: RESIDENT },
    );

    const rendered = await residentMarkup();

    expect(rendered).toContain("Something went wrong.");
    // The details are what the reader came for; a supplementary section
    // failing must not take them with it.
    expect(rendered).toContain("RES-000123");
  });
});
