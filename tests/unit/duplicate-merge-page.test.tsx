import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DuplicateMergePayload } from "@/app/api/duplicates/merge-payload";
import type { DuplicateQueuePayload } from "@/app/api/duplicates/payload";
import type { ApiResult } from "@/lib/api/result";
import type { MaybeScope } from "@/lib/auth/scope";
import type { FeatureFlagEvaluation } from "@/modules/feature-flags";
import type { SessionResolution } from "@/modules/auth";
import { DUPLICATE_DETECTION_FLAG } from "@/modules/duplicates/capability";

/**
 * Ticket #96's two screens (PRD §33, §44, §53, §63): the list of
 * consolidations still to do, and the comparison one is made on.
 *
 * **The read's address is the point of this file**, and it is a property no
 * integration test can see: those import the route handlers and call them
 * directly, so a page that fetched the wrong path — its own address rather
 * than the API's, which is one prefix apart — would pass every one of them and
 * fail only in a browser. Here the fetch is a spy, so what the page asked for
 * is an assertion.
 *
 * What the acceptance criteria name of the browser half is here too: a
 * municipality without the capability has neither screen, a caller who may not
 * merge is told so rather than shown one, and **nothing is preselected** on
 * the comparison — no survivor and no field — because a default is the system
 * guessing at a choice only a person can make (ADR-0006).
 *
 * Every route refuses every caller independently
 * (`tests/integration/duplicate-merge.test.ts`, CODING_STANDARDS 1.6).
 * Nothing here is about enforcement.
 */

const session = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<SessionResolution>>(),
}));

const flags = vi.hoisted(() => ({
  available: vi.fn<() => Promise<FeatureFlagEvaluation | null>>(),
}));

const api = vi.hoisted(() => ({
  read: vi.fn<() => Promise<ApiResult<unknown>>>(),
}));

const gateCalls = vi.hoisted(() => [] as unknown[]);
const reads = vi.hoisted(() => [] as { path: string; init: unknown }[]);

vi.mock("@/modules/auth", () => ({ resolveRequestContext: () => session.resolve() }));

vi.mock("@/modules/feature-flags", () => ({
  availableFeature: (...args: unknown[]) => {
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

/** `notFound()` throws in Next and unwinds the render; a throw of our own is
 * distinguishable from a page that returned markup. */
const NOT_FOUND = "NEXT_NOT_FOUND";

vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error(NOT_FOUND);
  },
  useRouter: () => ({ push: () => {}, refresh: () => {} }),
}));

const DuplicateMergesPage = (await import("@/app/duplicates/merges/page")).default;
const DuplicateMergePage = (await import("@/app/duplicates/[id]/merge/page")).default;

const SAN_ROQUE_ID = "0192f0e1-4c2a-7f3b-8a11-000000000001";
const BARANGAY_ID = "0192f0e1-4c2a-7f3b-8a11-0000000000b1";
const CANDIDATE_ID = "0192f0e1-4c2a-7f3b-8a11-0000000000c1";
const SURVIVOR_ID = "0192f0e1-4c2a-7f3b-8a11-0000000000a1";
const ABSORBED_ID = "0192f0e1-4c2a-7f3b-8a11-0000000000a2";
const CORRELATION_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3339";

const DUPLICATE_READ = "org:duplicate:read";
const DUPLICATE_REVIEW = "org:duplicate:review";
const DUPLICATE_MERGE = "org:duplicate:merge";
/** §51's contact grant, which `requireDuplicateMerger` requires beside the
 * merge (§73). */
const RESIDENT_UPDATE = "org:resident:update";

const MERGER = [DUPLICATE_READ, DUPLICATE_REVIEW, DUPLICATE_MERGE, RESIDENT_UPDATE];
const REVIEWER = [DUPLICATE_READ, DUPLICATE_REVIEW, RESIDENT_UPDATE];

const BARANGAY_SCOPE: MaybeScope = { kind: "BARANGAY", barangayId: BARANGAY_ID };

/** Two records of one person, disagreeing about the surname and agreeing about
 * the rest — §53's own case. */
const MERGE: DuplicateMergePayload = {
  id: CANDIDATE_ID,
  score: 85,
  threshold: 70,
  signals: [{ signal: "NAME_EXACT", contribution: 45 }],
  detectedAt: "2026-01-02T03:04:05.000Z",
  residentA: {
    id: SURVIVOR_ID,
    residentCode: "RES-000123",
    barangayId: BARANGAY_ID,
    barangayName: "San Isidro",
    values: {
      firstName: "Ana",
      middleName: null,
      lastName: "Dela Cruz",
      suffix: null,
      dateOfBirth: "1990-01-15",
      sex: "FEMALE",
      civilStatus: "SINGLE",
      citizenship: "Filipino",
      purokSitio: null,
      houseNumber: null,
      street: null,
      additionalAddress: null,
      mobileNumber: null,
      email: null,
    },
  },
  residentB: {
    id: ABSORBED_ID,
    residentCode: "RES-000456",
    barangayId: BARANGAY_ID,
    barangayName: "San Isidro",
    values: {
      firstName: "Ana",
      middleName: null,
      lastName: "dela Cruz",
      suffix: null,
      dateOfBirth: "1990-01-15",
      sex: "FEMALE",
      civilStatus: "SINGLE",
      citizenship: "Filipino",
      purokSitio: null,
      houseNumber: null,
      street: "Rizal Street",
      additionalAddress: null,
      mobileNumber: null,
      email: null,
    },
  },
};

const OUTSTANDING: DuplicateQueuePayload = {
  candidates: [
    {
      id: CANDIDATE_ID,
      score: 85,
      threshold: 70,
      signals: [{ signal: "NAME_EXACT", contribution: 45 }],
      detectedAt: "2026-01-02T03:04:05.000Z",
      residentA: {
        id: SURVIVOR_ID,
        residentCode: "RES-000123",
        firstName: "Ana",
        middleName: null,
        lastName: "Dela Cruz",
        suffix: null,
        dateOfBirth: "1990-01-15",
        barangayId: BARANGAY_ID,
        barangayName: "San Isidro",
      },
      residentB: {
        id: ABSORBED_ID,
        residentCode: "RES-000456",
        firstName: "Ana",
        middleName: null,
        lastName: "dela Cruz",
        suffix: null,
        dateOfBirth: "1990-01-15",
        barangayId: BARANGAY_ID,
        barangayName: "San Isidro",
      },
    },
  ],
  total: 1,
  limit: 20,
  offset: 0,
};

function signedInWith(
  permissions: readonly string[],
  municipalityId: string | null = SAN_ROQUE_ID,
): void {
  session.resolve.mockResolvedValue({
    kind: "RESOLVED",
    context: {
      municipalityId,
      clerkUserId: "user_2clerk",
      organizationId: "org_2sanroque",
      actorId: null,
      actorRole: "org:barangay_admin",
      permissions,
      scope: BARANGAY_SCOPE,
      correlationId: CORRELATION_ID,
      ipAddress: null,
      userAgent: null,
    },
  });
}

function capability(available: boolean): void {
  flags.available.mockResolvedValue(
    available
      ? { key: DUPLICATE_DETECTION_FLAG, enabled: true, config: null }
      : null,
  );
}

const mergesMarkup = async () =>
  renderToStaticMarkup(
    (await DuplicateMergesPage({ searchParams: Promise.resolve({}) } as never)) as ReactElement,
  );

const mergeMarkup = async () =>
  renderToStaticMarkup(
    (await DuplicateMergePage({
      params: Promise.resolve({ id: CANDIDATE_ID }),
    } as never)) as ReactElement,
  );

beforeEach(() => {
  vi.clearAllMocks();
  gateCalls.length = 0;
  reads.length = 0;

  signedInWith(MERGER);
  capability(true);
});

describe("the screens read the API and not themselves", () => {
  it("reads the outstanding merges route, not the page's own address", async () => {
    api.read.mockResolvedValue({ ok: true, data: OUTSTANDING });

    await mergesMarkup();

    expect(reads).toHaveLength(1);
    /*
      The whole reason this file exists. `/duplicates/merges` is this page's
      address and `/api/duplicates/merges` is the route behind it; a page that
      fetched the first would re-enter itself, and every integration test would
      still pass because they call the handler directly.
    */
    expect(reads[0]?.path).toMatch(/^\/api\/duplicates\/merges/);
    // Uncached, because ADR-0004's key does not cover the capability's state.
    expect(reads[0]?.init).toMatchObject({ cache: "no-store" });
  });

  it("reads the candidate's own merge route", async () => {
    api.read.mockResolvedValue({ ok: true, data: MERGE });

    await mergeMarkup();

    expect(reads).toHaveLength(1);
    expect(reads[0]?.path).toBe(`/api/duplicates/${CANDIDATE_ID}/merge`);
    // No municipality anywhere in the address: the tenant is the hostname's
    // (§14, CODING_STANDARDS 1.1).
    expect(reads[0]?.path).not.toContain(SAN_ROQUE_ID);
  });
});

describe("a municipality without duplicate_detection (§33, ADR-0013)", () => {
  it("has neither screen, and reads nothing to decide it", async () => {
    capability(false);

    await expect(mergesMarkup()).rejects.toThrow(NOT_FOUND);
    await expect(mergeMarkup()).rejects.toThrow(NOT_FOUND);
    expect(reads).toEqual([]);
    // The gate ran first, and on the module's own key.
    expect(gateCalls).toEqual([DUPLICATE_DETECTION_FLAG, DUPLICATE_DETECTION_FLAG]);
  });

  it("answers the platform's own hostname the same way (§15, §20.2)", async () => {
    signedInWith(MERGER, null);

    await expect(mergesMarkup()).rejects.toThrow(NOT_FOUND);
    await expect(mergeMarkup()).rejects.toThrow(NOT_FOUND);
    expect(reads).toEqual([]);
  });
});

describe("a caller who may review but not merge (§21.3, §63)", () => {
  it("is told so rather than shown either screen, and nothing is read", async () => {
    signedInWith(REVIEWER);

    expect(await mergesMarkup()).toContain("cannot merge");
    expect(await mergeMarkup()).toContain("cannot merge");
    expect(reads).toEqual([]);
  });

  it("is refused equally without §51's contact grant (§73)", async () => {
    // §21.3 gives both to the same roles, so this is a session the matrix does
    // not declare — and the screen agrees with the route about it rather than
    // offering a comparison the route would refuse.
    signedInWith([DUPLICATE_READ, DUPLICATE_REVIEW, DUPLICATE_MERGE]);

    expect(await mergesMarkup()).toContain("cannot merge");
    expect(reads).toEqual([]);
  });
});

describe("the comparison (§53, ADR-0006)", () => {
  beforeEach(() => {
    api.read.mockResolvedValue({ ok: true, data: MERGE });
  });

  it("shows both records' codes, which is what choosing a survivor chooses", async () => {
    const markup = await mergeMarkup();

    expect(markup).toContain("RES-000123");
    expect(markup).toContain("RES-000456");
  });

  it("preselects no survivor and no field", async () => {
    const markup = await mergeMarkup();

    /*
      The ticket's argument, as an assertion: a default would be the system
      guessing at which resident code is on the forms, and a guess accepted by
      a tired administrator is indistinguishable from a choice.

      Asserted on `data-checked`, which every choice carries and which the
      label's own styling reads: React omits the `checked` attribute entirely
      when a radio is unchecked, so searching for its absence would pass
      against markup that contained no radios at all.
    */
    expect(markup).toContain('data-checked="false"');
    expect(markup).not.toContain('data-checked="true"');
  });

  it("offers a choice for the contested field and none for the agreed ones", async () => {
    const markup = await mergeMarkup();

    // `lastName` differs, so both spellings are offered.
    expect(markup).toContain("Dela Cruz");
    expect(markup).toContain("dela Cruz");
    // `dateOfBirth` agrees, so it is printed once rather than asked about.
    expect(markup.match(/1990-01-15/g)).toHaveLength(1);
  });

  it("says what a merge does to the record that is not kept", async () => {
    // ADR-0006's decision is the thing an administrator cannot see from the
    // button, and "the other record is deleted" is what they will assume.
    expect(await mergeMarkup()).toContain("nothing is deleted");
  });

  it("answers a refused read as a page that does not exist", async () => {
    api.read.mockResolvedValue({
      ok: false,
      error: {
        code: "NOT_FOUND",
        message: "Not found",
        correlationId: CORRELATION_ID,
      },
    });

    await expect(mergeMarkup()).rejects.toThrow(NOT_FOUND);
  });
});
