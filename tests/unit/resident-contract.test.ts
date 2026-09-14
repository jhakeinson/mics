import { afterEach, describe, expect, it, vi } from "vitest";

import { residentPayload } from "@/app/api/residents/payload";
import { civilStatus, residentSex } from "@/db/schema";
import {
  archiveResidentInput,
  CIVIL_STATUSES,
  isResidentField,
  MAX_DELETION_REASON_LENGTH,
  registerResidentInput,
  RESIDENT_FIELDS,
  RESIDENT_NAME_FIELDS,
  RESIDENT_SEXES,
  updateResidentInput,
} from "@/modules/residents/contract";
import type { ResidentRecord } from "@/modules/residents/repository";

/**
 * The resident contracts and the payload, at the seam where all three are
 * pure (PRD §39, §85, CODING_STANDARDS 2.4, 8.1).
 *
 * The contract's most important property is negative — there is no field for a
 * municipality or a barangay — and it is asserted first, because it is the one
 * that would be silently lost by somebody adding a field "for convenience"
 * (§14, §22.1, CODING_STANDARDS 1.1). The route's own refusal of a
 * cross-barangay write is `tests/integration/resident-registration.test.ts`'s;
 * this is the structural half.
 *
 * #74's edit contract is the same object partialised, and the cases for it
 * below are deliberately narrow: everything the registration contract
 * enforces is enforced by construction, so re-asserting it would be testing
 * `.partial()`. What is tested is what partialising *changes* — what an
 * absent key means, what an empty patch does, and that the three immutable
 * columns are no more reachable than they were.
 */

/** The five §39 requires, and nothing else. */
const MINIMAL = {
  firstName: "Juan",
  lastName: "Dela Cruz",
  dateOfBirth: "1990-01-15",
  sex: "MALE",
  civilStatus: "SINGLE",
} as const;

describe("the registration contract", () => {
  it("has no field for a municipality or a barangay, however one is spelled", () => {
    // Not just "these keys are rejected" — zod strips unknown keys — but that
    // the *parsed* value carries nothing a repository could file a record
    // against another unit with.
    const parsed = registerResidentInput.parse({
      ...MINIMAL,
      municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000001",
      barangayId: "0192f0e1-4c2a-7f3b-8a11-000000000002",
      municipality_id: "spoofed",
      barangay: "San Isidro",
    });

    expect(Object.keys(parsed).sort()).not.toContain("municipalityId");
    expect(Object.keys(parsed).sort()).not.toContain("barangayId");
    expect(JSON.stringify(parsed)).not.toContain("spoofed");
    expect(JSON.stringify(parsed)).not.toContain("San Isidro");

    // And no form input exists for one either, so the browser cannot offer a
    // choice the contract has nowhere to put.
    expect(RESIDENT_FIELDS).not.toContain("municipalityId");
    expect(RESIDENT_FIELDS).not.toContain("barangayId");
  });

  it("accepts the five §39 requires and nothing more", () => {
    const parsed = registerResidentInput.parse(MINIMAL);

    expect(parsed).toMatchObject(MINIMAL);
  });

  it("refuses a missing or blank required field, naming it", () => {
    for (const field of ["firstName", "lastName", "dateOfBirth", "sex", "civilStatus"]) {
      const result = registerResidentInput.safeParse({
        ...MINIMAL,
        [field]: field === "sex" || field === "civilStatus" ? undefined : "   ",
      });

      expect(result.success, `${field} should be required`).toBe(false);
      expect(result.error?.issues[0]?.path[0]).toBe(field);
    }
  });

  it("refuses a value outside a declared set", () => {
    expect(registerResidentInput.safeParse({ ...MINIMAL, sex: "OTHER" }).success).toBe(false);
    expect(
      registerResidentInput.safeParse({ ...MINIMAL, civilStatus: "COHABITING" }).success,
    ).toBe(false);
  });

  it("refuses a date of birth that is not a day, is in the future, or is centuries ago", () => {
    // A day that does not exist. `new Date()` would roll this to 2 March; the
    // contract refuses it, because a resident born on 30 February was mistyped.
    expect(registerResidentInput.safeParse({ ...MINIMAL, dateOfBirth: "2025-02-30" }).success)
      .toBe(false);
    expect(registerResidentInput.safeParse({ ...MINIMAL, dateOfBirth: "15/01/1990" }).success)
      .toBe(false);
    expect(registerResidentInput.safeParse({ ...MINIMAL, dateOfBirth: "3000-01-01" }).success)
      .toBe(false);
    // The mistyped year this bound exists to catch (§40's classification is
    // derived from this column, so a 900-year-old resident is not harmless).
    expect(registerResidentInput.safeParse({ ...MINIMAL, dateOfBirth: "1092-01-01" }).success)
      .toBe(false);
  });

  it("accepts today as a date of birth, so a newborn can be registered", () => {
    const today = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Manila",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());

    expect(registerResidentInput.safeParse({ ...MINIMAL, dateOfBirth: today }).success).toBe(
      true,
    );
  });

  it("reads today on the Philippine calendar, not the server's", () => {
    // 01:00 on 2 January in Manila, which is still 1 January in UTC. A baby
    // born this morning is registered this morning, and a bound read in UTC
    // would refuse them as born in the future — the timezone dependence the
    // `date` column exists to avoid (§40).
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T17:00:00.000Z"));

    expect(
      registerResidentInput.safeParse({ ...MINIMAL, dateOfBirth: "2026-01-02" }).success,
    ).toBe(true);
    // And the day after that is still the future.
    expect(
      registerResidentInput.safeParse({ ...MINIMAL, dateOfBirth: "2026-01-03" }).success,
    ).toBe(false);
  });

  it("reads a cleared optional input as absent rather than as an empty value", () => {
    const parsed = registerResidentInput.parse({
      ...MINIMAL,
      middleName: "",
      suffix: "   ",
      citizenship: "",
      purokSitio: "",
      mobileNumber: "",
      email: "",
    });

    // `null` and not `""`, so the column has one spelling of "there is none"
    // — and so §51's search over `normalized_phone` has one too.
    expect(parsed.middleName).toBeNull();
    expect(parsed.suffix).toBeNull();
    expect(parsed.citizenship).toBeNull();
    expect(parsed.mobileNumber).toBeNull();
    expect(parsed.email).toBeNull();
  });

  it("does not tell a clerk their absent email is malformed", () => {
    expect(registerResidentInput.safeParse({ ...MINIMAL, email: "" }).success).toBe(true);
    expect(registerResidentInput.safeParse({ ...MINIMAL, email: "not-an-address" }).success)
      .toBe(false);
    expect(registerResidentInput.safeParse({ ...MINIMAL, email: " juan@example.com " }).success)
      .toBe(true);
  });

  it("accepts a mobile number however it is punctuated, and refuses one with no digits", () => {
    // Normalization is the repository's; refusing punctuation the system is
    // about to strip would be refusing a correct number.
    for (const value of ["+63 917 123 4567", "0917-123-4567", "(0917) 1234567"]) {
      expect(registerResidentInput.safeParse({ ...MINIMAL, mobileNumber: value }).success)
        .toBe(true);
    }

    expect(registerResidentInput.safeParse({ ...MINIMAL, mobileNumber: "none" }).success)
      .toBe(false);
  });

  it("recognises its own field names and no others", () => {
    // The server's `fieldErrors` arrive over HTTP, so a key from a newer
    // deployment must not become an input this build has no home for.
    expect(isResidentField("firstName")).toBe(true);
    expect(isResidentField("barangayId")).toBe(false);
    expect(isResidentField("residentCode")).toBe(false);
  });
});

describe("the edit contract, as the patch it is (#74)", () => {
  it("leaves a field the caller did not send out of the parsed patch", () => {
    const parsed = updateResidentInput.parse({ street: "Mabini Street" });

    // Not `{ street, firstName: undefined, … }`: the keys are absent, which
    // is what Drizzle reads as *not supplied* and therefore what makes the
    // untouched columns keep their values.
    expect(Object.keys(parsed)).toEqual(["street"]);
  });

  it("refuses an empty patch rather than describing an unchanged row", () => {
    const refused = updateResidentInput.safeParse({});

    expect(refused.success).toBe(false);
    // No field path: no input is to blame, so it reaches a caller as §85's
    // plain message rather than as a message against an input.
    expect(refused.error?.issues[0]?.path).toEqual([]);
  });

  it("refuses a body naming only the three columns it cannot change", () => {
    // zod strips them, so what is left is the empty patch — which is the
    // same refusal, and the reason `resident_code`, `municipality_id` and
    // `barangay_id` need no rule of their own anywhere downstream
    // (ADR-0003, §14, §22.1).
    const refused = updateResidentInput.safeParse({
      residentCode: "RES-000999",
      municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000001",
      barangayId: "0192f0e1-4c2a-7f3b-8a11-000000000002",
    });

    expect(refused.success).toBe(false);
  });

  it("strips them from a patch that does change something", () => {
    const parsed = updateResidentInput.parse({
      street: "Mabini Street",
      residentCode: "RES-000999",
      municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000001",
      barangayId: "0192f0e1-4c2a-7f3b-8a11-000000000002",
      status: "ARCHIVED",
    });

    expect(Object.keys(parsed)).toEqual(["street"]);
    expect(JSON.stringify(parsed)).not.toContain("RES-000999");
    // §47's archival is Phase 7's and is not something an edit does.
    expect(JSON.stringify(parsed)).not.toContain("ARCHIVED");
  });

  it("distinguishes clearing an optional detail from leaving it alone", () => {
    // Both spellings of "there is none" the browser can send, and both land
    // on the column's one spelling of it.
    expect(updateResidentInput.parse({ middleName: null })).toEqual({
      middleName: null,
    });
    expect(updateResidentInput.parse({ middleName: "" })).toEqual({
      middleName: null,
    });
    // Whereas not mentioning it is not a clear.
    expect(updateResidentInput.parse({ street: "Mabini Street" })).not.toHaveProperty(
      "middleName",
    );
  });

  it("holds a required field to the same rule registration holds it to", () => {
    // Optional to *send*, not optional to blank: §39 requires a last name of
    // every resident, and an edit is not a way around that.
    const refused = updateResidentInput.safeParse({ lastName: "  " });

    expect(refused.success).toBe(false);
    expect(refused.error?.issues[0]?.path).toEqual(["lastName"]);
    expect(refused.error?.issues[0]?.message).toBe(
      // Word for word the registration message, because it is the same
      // schema rather than a second one written to match.
      registerResidentInput.safeParse({ ...MINIMAL, lastName: "  " }).error?.issues[0]
        ?.message,
    );
  });

  it("refuses a corrected date of birth the registration would refuse", () => {
    expect(updateResidentInput.safeParse({ dateOfBirth: "2025-02-30" }).success).toBe(
      false,
    );
    expect(updateResidentInput.safeParse({ dateOfBirth: "3000-01-01" }).success).toBe(
      false,
    );
    expect(updateResidentInput.safeParse({ dateOfBirth: "1990-01-16" }).success).toBe(
      true,
    );
  });

  it("names the identity fields the normalized name is rebuilt from", () => {
    // The list the repository asks "did this patch touch the name" with. A
    // fifth part added to §39 and forgotten here would leave a resident
    // correct on their own page and unfindable by §51's search.
    expect([...RESIDENT_NAME_FIELDS]).toEqual([
      "firstName",
      "middleName",
      "lastName",
      "suffix",
    ]);
    for (const field of RESIDENT_NAME_FIELDS) {
      expect(RESIDENT_FIELDS).toContain(field);
    }
  });
});

const RECORD: ResidentRecord = {
  id: "0192f0e1-4c2a-7f3b-8a11-00000000000a",
  residentCode: "RES-000001",
  barangayId: "0192f0e1-4c2a-7f3b-8a11-00000000000b",
  barangayName: "San Isidro",
  firstName: "Juan",
  middleName: "Santos",
  lastName: "Dela Cruz",
  suffix: null,
  dateOfBirth: "1990-01-15",
  sex: "MALE",
  civilStatus: "SINGLE",
  citizenship: "Filipino",
  purokSitio: null,
  houseNumber: null,
  street: null,
  additionalAddress: null,
  mobileNumber: "09171234567",
  email: null,
  status: "ACTIVE",
  createdAt: new Date("2026-01-02T03:04:05.000Z"),
  updatedAt: new Date("2026-01-02T03:04:05.000Z"),
  /** §47's archival, absent: this record is in circulation (#97). */
  archived: null,
  /** §44's merge, absent: nothing has absorbed this record (#96). */
  mergedIntoId: null,
};

/**
 * §40's reading as the route derives it, so the payload cases below are about
 * the payload (#75). What the numbers should be is
 * `tests/unit/resident-classification.test.ts`'s subject; that this file has
 * to supply one at all is the point — `residentPayload` cannot invent a
 * classification, because the thresholds it would need are the
 * municipality's.
 */
const CLASSIFICATION = {
  age: 36,
  ageGroup: "ADULT",
  isMinor: false,
  isSenior: false,
  asOf: "2026-09-11",
} as const;

const visibility = (mobileNumberVisible: boolean) => ({
  mobileNumberVisible,
  classification: CLASSIFICATION,
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the resident payload (§51, §73)", () => {
  it("omits the mobile number entirely for a caller not permitted it", () => {
    const payload = residentPayload(RECORD, visibility(false));

    // Absent, not blanked. `null` would be the system asserting that this
    // resident has no number, which is a different and false statement.
    expect("mobileNumber" in payload).toBe(false);
    expect(JSON.stringify(payload)).not.toContain("09171234567");
  });

  it("carries it for a caller who is", () => {
    expect(residentPayload(RECORD, visibility(true))).toMatchObject({
      mobileNumber: "09171234567",
    });
  });

  it("keeps 'this resident gave no number' distinguishable from 'you may not know'", () => {
    const payload = residentPayload(
      { ...RECORD, mobileNumber: null },
      visibility(true),
    );

    expect("mobileNumber" in payload).toBe(true);
    expect(payload.mobileNumber).toBeNull();
  });

  it("never puts the tenant, or ADR-0007's machinery, on the wire", () => {
    const payload = residentPayload(RECORD, visibility(true));

    // No `municipalityId`: every record in a response belongs to the
    // hostname's tenant and echoing an id back would suggest a parameter had
    // named one (§14).
    expect(payload).not.toHaveProperty("municipalityId");
    // And no normalized columns, which are the shape of the matching rule
    // rather than facts about the resident (ADR-0007).
    expect(payload).not.toHaveProperty("normalizedName");
    expect(payload).not.toHaveProperty("normalizedPhone");
  });

  it("carries §47's archival as null for a record in circulation (#97)", () => {
    const payload = residentPayload(RECORD, visibility(true));

    // `null` and not an object of nulls, and present rather than omitted: it
    // is a fact about the record, unlike the withheld mobile number.
    expect("archived" in payload).toBe(true);
    expect(payload.archived).toBeNull();
  });

  it("serializes the archival's instant, and passes the reason and the archiver through", () => {
    const payload = residentPayload(
      {
        ...RECORD,
        status: "ARCHIVED",
        archived: {
          at: new Date("2026-03-04T05:06:07.000Z"),
          by: "user_2barangay_one_admin",
          reason: "Moved to Cebu City in March.",
        },
      },
      visibility(true),
    );

    expect(payload.archived).toEqual({
      at: "2026-03-04T05:06:07.000Z",
      by: "user_2barangay_one_admin",
      reason: "Moved to Cebu City in March.",
    });
  });

  it("serializes the timestamps, and leaves the birthday a calendar date", () => {
    const payload = residentPayload(RECORD, visibility(true));

    expect(payload.createdAt).toBe("2026-01-02T03:04:05.000Z");
    expect(payload.updatedAt).toBe("2026-01-02T03:04:05.000Z");
    // Not an instant: a birthday with a time on it would make "who turns 18
    // today" depend on the reader's timezone (§40).
    expect(payload.dateOfBirth).toBe("1990-01-15");
  });
});

/**
 * §47's archive contract, which is one field and one rule (#97).
 *
 * The rule is the whole value of a soft delete: a record archived with a blank
 * reason is a row nobody can later explain, which is the state §47 archives
 * *instead of* deleting to avoid. Tested here rather than only through the
 * route because the browser parses this same object before it sends anything,
 * so a regression would move the refusal from the textarea to a round trip
 * (§85, CODING_STANDARDS 1.6, 2.4).
 */
describe("§47's reason for archiving (#97)", () => {
  it("accepts a reason and trims it, as every other free-text detail is trimmed", () => {
    const parsed = archiveResidentInput.parse({ reason: "  Moved to Cebu.  " });

    expect(parsed.reason).toBe("Moved to Cebu.");
  });

  const blank: [string, unknown][] = [
    ["an empty string", ""],
    ["whitespace only", "   \n\t "],
    ["a missing key", undefined],
    ["null", null],
    ["a number", 4],
  ];

  it.each(blank)("refuses %s, and blames the field", (_label, reason) => {
    const result = archiveResidentInput.safeParse(
      reason === undefined ? {} : { reason },
    );

    expect(result.success).toBe(false);
    // The field is named, which is what makes the refusal a correction a clerk
    // can act on rather than a generic 400: `fieldMessages` puts it on the
    // textarea and the route's log records it as an invalid path (§85).
    expect(result.error?.issues.map((issue) => issue.path[0])).toEqual(["reason"]);
  });

  it("bounds the reason, so a pasted case file is refused rather than stored", () => {
    const tooLong = "x".repeat(MAX_DELETION_REASON_LENGTH + 1);

    expect(archiveResidentInput.safeParse({ reason: tooLong }).success).toBe(false);
    expect(
      archiveResidentInput.safeParse({ reason: "x".repeat(MAX_DELETION_REASON_LENGTH) })
        .success,
    ).toBe(true);
  });

  it("has no field for anything but the reason", () => {
    const parsed = archiveResidentInput.parse({
      reason: "Moved away",
      // Stripped, like the three the edit contract strips: the record is named
      // by the path and its municipality and barangay are not a caller's to
      // supply (§14, §22.1, CODING_STANDARDS 1.1).
      municipalityId: "0192f0e1-4c2a-7f3b-8a11-00000000000c",
      status: "MERGED",
      deletedAt: "2026-01-01T00:00:00.000Z",
    });

    expect(Object.keys(parsed)).toEqual(["reason"]);
  });
});

/**
 * §39's two value sets are declared twice — once as the column's `pgEnum` and
 * once as the contract's tuple — and nothing but this pins them equal (#119).
 *
 * The duplication is deliberate and worth keeping: the contract must not import
 * `@/db/schema`, because it is read by `"use client"` forms and would drag the
 * driver into the browser bundle (CODING_STANDARDS 6.6). What the duplication
 * costs is a guarantee several docstrings claim: §48's dashboard folds its
 * `GROUP BY` onto the *column's* values while the widget, the labels and the
 * addresses all walk the *contract's* tuple, and "a value §39 adds is a compile
 * error at every reader" is only true while the two agree.
 *
 * They do not fail to compile when they disagree, which is the point of testing
 * it. A value added to the column and not to the tuple makes the endpoint's
 * record a *superset* of the widget's, which is assignable — so the chart
 * silently draws one bar fewer, at the exact spot three files promise it cannot
 * (`src/modules/dashboard/repository.ts`, `src/app/dashboard/distributions.tsx`).
 *
 * Order and all: the tuple is what the form offers and the chart reads down, so
 * a value reordered in one and not the other is a screen that disagrees with
 * itself.
 */
describe("§39's value sets are one set, declared in two places (#119)", () => {
  it("declares the same sexes as the column", () => {
    expect(RESIDENT_SEXES).toEqual(residentSex.enumValues);
  });

  it("declares the same civil statuses as the column", () => {
    expect(CIVIL_STATUSES).toEqual(civilStatus.enumValues);
  });
});
