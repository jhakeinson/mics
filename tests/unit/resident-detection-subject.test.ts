import { describe, expect, it } from "vitest";

import { DUPLICATE_SUBJECT_DETAILS } from "@/modules/duplicates/scoring";
import type { UpdateResidentInput } from "@/modules/residents/contract";
import {
  patchedDetectionSubject,
  patchMovesDetectionSignals,
} from "@/modules/residents/detection-subject";
import type { ResidentRecord } from "@/modules/residents/repository";

/**
 * The two pure halves of #94: what a correction makes the record, and whether
 * it moves anything §42 reads (PRD §39, §42, §45).
 *
 * Without a database and without a request, which is the point of the file
 * being pure (CODING_STANDARDS 8.1). "The detection scores the patched record,
 * not the stored one" is a statement about a merge, and the merge is the thing
 * asserted here; `tests/integration/duplicate-detection-on-edit.test.ts` is
 * where it reaches a real trigram query.
 */

const STORED: ResidentRecord = {
  id: "0192f0e1-4c2a-7f3b-8a11-000000000001",
  residentCode: "RES-000001",
  barangayId: "0192f0e1-4c2a-7f3b-8a11-0000000000b1",
  barangayName: "Barangay 1",
  firstName: "Juan",
  middleName: "Santos",
  lastName: "Dela Cruz",
  suffix: "Jr.",
  dateOfBirth: "1990-01-15",
  sex: "MALE",
  civilStatus: "SINGLE",
  citizenship: "Filipino",
  purokSitio: "Purok 3",
  houseNumber: "12",
  street: "Rizal Street",
  additionalAddress: null,
  mobileNumber: "0917 123 4567",
  email: "juan@example.com",
  status: "ACTIVE",
  createdAt: new Date("2026-01-01T00:00:00.000Z"),
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
  archived: null,
  // #96's pointer: a record in circulation has absorbed nobody.
  mergedIntoId: null,
};

const patch = (input: Record<string, unknown>) => input as UpdateResidentInput;

describe("the record a correction is about to produce (§42, §45)", () => {
  it("is the stored record when the patch names nothing it scores on", () => {
    const subject = patchedDetectionSubject(STORED, patch({ civilStatus: "MARRIED" }));

    expect(subject).toMatchObject({
      firstName: "Juan",
      middleName: "Santos",
      lastName: "Dela Cruz",
      suffix: "Jr.",
      dateOfBirth: "1990-01-15",
      sex: "MALE",
      purokSitio: "Purok 3",
      houseNumber: "12",
      street: "Rizal Street",
      additionalAddress: null,
      mobileNumber: "0917 123 4567",
    });
  });

  /** #94's own words: "correcting a surname is matched on the corrected name". */
  it("carries the corrected surname and every field the patch left alone", () => {
    const subject = patchedDetectionSubject(STORED, patch({ lastName: "Dela Cruz" }));

    expect(subject.lastName).toBe("Dela Cruz");
    expect(patchedDetectionSubject(STORED, patch({ lastName: "Delacruz" })).lastName).toBe(
      "Delacruz",
    );
    // The three identity fields the patch did not mention are still there, which
    // is what a scorer normalizing all four of them needs (ADR-0007).
    expect(patchedDetectionSubject(STORED, patch({ lastName: "Delacruz" }))).toMatchObject({
      firstName: "Juan",
      middleName: "Santos",
      suffix: "Jr.",
    });
  });

  /**
   * `null` is a clear and `undefined` is *unchanged*, which is
   * `updateResidentInput`'s own semantics — collapsing them with `??` would
   * quietly re-apply a middle name somebody had just removed.
   */
  it("clears a detail the patch sent as null rather than restoring the stored one", () => {
    const subject = patchedDetectionSubject(
      STORED,
      patch({ middleName: null, suffix: null }),
    );

    expect(subject.middleName).toBeNull();
    expect(subject.suffix).toBeNull();
  });

  /** The two exclusions the create path has no use for (`findSimilarResidents`). */
  it("names the record being corrected, so it cannot match itself", () => {
    expect(patchedDetectionSubject(STORED, patch({ lastName: "Reyes" })).residentId).toBe(
      STORED.id,
    );
  });

  /**
   * §22.1: a record's barangay is the one it was filed in, and the contract has
   * no key for it. §42's barangay signal is measured against where the record
   * actually is.
   */
  it("takes the barangay from the record, which no patch can move", () => {
    const subject = patchedDetectionSubject(
      STORED,
      patch({ barangayId: "0192f0e1-4c2a-7f3b-8a11-0000000000b2" }),
    );

    expect(subject.barangayId).toBe(STORED.barangayId);
  });
});

describe("whether a correction moves anything detection reads (§42)", () => {
  it("says nothing moved for a civil status, a citizenship or an email", () => {
    expect(patchMovesDetectionSignals(STORED, patch({ civilStatus: "MARRIED" }))).toBe(
      false,
    );
    expect(patchMovesDetectionSignals(STORED, patch({ citizenship: "American" }))).toBe(
      false,
    );
    expect(
      patchMovesDetectionSignals(STORED, patch({ email: "juan.delacruz@example.com" })),
    ).toBe(false);
  });

  it("says nothing moved for a field resent with the value it already has", () => {
    expect(patchMovesDetectionSignals(STORED, patch({ lastName: "Dela Cruz" }))).toBe(
      false,
    );
    expect(patchMovesDetectionSignals(STORED, patch({ additionalAddress: null }))).toBe(
      false,
    );
  });

  it("says a name, a birth date or a sex moved", () => {
    expect(patchMovesDetectionSignals(STORED, patch({ lastName: "Delacruz" }))).toBe(true);
    expect(patchMovesDetectionSignals(STORED, patch({ dateOfBirth: "1990-01-05" }))).toBe(
      true,
    );
    expect(patchMovesDetectionSignals(STORED, patch({ sex: "FEMALE" }))).toBe(true);
  });

  /**
   * §42 lists Address, House number, Purok and Mobile number under *Supporting*
   * and `scoreDuplicate` fires on all four, so a correction to one of them moves
   * something detection reads — which is the one place #94's acceptance criteria
   * are not honoured to the letter. The reasoning is at
   * `patchMovesDetectionSignals`.
   */
  it("says a supporting signal moved, address included", () => {
    expect(patchMovesDetectionSignals(STORED, patch({ street: "Mabini Street" }))).toBe(
      true,
    );
    expect(patchMovesDetectionSignals(STORED, patch({ houseNumber: "14" }))).toBe(true);
    expect(patchMovesDetectionSignals(STORED, patch({ purokSitio: "Purok 4" }))).toBe(true);
    expect(
      patchMovesDetectionSignals(STORED, patch({ mobileNumber: "0918 765 4321" })),
    ).toBe(true);
  });

  it("says a cleared optional detail moved", () => {
    expect(patchMovesDetectionSignals(STORED, patch({ middleName: null }))).toBe(true);
    expect(patchMovesDetectionSignals(STORED, patch({ mobileNumber: null }))).toBe(true);
  });

  /**
   * An absent key is the column keeping its value, never a clear — so a patch
   * that mentions one field must not be read as clearing the other ten.
   */
  it("reads a key the patch never sent as unchanged rather than as cleared", () => {
    expect(patchMovesDetectionSignals(STORED, patch({ email: null }))).toBe(false);
  });

  /**
   * The trigger is driven from the scorer's own key set rather than from a list
   * written beside it, which is what stops it from decaying into an edit that
   * silently stops re-scoring a field somebody just made matter.
   */
  it("covers every detail §42 scores on, and only those", () => {
    expect(Object.keys(DUPLICATE_SUBJECT_DETAILS).sort()).toEqual(
      [
        "additionalAddress",
        "dateOfBirth",
        "firstName",
        "houseNumber",
        "lastName",
        "middleName",
        "mobileNumber",
        "purokSitio",
        "sex",
        "street",
        "suffix",
      ].sort(),
    );

    for (const detail of Object.keys(DUPLICATE_SUBJECT_DETAILS)) {
      expect(patchMovesDetectionSignals(STORED, patch({ [detail]: "moved" }))).toBe(true);
    }
  });
});
