import { describe, expect, it } from "vitest";

import { duplicateQueueParams } from "@/app/duplicates/query";
import { DUPLICATE_SIGNAL_LABELS } from "@/app/duplicates/labels";
import { permissionsForRole, rolesHolding } from "@/lib/authorization/role-matrix";
import {
  DUPLICATE_SIGNALS,
  duplicateSignalMatches,
} from "@/modules/duplicates/contract";
import {
  DEFAULT_DUPLICATE_QUEUE_PAGE_SIZE,
  DUPLICATE_DECISIONS,
  duplicateDecisionInput,
  duplicateQueueQuery,
  MAX_DUPLICATE_QUEUE_PAGE_SIZE,
} from "@/modules/duplicates/review-contract";

/**
 * §44's review queue, in the parts that are pure (PRD §21.3, §42, §44, §82;
 * CODING_STANDARDS 8.1, 8.2; #95).
 *
 * The address, the closed set of judgements, the parse of a stored explanation
 * and the shape of §21.3's split between reading the queue and deciding on it.
 * The row sets, the refusals and the audit entry need a database and a request,
 * and are `tests/integration/duplicate-review-queue.test.ts`.
 */

describe("the queue's address", () => {
  it("falls back to the first page rather than throwing, whatever it is given", () => {
    // Every one of these is something a hand-edited or stale link produces, and
    // none of them may reach an error boundary (CODING_STANDARDS 2.1).
    for (const params of [
      {},
      { limit: "nonsense", offset: "nonsense" },
      { limit: "0", offset: "-4" },
      { limit: String(MAX_DUPLICATE_QUEUE_PAGE_SIZE + 1) },
      "not an object at all",
      null,
    ]) {
      expect(duplicateQueueQuery.parse(params)).toEqual({
        limit: DEFAULT_DUPLICATE_QUEUE_PAGE_SIZE,
        offset: 0,
      });
    }
  });

  it("keeps a usable window, and forgives each field on its own", () => {
    expect(duplicateQueueQuery.parse({ limit: "5", offset: "10" })).toEqual({
      limit: 5,
      offset: 10,
    });
    // The unusable page size falls back; the offset the caller asked for is
    // kept, because one bad parameter must not discard the other.
    expect(duplicateQueueQuery.parse({ limit: "9999", offset: "40" })).toEqual({
      limit: DEFAULT_DUPLICATE_QUEUE_PAGE_SIZE,
      offset: 40,
    });
  });

  it("names no tenant and no barangay, whatever a caller appends (§14, §22.1)", () => {
    const parsed = duplicateQueueQuery.parse({
      limit: "5",
      municipalityId: "0189f0c0-0000-7000-8000-000000000000",
      barangayId: "0189f0c0-0000-7000-8000-000000000001",
    });

    expect(parsed).toEqual({ limit: 5, offset: 0 });
  });

  it("writes the first page as the bare address, so one page has one URL", () => {
    expect(duplicateQueueParams({ limit: 20, offset: 0 })).toBe("?limit=20");
    expect(duplicateQueueParams({ limit: 20, offset: 20 })).toBe(
      "?limit=20&offset=20",
    );
  });
});

describe("§44's judgements", () => {
  it("are the two a reviewer records, and not the two they cannot", () => {
    expect(DUPLICATE_DECISIONS).toEqual(["CONFIRMED_DUPLICATE", "NOT_DUPLICATE"]);

    // `PENDING` would be un-deciding a settled pair; `MERGED` is #96's outcome
    // and is reached by performing a merge, not by asserting one happened (§53).
    for (const refused of ["PENDING", "MERGED", "", "confirmed_duplicate"]) {
      expect(duplicateDecisionInput.safeParse({ decision: refused }).success).toBe(
        false,
      );
    }
  });

  it("carry nothing else: no reviewer, no time, no candidate id (§46, §14)", () => {
    const parsed = duplicateDecisionInput.parse({
      decision: "NOT_DUPLICATE",
      decidedBy: "user_2somebody",
      decidedAt: "2020-01-01T00:00:00.000Z",
      candidateId: "0189f0c0-0000-7000-8000-000000000000",
      municipalityId: "0189f0c0-0000-7000-8000-000000000001",
    });

    expect(parsed).toEqual({ decision: "NOT_DUPLICATE" });
  });
});

describe("a stored explanation, read back", () => {
  it("parses the shape the candidate row holds", () => {
    const stored = [
      { signal: "NAME_EXACT", contribution: 45 },
      { signal: "DATE_OF_BIRTH_TRANSPOSED", contribution: 20 },
    ];

    expect(duplicateSignalMatches.parse(stored)).toEqual(stored);
  });

  it("reads as no reasons rather than throwing when this build cannot read it", () => {
    // A signal a later phase retired, a shape from before the column settled,
    // and nothing at all. None of them may take the queue down: the score and
    // the threshold are their own columns and still say what the pair scored.
    for (const unreadable of [
      [{ signal: "PLACE_OF_BIRTH", contribution: 10 }],
      [{ signal: "NAME_EXACT", contribution: 12.5 }],
      [{ signal: "NAME_EXACT" }],
      "not a list",
      null,
    ]) {
      expect(duplicateSignalMatches.parse(unreadable)).toEqual([]);
    }
  });
});

describe("the reasons a reviewer reads", () => {
  it("names every one of §42's signals, and none of them by its column", () => {
    for (const signal of DUPLICATE_SIGNALS) {
      const label = DUPLICATE_SIGNAL_LABELS[signal];

      expect(label, signal).toBeTruthy();
      // A title-cased enum value would be the column's spelling on screen
      // rather than the reason (CODING_STANDARDS 9.3).
      expect(label, signal).not.toContain("_");
    }
  });
});

describe("§21.3 splits reading the queue from deciding on it", () => {
  /**
   * The split is the ticket's central authorization fact and is a property of
   * `src/lib/authorization/role-matrix.ts` rather than of anything #95 writes.
   * It is pinned here because the day the pairing changes, the queue would
   * silently start offering §78's consolidator a decision they are not the one
   * to make — and the route would then be the only thing refusing it.
   */
  it("gives the municipal employee read without review (§78, §7's story 18)", () => {
    const employee = permissionsForRole("org:municipal_employee");

    expect(employee).toContain("org:duplicate:read");
    expect(employee).not.toContain("org:duplicate:review");

    expect(rolesHolding("org:duplicate:review")).not.toContain(
      "org:municipal_employee",
    );
  });

  it("leaves somebody able to decide every pair, including a cross-barangay one", () => {
    /*
      A barangay actor's queue holds only pairs wholly inside their barangay, so
      a pair that reaches across two is decidable only by a reviewer whose scope
      is the whole municipality. §21.2's municipality-wide roles are the
      municipal administrator and the municipal employee, and the employee holds
      no `review` — so this asserts the one role §7's story 18 depends on.
    */
    expect(rolesHolding("org:duplicate:review")).toContain("org:municipal_admin");
  });

  it("does not make the decision a merge (§53, #96)", () => {
    // A barangay employee may settle a pair and may not collapse the two
    // records into one, which is what lets `reviewDuplicateCandidate` touch no
    // resident row.
    const employee = permissionsForRole("org:barangay_employee");

    expect(employee).toContain("org:duplicate:review");
    expect(employee).not.toContain("org:duplicate:merge");
  });
});
