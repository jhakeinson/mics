import { describe, expect, it } from "vitest";

import {
  BARANGAY_FIELDS,
  barangayStatusInput,
  createBarangayInput,
  isBarangayField,
  updateBarangayInput,
} from "@/modules/barangays/contract";

/**
 * The pure half of ticket #57: what a caller may say about a barangay
 * (PRD §55), validated at the boundary with zod (CODING_STANDARDS 2.4). It
 * needs no database and no request, so it is a unit test
 * (CODING_STANDARDS 8.1); what the *table* does about §60's duplicate is
 * `tests/integration/barangay-administration.test.ts`.
 *
 * Imported from the contract file rather than from the module's index, which
 * reaches the database client; the unit project has no environment to give it.
 */

const VALID = {
  name: "Barangay 1",
  psgcCode: "0484822001",
};

describe("the create-barangay contract (§55)", () => {
  it("accepts the details §55 names, and the two optional ones are optional", () => {
    expect(createBarangayInput.parse(VALID)).toEqual(VALID);
    expect(
      createBarangayInput.parse({
        ...VALID,
        address: "Barangay Hall, Rizal Street",
        contactInformation: "barangay1@example.gov.ph",
      }),
    ).toMatchObject({
      address: "Barangay Hall, Rizal Street",
      contactInformation: "barangay1@example.gov.ph",
    });
    expect(BARANGAY_FIELDS).toEqual(["name", "psgcCode", "address", "contactInformation"]);
  });

  it("has no field a municipality could arrive in (§14, CODING_STANDARDS 1.1)", () => {
    // The tenant is the hostname's. The absence of the field is what makes an
    // id in the body take no part in the write, so it is asserted rather than
    // assumed: zod strips an unknown key, and the parsed value is what reaches
    // the repository.
    const parsed = createBarangayInput.parse({
      ...VALID,
      municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000002",
    });

    expect(parsed).not.toHaveProperty("municipalityId");
    expect(BARANGAY_FIELDS).not.toContain("municipalityId");
  });

  it("has no field a status could arrive in either", () => {
    // Deactivation is its own operation with its own audit event (§37, §47);
    // it is not a detail someone changes while fixing a phone number.
    expect(createBarangayInput.parse({ ...VALID, status: "INACTIVE" })).not.toHaveProperty(
      "status",
    );
    expect(updateBarangayInput.safeParse({ status: "INACTIVE" }).success).toBe(false);
  });

  it("trims, so a name that is only whitespace is not a name", () => {
    expect(createBarangayInput.parse({ ...VALID, name: "  Poblacion  " }).name).toBe(
      "Poblacion",
    );
    expect(createBarangayInput.safeParse({ ...VALID, name: "   " }).success).toBe(false);
  });

  it("requires a name and a PSGC code", () => {
    expect(createBarangayInput.safeParse({ psgcCode: VALID.psgcCode }).success).toBe(false);
    expect(createBarangayInput.safeParse({ name: VALID.name }).success).toBe(false);
  });

  it("takes nine- and ten-digit PSGC codes and nothing else", () => {
    expect(createBarangayInput.safeParse({ ...VALID, psgcCode: "048482200" }).success).toBe(
      true,
    );
    expect(createBarangayInput.safeParse({ ...VALID, psgcCode: "0484822001" }).success).toBe(
      true,
    );
    expect(createBarangayInput.safeParse({ ...VALID, psgcCode: "04848" }).success).toBe(false);
    expect(createBarangayInput.safeParse({ ...VALID, psgcCode: "04848220012" }).success).toBe(
      false,
    );
    expect(createBarangayInput.safeParse({ ...VALID, psgcCode: "0484-822001" }).success).toBe(
      false,
    );
  });

  it("reads a cleared optional detail as null, not as an empty string", () => {
    // Two spellings of the same absence in one column is what this avoids: an
    // administrator who empties the input means "there is none".
    expect(createBarangayInput.parse({ ...VALID, address: "" }).address).toBeNull();
    expect(createBarangayInput.parse({ ...VALID, address: "   " }).address).toBeNull();
    expect(createBarangayInput.parse({ ...VALID, address: null }).address).toBeNull();
  });

  it("says nothing about uniqueness, because the table does (§60)", () => {
    // A name is accepted here whatever any municipality already uses. The
    // constraint is `UNIQUE(municipality_id, name)` and nothing in a schema
    // could check it, which is why the repository turns its violation into a
    // field-level answer instead.
    expect(createBarangayInput.safeParse(VALID).success).toBe(true);
    expect(createBarangayInput.safeParse({ ...VALID, name: "Barangay 1" }).success).toBe(true);
  });
});

describe("the update-barangay contract (§55, §46)", () => {
  it("accepts a patch of any one detail", () => {
    expect(updateBarangayInput.parse({ name: "Poblacion" })).toEqual({ name: "Poblacion" });
    expect(updateBarangayInput.parse({ contactInformation: null })).toEqual({
      contactInformation: null,
    });
  });

  it("refuses an empty patch, which would audit a change that did not happen", () => {
    expect(updateBarangayInput.safeParse({}).success).toBe(false);
  });

  it("leaves an unsent key absent rather than null", () => {
    // Drizzle's `update()` and `buildAuditDiff` share this reading, which is
    // why the module hands one object to both (§46).
    const parsed = updateBarangayInput.parse({ name: "Poblacion" });

    expect(Object.keys(parsed)).toEqual(["name"]);
  });
});

describe("the status contract (§47, §55)", () => {
  it("takes the two states the column declares, in both directions", () => {
    expect(barangayStatusInput.parse({ status: "ACTIVE" })).toEqual({ status: "ACTIVE" });
    expect(barangayStatusInput.parse({ status: "INACTIVE" })).toEqual({ status: "INACTIVE" });
  });

  it("refuses anything else, including a municipality's own end state", () => {
    // `ARCHIVED` is `municipalities`', and a barangay is deactivated rather
    // than archived: a state this table does not declare cannot be requested.
    expect(barangayStatusInput.safeParse({ status: "ARCHIVED" }).success).toBe(false);
    expect(barangayStatusInput.safeParse({ status: "" }).success).toBe(false);
    expect(barangayStatusInput.safeParse({}).success).toBe(false);
  });
});

describe("the field names a server refusal may blame", () => {
  it("recognises this form's inputs and nothing else (CODING_STANDARDS 2.1)", () => {
    for (const field of BARANGAY_FIELDS) {
      expect(isBarangayField(field)).toBe(true);
    }

    // A key from a newer deployment has no input here to attach to, and a
    // `fieldErrors` body arrives over HTTP like any other.
    expect(isBarangayField("municipalityId")).toBe(false);
    expect(isBarangayField("status")).toBe(false);
    expect(isBarangayField("__proto__")).toBe(false);
  });
});
