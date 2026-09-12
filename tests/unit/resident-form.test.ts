import { describe, expect, it } from "vitest";

import type { ResidentPayload } from "@/app/api/residents/payload";
import {
  EMPTY_RESIDENT_VALUES,
  changedResidentFields,
  fieldMessages,
  formLevelMessage,
  residentFormValues,
  submittedValues,
} from "@/app/residents/resident-form";
import {
  registerResidentInput,
  updateResidentInput,
  RESIDENT_FIELDS,
} from "@/modules/residents/contract";

/**
 * The browser's half of #74's "an edit is a patch", at the seam where it is
 * pure (PRD §39, §85, CODING_STANDARDS 8.1).
 *
 * These four functions decide what leaves the browser, and the acceptance
 * criterion lives in one of them: `changedResidentFields` is why a field the
 * clerk did not touch is not in the request, and therefore why the column
 * keeps its value. A regression that resent the whole form would still round
 * trip, still save, and still render — the route would accept it — so nothing
 * about the rendered page or the route's own suite would notice. This is what
 * notices.
 *
 * The parses below go through the real contracts rather than a stub, because
 * the other half of the claim is that the browser refuses exactly what the
 * route refuses (§63, CODING_STANDARDS 1.6).
 */

const RESIDENT: ResidentPayload = {
  id: "0192f0e1-4c2a-7f3b-8a11-0000000000a1",
  residentCode: "RES-000123",
  barangayId: "0192f0e1-4c2a-7f3b-8a11-0000000000b1",
  barangayName: "San Isidro",
  firstName: "Juan",
  middleName: "Santos",
  lastName: "Dela Cruz",
  suffix: null,
  dateOfBirth: "1990-01-15",
  sex: "MALE",
  civilStatus: "SINGLE",
  citizenship: "Filipino",
  purokSitio: "Purok 3",
  houseNumber: null,
  street: "Rizal Street",
  additionalAddress: null,
  mobileNumber: "0917 123 4567",
  email: null,
  status: "ACTIVE",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  /** §47's archival, absent — and deliberately not one of the form's fields:
   * `ResidentFormValues` is keyed by `ResidentField`, so there is nowhere for
   * it to go and no patch that could reach it (#97). */
  archived: null,
  classification: {
    age: 36,
    ageGroup: "ADULT",
    isMinor: false,
    isSenior: false,
    asOf: "2026-01-01",
  },
};

describe("a record as the edit form holds it (#74)", () => {
  it("fills every one of §39's inputs, and only those", () => {
    const values = residentFormValues(RESIDENT);

    expect(Object.keys(values).sort()).toEqual([...RESIDENT_FIELDS].sort());
  });

  it("shows an absent detail as an empty input rather than as 'null'", () => {
    const values = residentFormValues(RESIDENT);

    // The literal string "null" in a text box is the classic version of this
    // bug, and it would be saved back as the resident's suffix.
    expect(values.suffix).toBe("");
    expect(values.houseNumber).toBe("");
    expect(values.firstName).toBe("Juan");
    expect(values.mobileNumber).toBe("0917 123 4567");
  });

  it("survives a payload with no mobile number key at all (§51, §73)", () => {
    // A caller without `org:resident:update` is served a record with no such
    // field. They cannot reach this form — the same grant gates both — so
    // this is the case that should not arise, spelled as an empty input
    // rather than as `undefined` reaching a controlled component.
    const withoutNumber = Object.fromEntries(
      Object.entries(RESIDENT).filter(([field]) => field !== "mobileNumber"),
    ) as ResidentPayload;

    expect(residentFormValues(withoutNumber).mobileNumber).toBe("");
  });

  it("offers no input the contract has no key for", () => {
    const values = residentFormValues(RESIDENT);

    expect(values).not.toHaveProperty("residentCode");
    expect(values).not.toHaveProperty("barangayId");
    expect(values).not.toHaveProperty("barangayName");
    expect(values).not.toHaveProperty("municipalityId");
    expect(JSON.stringify(values)).not.toContain("RES-000123");
  });
});

describe("what the edit form sends (#74)", () => {
  const initial = residentFormValues(RESIDENT);

  it("sends only what the clerk changed", () => {
    const changed = changedResidentFields(initial, {
      ...initial,
      street: "Mabini Street",
    });

    // The whole of "an edit is a patch" on the wire: one key, so every other
    // column keeps its value at the handler.
    expect(changed).toEqual({ street: "Mabini Street" });
  });

  it("sends nothing when nothing moved", () => {
    expect(changedResidentFields(initial, { ...initial })).toEqual({});
  });

  it("does not count typing a value and typing it back", () => {
    const retyped = { ...initial, firstName: "Juanita" };

    expect(changedResidentFields(initial, retyped)).toEqual({ firstName: "Juanita" });
    expect(
      changedResidentFields(initial, { ...retyped, firstName: "Juan" }),
    ).toEqual({});
  });

  it("sends an emptied optional detail, which the contract reads as a clear", () => {
    const changed = changedResidentFields(initial, { ...initial, street: "" });

    expect(changed).toEqual({ street: "" });
    expect(updateResidentInput.parse(submittedValues(changed))).toEqual({
      street: null,
    });
  });

  it("does not send an already-absent detail as a clear", () => {
    // `suffix` is null on the record and "" in the form. Resending it would
    // be a change to nothing, and would put the field in §46's trail.
    expect(changedResidentFields(initial, { ...initial })).not.toHaveProperty("suffix");
  });

  it("parses to a patch the route accepts, carrying nothing it does not", () => {
    const changed = changedResidentFields(initial, {
      ...initial,
      lastName: "Reyes",
      mobileNumber: "",
    });
    const parsed = updateResidentInput.parse(submittedValues(changed));

    expect(parsed).toEqual({ lastName: "Reyes", mobileNumber: null });
  });

  it("is refused by the contract when the clerk changed nothing", () => {
    const refused = updateResidentInput.safeParse(
      submittedValues(changedResidentFields(initial, { ...initial })),
    );

    expect(refused.success).toBe(false);
    // And the wording the form shows is the contract's own, not a copy.
    expect(formLevelMessage(refused.error!)).toBe(
      "Change at least one detail before saving.",
    );
  });

  it("blames the offending input and leaves the rest of the patch alone", () => {
    const refused = updateResidentInput.safeParse(
      submittedValues(
        changedResidentFields(initial, {
          ...initial,
          lastName: "   ",
          street: "Mabini Street",
        }),
      ),
    );

    expect(refused.success).toBe(false);
    // §85: a message against the input that caused it, so the rest of the
    // form stays as the clerk typed it.
    expect(fieldMessages(refused.error!)).toEqual({
      lastName: "Enter the resident's last name.",
    });
    expect(formLevelMessage(refused.error!)).toBeNull();
  });
});

describe("what both forms send, shaped for the contract", () => {
  it("sends an untouched select as absent rather than as an empty string", () => {
    // So the refusal a clerk sees is "choose a sex" rather than "expected
    // MALE, received empty string".
    const refused = registerResidentInput.safeParse(
      submittedValues(EMPTY_RESIDENT_VALUES),
    );

    expect(refused.success).toBe(false);
    expect(fieldMessages(refused.error!).sex).toBe("Choose the resident's sex.");
    expect(fieldMessages(refused.error!).civilStatus).toBe(
      "Choose the resident's civil status.",
    );
  });

  it("does not do the same to a text input, where empty means cleared", () => {
    // The two must not be one rule: an emptied text box is a clear, and
    // dropping it would make clearing a field impossible.
    expect(submittedValues({ street: "" })).toEqual({ street: "" });
    expect(submittedValues({ sex: "" })).toEqual({ sex: undefined });
  });

  it("shapes a partial set without inventing the keys it was not given", () => {
    // A patch that never mentions `sex` must not acquire the key by passing
    // through here.
    expect(Object.keys(submittedValues({ street: "Mabini Street" }))).toEqual([
      "street",
    ]);
  });
});
