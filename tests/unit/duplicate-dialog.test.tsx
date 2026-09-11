import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { PossibleDuplicatePayload } from "@/app/api/residents/payload";
import { mayReadResidentIn } from "@/app/api/residents/authorize";
import { DuplicateComparison } from "@/app/residents/duplicate-dialog";
import {
  DUPLICATE_SIGNAL_LABELS,
  duplicateMatchReasons,
  proceedingNotice,
} from "@/app/residents/duplicate-labels";
import type { RequestContext } from "@/lib/auth/request-context";
import { settlesDuplicate } from "@/modules/duplicates/decision";
import {
  DUPLICATE_SIGNALS,
  type DuplicateSignal,
} from "@/modules/duplicates/contract";

/**
 * `@/app/api/residents/authorize` reaches the feature-flag gate for its three
 * `require…` functions, and through it the database client — which the unit
 * project has no environment for. The two pure *questions* beside them need
 * none, so the gate is stubbed rather than the file avoided: what is under
 * test is `mayReadResidentIn`, which reads §21.3 and §22.1 and nothing else.
 */
vi.mock("@/modules/feature-flags", () => ({
  requireFeature: () => Promise.resolve(),
}));

/**
 * §43's dialog, as the words a clerk reads and the two rules that decide which
 * of them appear (PRD §42, §43, §44, §73; #93).
 *
 * `DuplicateComparison` and not `DuplicateDialog`: the unit project runs in
 * Node with no DOM, and Radix renders a dialog's content through a portal that
 * is `null` on the server — a test of the dialog itself would assert an empty
 * string and pass whatever the markup said. That the dialog *opens* instead of
 * saving, and that its three choices do what they say, is
 * `tests/e2e/duplicate-dialog.spec.ts`; what is pinned here is the copy and
 * the two server answers the copy is driven by.
 *
 * Nothing here is enforcement. `/residents/[id]` refuses a reader out of scope
 * on its own predicate and `recordDuplicateDecisions` decides a candidate's
 * status from the actor's own context (CODING_STANDARDS 1.6); withholding a
 * link is a UX decision about not offering a control that ends in a refusal.
 */

const ENTERED = {
  firstName: "Juan",
  middleName: null,
  lastName: "Dela Cruz",
  suffix: null,
  dateOfBirth: "1990-01-15",
};

function candidate(
  overrides: Omit<Partial<PossibleDuplicatePayload>, "resident"> & {
    resident?: Partial<PossibleDuplicatePayload["resident"]>;
  } = {},
): PossibleDuplicatePayload {
  const { resident, ...rest } = overrides;

  return {
    resident: {
      id: "0199a000-0000-7000-8000-00000000000a",
      residentCode: "RES-000123",
      firstName: "Juan",
      middleName: null,
      lastName: "Dela Cruz",
      suffix: null,
      dateOfBirth: "1990-01-15",
      barangayId: "0199b000-0000-7000-8000-00000000000b",
      barangayName: "San Roque",
      ...resident,
    },
    score: 87,
    threshold: 70,
    signals: [
      { signal: "NAME_EXACT", contribution: 45 },
      { signal: "DATE_OF_BIRTH_EXACT", contribution: 30 },
    ],
    readable: true,
    settledByProceeding: true,
    ...rest,
  };
}

const markup = (candidates: readonly PossibleDuplicatePayload[]): string =>
  renderToStaticMarkup(
    <DuplicateComparison entered={ENTERED} candidates={candidates} />,
  );

/**
 * The rendered markup as the words on the screen.
 *
 * Tags and attributes stripped, because "no number is shown" is a claim about
 * what a clerk reads and every element carries design tokens and a resident id
 * full of digits. Asserting it against the raw markup would be a claim about
 * Tailwind.
 */
const visibleText = (html: string): string => html.replace(/<[^>]*>/g, " ");

describe("§43's comparison", () => {
  it("shows the entered details beside the existing record's", () => {
    const html = markup([candidate()]);

    // What was typed, which is the left-hand side of §43's mock-up.
    expect(html).toContain("What you entered");
    expect(html).toContain("Juan Dela Cruz");
    expect(html).toContain("1990-01-15");

    // And the record it may already be: the identifying details, the barangay
    // that tells the clerk whose record it is, and §43's readable code.
    expect(html).toContain("RES-000123");
    expect(html).toContain("San Roque");
  });

  /**
   * §43 draws one existing record because that is what its mock-up had room
   * for. A registration that matched three people and was shown one would have
   * the clerk dismiss warnings they never read.
   */
  it("shows every candidate, not the closest one", () => {
    const html = markup([
      candidate(),
      candidate({
        resident: {
          id: "0199a000-0000-7000-8000-00000000000c",
          residentCode: "RES-000456",
          firstName: "Juanito",
          barangayName: "Poblacion",
        },
      }),
    ]);

    expect(html).toContain("RES-000123");
    expect(html).toContain("RES-000456");
    expect(html).toContain("Poblacion");
  });

  /**
   * §42 asks the system to explain the reasons for a match, and §43's dialog
   * carries no number. The score and the threshold are on the payload — #95's
   * queue and §46's trail are where a number is the right answer — and they do
   * not reach this screen.
   */
  it("explains the match in sentences rather than as a score", () => {
    const html = markup([candidate()]);

    expect(html).toContain("Why this was matched");
    expect(html).toContain(DUPLICATE_SIGNAL_LABELS.NAME_EXACT);
    expect(html).toContain(DUPLICATE_SIGNAL_LABELS.DATE_OF_BIRTH_EXACT);

    /*
      Neither the score nor the threshold reaches the screen, although both
      travel on the payload and both are stored against the pair.

      Asserted as "the only digits a clerk sees are the date of birth and the
      resident code" rather than as the absence of this fixture's two numbers:
      pinning `87` and `70` would pass the day the score became `88`, and would
      fail the day a code happened to contain either.
    */
    const numbers = visibleText(html)
      .replaceAll("1990-01-15", "")
      .replaceAll("RES-000123", "");

    expect(numbers).not.toMatch(/\d/);
    expect(numbers).not.toContain("%");
  });

  /**
   * §73's minimization, on a warning as much as on a list. Detection scored
   * against the address, the purok and the mobile number; the *reasons* travel
   * and the values do not, which is what `DuplicateCandidateResident` is.
   */
  it("carries no contact detail or address, because the candidate never held one", () => {
    const withSupportingSignals = candidate({
      signals: [
        { signal: "NAME_EXACT", contribution: 45 },
        { signal: "ADDRESS", contribution: 5 },
        { signal: "MOBILE_NUMBER", contribution: 5 },
      ],
    });

    const html = markup([withSupportingSignals]);

    expect(html).toContain(DUPLICATE_SIGNAL_LABELS.ADDRESS);
    expect(html).toContain(DUPLICATE_SIGNAL_LABELS.MOBILE_NUMBER);
    // The fields themselves are not on the payload at all, so there is nothing
    // to render: the type is the guarantee and this is the reading of it.
    expect(Object.keys(withSupportingSignals.resident)).not.toContain("mobileNumber");
    expect(Object.keys(withSupportingSignals.resident)).not.toContain("street");
  });
});

describe("§43's \"View existing record\"", () => {
  it("links to the record when the actor may read it", () => {
    const html = markup([candidate({ readable: true })]);

    expect(html).toContain("View existing record");
    expect(html).toContain('href="/residents/0199a000-0000-7000-8000-00000000000a"');
  });

  /**
   * A candidate in another barangay is shown in full — §42 makes the barangay
   * a signal and not a filter, and a warning nobody can judge is no warning —
   * but the page is not the clerk's to read, so no link is offered. The
   * barangay stays on screen because it is what tells them whose record it is
   * to correct.
   */
  it("is absent, and the barangay present, for a record outside the actor's scope", () => {
    const html = markup([
      candidate({
        readable: false,
        resident: { barangayName: "Poblacion" },
      }),
    ]);

    expect(html).not.toContain("View existing record");
    expect(html).not.toContain("/residents/0199a000-0000-7000-8000-00000000000a");
    // Absent rather than disabled, and the reason said plainly.
    expect(html).toContain("Poblacion");
    expect(html).toContain("You cannot open it from here");
    // The details are not redacted with the link: the clerk still has to be
    // able to judge the match.
    expect(html).toContain("RES-000123");
    expect(html).toContain("1990-01-15");
  });
});

/**
 * The one question the dialog asks of §21.3 and §22.1, answered on the server
 * and read back on the payload (`PossibleDuplicatePayload.readable`).
 *
 * A denial test beside the approval one, which CODING_STANDARDS 8.2 requires
 * of a new authorization rule.
 */
describe("mayReadResidentIn", () => {
  const OWN = "0199b000-0000-7000-8000-00000000000b";
  const OTHER = "0199b000-0000-7000-8000-00000000000f";

  const actor = (
    permissions: readonly string[],
    scope: RequestContext["scope"],
  ): RequestContext => ({
    municipalityId: "0192f0e1-4c2a-7f3b-8a11-000000000001",
    clerkUserId: "user_2clerk",
    organizationId: "org_2sanroque",
    actorId: "0192f0e1-4c2a-7f3b-8a11-00000000000e",
    actorRole: "org:barangay_employee",
    permissions,
    scope,
    correlationId: "3f2504e0-4f89-41d3-9a0c-0305e82c3339",
    ipAddress: "203.0.113.7",
    userAgent: "vitest",
  });

  it("allows a barangay actor their own barangay's record", () => {
    expect(
      mayReadResidentIn(actor(["org:resident:read"], { kind: "BARANGAY", barangayId: OWN }), OWN),
    ).toBe(true);
  });

  it("refuses them another barangay's", () => {
    expect(
      mayReadResidentIn(actor(["org:resident:read"], { kind: "BARANGAY", barangayId: OWN }), OTHER),
    ).toBe(false);
  });

  it("allows a municipality-wide actor either", () => {
    const municipal = actor(["org:resident:read"], { kind: "MUNICIPALITY" });

    expect(mayReadResidentIn(municipal, OWN)).toBe(true);
    expect(mayReadResidentIn(municipal, OTHER)).toBe(true);
  });

  it("refuses an actor without the permission, whatever their scope", () => {
    expect(
      mayReadResidentIn(actor([], { kind: "MUNICIPALITY" }), OWN),
    ).toBe(false);
  });

  /** A barangay role with no barangay assigned reaches nothing (§56.1,
   * CODING_STANDARDS 1.4). */
  it("refuses an actor with no scope at all", () => {
    expect(mayReadResidentIn(actor(["org:resident:read"], null), OWN)).toBe(false);
  });
});

/**
 * The copy under "This is a different person" has to be true of what #92
 * actually wrote, which is what `settledByProceeding` carries.
 *
 * The flag itself is `settlesDuplicate`, which `recordDuplicateDecisions`
 * writes the row from — so the two cannot disagree. What is pinned here is
 * that the dialog *says* the difference.
 */
describe("what proceeding means", () => {
  const inBarangayA = { kind: "BARANGAY", barangayId: "barangay-a" } as const;

  it("is settled only for a candidate in the actor's own barangay", () => {
    expect(settlesDuplicate(inBarangayA, "barangay-a", "barangay-a")).toBe(true);
    expect(settlesDuplicate(inBarangayA, "barangay-a", "barangay-b")).toBe(false);
  });

  /**
   * #94's municipality-wide editor: the same rule, read against a scope that
   * holds both records rather than one barangay. Nothing about their decisions
   * is constrained by a barangay, and nothing here says so specially.
   */
  it("is settled for a municipality-wide editor whichever barangays the pair is in", () => {
    const municipal = { kind: "MUNICIPALITY" } as const;

    expect(settlesDuplicate(municipal, "barangay-a", "barangay-b")).toBe(true);
    expect(settlesDuplicate(municipal, "barangay-a", "barangay-a")).toBe(true);
  });

  /** An absent scope reaches neither record and settles nothing (§56.1,
   * CODING_STANDARDS 1.4). */
  it("settles nothing for an actor with no scope at all", () => {
    expect(settlesDuplicate(null, "barangay-a", "barangay-a")).toBe(false);
  });

  /**
   * The subject's side is checked too, so the predicate stays true of the pair
   * rather than of the candidate alone. Both of today's callers have already
   * established it; a third that had not would be refused rather than trusted.
   */
  it("settles nothing when the subject itself is outside the scope", () => {
    expect(settlesDuplicate(inBarangayA, "barangay-b", "barangay-a")).toBe(false);
  });

  it("promises no further warning when every pair is the clerk's to settle", () => {
    const notice = proceedingNotice([
      { settledByProceeding: true },
      { settledByProceeding: true },
    ]);

    expect(notice).toContain("different people");
    expect(notice).toContain("not be warned");
    expect(notice).not.toContain("review");
  });

  /**
   * The claim this whole flag exists to keep honest: a pair #92 filed
   * `PENDING` must not be described to the clerk as one they dismissed.
   */
  it("says a cross-barangay pair is referred rather than dismissed", () => {
    const notice = proceedingNotice([{ settledByProceeding: false }]);

    expect(notice).toContain("does not settle");
    expect(notice).toContain("another barangay");
    expect(notice).toContain("duplicate review");
    expect(notice).not.toContain("not be warned");
  });

  /** A clerk acting on a mixed list needs to know which half they settled. */
  it("counts both halves of a mixed list", () => {
    const notice = proceedingNotice([
      { settledByProceeding: true },
      { settledByProceeding: false },
      { settledByProceeding: false },
    ]);

    expect(notice).toContain("settles 1 of these matches");
    expect(notice).toContain("The other 2 are in other barangays");
    expect(notice).toContain("duplicate review");
  });
});

describe("§42's signals as reasons", () => {
  /**
   * A total record over the contract's tuple. A signal added to §42 without a
   * sentence here would be a match shown with no explanation beside it, which
   * is what §42's "explain the reasons for a match" rules out — so it is a
   * compile error, and this is the runtime reading of the same claim.
   */
  it("has a sentence for every signal §42 declares", () => {
    for (const signal of DUPLICATE_SIGNALS) {
      expect(DUPLICATE_SIGNAL_LABELS[signal], signal).toBeTruthy();
    }

    expect(Object.keys(DUPLICATE_SIGNAL_LABELS).sort()).toEqual(
      [...DUPLICATE_SIGNALS].sort(),
    );
  });

  /**
   * §42's order, so the strong signals lead and two candidates give their
   * reasons in the same order. The scorer already returns them this way; a
   * stored explanation is read back from a `jsonb` column whose order nothing
   * enforces (#95).
   */
  it("orders the reasons as §42 lists its signals, whatever order they arrive in", () => {
    const shuffled: DuplicateSignal[] = ["MIDDLE_NAME", "DATE_OF_BIRTH_EXACT", "NAME_EXACT"];

    expect(
      duplicateMatchReasons(
        shuffled.map((signal) => ({ signal, contribution: 1 })),
      ),
    ).toEqual([
      DUPLICATE_SIGNAL_LABELS.NAME_EXACT,
      DUPLICATE_SIGNAL_LABELS.DATE_OF_BIRTH_EXACT,
      DUPLICATE_SIGNAL_LABELS.MIDDLE_NAME,
    ]);
  });

  it("drops the contribution, which is arithmetic rather than a reason", () => {
    expect(
      duplicateMatchReasons([{ signal: "NAME_SIMILAR", contribution: 35 }]),
    ).toEqual([DUPLICATE_SIGNAL_LABELS.NAME_SIMILAR]);
  });
});
