import { describe, expect, it, vi } from "vitest";

import {
  createMunicipalityInput,
  MUNICIPALITY_FIELDS,
  updateMunicipalityInput,
} from "@/modules/municipalities/contract";

/**
 * The pure halves of tickets #29 and #30: what a caller may say when creating a
 * municipality (PRD §57), and the organization slug ADR-0005's retry is safe
 * because of. Neither needs a database or a request, so both are unit tests
 * (CODING_STANDARDS 8.1).
 *
 * Imported from the files rather than from the module's index, which reaches
 * the database client; the unit project has no environment to give it.
 */

/** The SDK is never called here — only the pure slug beside it is read. */
vi.mock("@clerk/nextjs/server", () => ({ clerkClient: () => Promise.resolve({}) }));

const { municipalityOrganizationSlug, ORGANIZATION_SLUG_PREFIX } = await import(
  "@/modules/municipalities/organizations"
);

const VALID = {
  name: "Municipality of San Roque",
  province: "Northern Samar",
  region: "Region VIII (Eastern Visayas)",
  psgcCode: "0484822000",
};

describe("the create-municipality contract (§57)", () => {
  it("accepts the four fields §57 names", () => {
    expect(createMunicipalityInput.parse(VALID)).toEqual(VALID);
    expect(MUNICIPALITY_FIELDS).toEqual(["name", "province", "region", "psgcCode"]);
  });

  it("trims, so a name that is only whitespace is not a name", () => {
    expect(createMunicipalityInput.parse({ ...VALID, name: "  Bacoor City  " }).name).toBe(
      "Bacoor City",
    );
    expect(createMunicipalityInput.safeParse({ ...VALID, name: "   " }).success).toBe(false);
  });

  it.each(["name", "province", "region", "psgcCode"] as const)(
    "requires %s",
    (field) => {
      expect(createMunicipalityInput.safeParse({ ...VALID, [field]: "" }).success).toBe(
        false,
      );
    },
  );

  it("takes nine- and ten-digit PSGC codes and nothing else", () => {
    expect(createMunicipalityInput.safeParse({ ...VALID, psgcCode: "048482200" }).success).toBe(
      true,
    );
    expect(createMunicipalityInput.safeParse({ ...VALID, psgcCode: "0484822000" }).success).toBe(
      true,
    );

    for (const psgcCode of ["04848", "04848220000", "0484-82200", "abcdefghij", ""]) {
      expect(createMunicipalityInput.safeParse({ ...VALID, psgcCode }).success).toBe(false);
    }
  });

  it("drops anything ADR-0005 owns rather than letting a caller set it", () => {
    const parsed = createMunicipalityInput.parse({
      ...VALID,
      id: "11111111-1111-7111-8111-111111111111",
      status: "ACTIVE",
      clerkOrgId: "org_smuggled",
    });

    // zod strips what the schema does not name, so a body claiming to be
    // already provisioned is parsed as an ordinary create.
    expect(parsed).toEqual(VALID);
  });
});

describe("the edit contract (§57, ticket #30)", () => {
  it("takes any one of §57's details on its own, and leaves the rest unsaid", () => {
    expect(updateMunicipalityInput.parse({ name: "City of Bacoor" })).toEqual({
      name: "City of Bacoor",
    });

    for (const field of MUNICIPALITY_FIELDS) {
      expect(updateMunicipalityInput.safeParse({ [field]: VALID[field] }).success).toBe(true);
    }
  });

  it("refuses a patch that changes nothing, rather than auditing an empty change", () => {
    expect(updateMunicipalityInput.safeParse({}).success).toBe(false);
  });

  it("holds a supplied field to the same rules a create does", () => {
    expect(updateMunicipalityInput.safeParse({ name: "   " }).success).toBe(false);
    expect(updateMunicipalityInput.safeParse({ psgcCode: "04848" }).success).toBe(false);
    expect(updateMunicipalityInput.parse({ province: "  Cavite  " })).toEqual({
      province: "Cavite",
    });
  });

  it("drops anything ADR-0005 owns, so an edit cannot move the state machine", () => {
    expect(
      updateMunicipalityInput.parse({
        name: "City of Bacoor",
        status: "ACTIVE",
        clerkOrgId: "org_smuggled",
      }),
    ).toEqual({ name: "City of Bacoor" });
  });
});

describe("the organization slug ADR-0005 retries against", () => {
  const id = "0195a1b2-c3d4-7abc-8def-0123456789ab";

  it("is derived from the municipality's id, and only from it", () => {
    expect(municipalityOrganizationSlug(id)).toBe(`${ORGANIZATION_SLUG_PREFIX}${id}`);
    // Called twice with the same id: a retry re-derives the same slug, which
    // is what lets it find the organization a failed attempt left behind.
    expect(municipalityOrganizationSlug(id)).toBe(municipalityOrganizationSlug(id));
  });

  it("differs for every municipality", () => {
    const other = "0195a1b2-c3d4-7abc-8def-0123456789ac";

    expect(municipalityOrganizationSlug(other)).not.toBe(municipalityOrganizationSlug(id));
  });
});
