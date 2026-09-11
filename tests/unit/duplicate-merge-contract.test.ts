import { describe, expect, it } from "vitest";

import {
  RESIDENT_MERGE_FIELDS,
  contestedMergeFields,
  mergeDuplicateInput,
  residentMergeChoices,
  type MergeFieldValues,
} from "@/modules/duplicates/merge-contract";
import { RESIDENT_FIELDS } from "@/modules/residents/contract";

/**
 * §53's merge, in the half of it that is pure (PRD §39, §44, §53; ADR-0006;
 * #96).
 *
 * What this file can prove is what a merge *is* — which fields it chooses
 * between, what a body may say about them, and which fields a choice is
 * required for — and it needs no database to do it (CODING_STANDARDS 8.1).
 * Whether a merge actually consolidates two rows in one transaction, refuses a
 * caller without `org:duplicate:merge` and leaves the absorbed record
 * resolving is `tests/integration/duplicate-merge.test.ts`'s subject.
 *
 * The reason it is worth a file of its own is that `contestedMergeFields` is
 * read from both ends of the request: the form marks a field as needing an
 * answer with it, and the module refuses a body missing one with it. One
 * definition is what stops a screen submitting cleanly into a refusal, so what
 * it means is worth pinning rather than leaving to the two callers to agree
 * about by inspection.
 */

const SUR = "0192f0e1-4c2a-7f3b-8a11-00000000000a";
const OTHER = "0192f0e1-4c2a-7f3b-8a11-00000000000b";

/** A record's fourteen values, with everything blank unless a case says so. */
function values(overrides: Partial<MergeFieldValues> = {}): MergeFieldValues {
  return Object.fromEntries(
    RESIDENT_MERGE_FIELDS.map((field) => [field, overrides[field] ?? null]),
  ) as MergeFieldValues;
}

describe("the fields a merge chooses between", () => {
  it("is §39's own field list and not a second copy of it", () => {
    // The coupling that matters: a field added to §39 appears on the merge
    // screen by being added once, rather than by somebody remembering to.
    expect(RESIDENT_MERGE_FIELDS).toBe(RESIDENT_FIELDS);
  });

  it("excludes the resident code, the barangay and the lifecycle columns", () => {
    // The survivor keeps its own code and its own barangay (ADR-0003, §53), and
    // the lifecycle is what the merge *writes* rather than something chosen.
    for (const excluded of [
      "residentCode",
      "barangayId",
      "status",
      "mergedIntoId",
      "deletedAt",
    ]) {
      expect(RESIDENT_MERGE_FIELDS).not.toContain(excluded);
    }
  });
});

describe("which fields a choice is required for", () => {
  it("is the fields the two records disagree on, in §39's order", () => {
    const contested = contestedMergeFields(
      values({ lastName: "Dela Cruz", street: "Rizal Street" }),
      values({ lastName: "dela Cruz", street: "Rizal Street" }),
    );

    expect(contested).toEqual(["lastName"]);
  });

  it("treats a differently-spelled value as contested rather than as the same", () => {
    // The spelling *is* the thing being consolidated: §53's screen exists so a
    // person picks the better-spelled name. A comparison that normalized case
    // or accents away would pick one silently (ADR-0007 normalizes for
    // matching, never for display).
    expect(
      contestedMergeFields(values({ firstName: "Jose" }), values({ firstName: "José" })),
    ).toEqual(["firstName"]);
    expect(
      contestedMergeFields(values({ firstName: "JOSE" }), values({ firstName: "Jose" })),
    ).toEqual(["firstName"]);
  });

  it("treats an absent value as a value, so keeping it is a choice", () => {
    // "This record has no middle name" is one of the two things the
    // administrator is choosing between, so it has to be asked about.
    expect(
      contestedMergeFields(values({ middleName: "Santos" }), values()),
    ).toEqual(["middleName"]);
  });

  it("is empty when the two records agree about everything", () => {
    expect(contestedMergeFields(values({ lastName: "Reyes" }), values({ lastName: "Reyes" })))
      .toEqual([]);
  });

  it("asks in §39's order rather than in an object's key order", () => {
    const contested = contestedMergeFields(
      values({ street: "Rizal", firstName: "Juan" }),
      values({ street: "Bonifacio", firstName: "Juana" }),
    );

    expect(contested).toEqual(["firstName", "street"]);
  });
});

describe("what a merge may be told", () => {
  it("requires a survivor, because nothing picks one for the administrator", () => {
    const parsed = mergeDuplicateInput.safeParse({ choices: {} });

    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.path).toEqual(["survivorId"]);
  });

  it("takes no choices at all, for two records that already agree", () => {
    const parsed = mergeDuplicateInput.safeParse({ survivorId: SUR });

    expect(parsed.success).toBe(true);
    expect(parsed.data?.choices).toEqual({});
  });

  it("names the record a value comes from, never the value", () => {
    // A body that could carry values would be an edit wearing the merge's
    // permission: a third spelling neither record ever held.
    const parsed = residentMergeChoices.safeParse({ lastName: "Dela Cruz" });

    expect(parsed.success).toBe(false);
  });

  it("refuses a choice for a field §39 does not have", () => {
    expect(residentMergeChoices.safeParse({ residentCode: SUR }).success).toBe(false);
  });

  it("accepts a choice per contested field, by resident id", () => {
    const parsed = mergeDuplicateInput.safeParse({
      survivorId: SUR,
      choices: { lastName: OTHER, street: SUR },
    });

    expect(parsed.success).toBe(true);
    expect(parsed.data?.choices).toEqual({ lastName: OTHER, street: SUR });
  });

  it("strips a field it does not name rather than refusing the body", () => {
    // zod strips what the schema does not name, so a field a caller invents
    // takes no part in the write — which is why `.strict()` would add nothing.
    const parsed = mergeDuplicateInput.safeParse({
      survivorId: SUR,
      choices: {},
      mergedAwayId: OTHER,
    });

    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ survivorId: SUR, choices: {} });
  });
});
