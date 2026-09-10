import { afterEach, describe, expect, it, vi } from "vitest";

import { residentPayload } from "@/app/api/residents/payload";
import {
  isResidentField,
  registerResidentInput,
  RESIDENT_FIELDS,
} from "@/modules/residents/contract";
import type { ResidentRecord } from "@/modules/residents/repository";

/**
 * The registration contract and the payload, at the seam where both are pure
 * (PRD §39, §85, CODING_STANDARDS 2.4, 8.1).
 *
 * The contract's most important property is negative — there is no field for a
 * municipality or a barangay — and it is asserted first, because it is the one
 * that would be silently lost by somebody adding a field "for convenience"
 * (§14, §22.1, CODING_STANDARDS 1.1). The route's own refusal of a
 * cross-barangay write is `tests/integration/resident-registration.test.ts`'s;
 * this is the structural half.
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

  it("serializes the timestamps, and leaves the birthday a calendar date", () => {
    const payload = residentPayload(RECORD, visibility(true));

    expect(payload.createdAt).toBe("2026-01-02T03:04:05.000Z");
    expect(payload.updatedAt).toBe("2026-01-02T03:04:05.000Z");
    // Not an instant: a birthday with a time on it would make "who turns 18
    // today" depend on the reader's timezone (§40).
    expect(payload.dateOfBirth).toBe("1990-01-15");
  });
});
