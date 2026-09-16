import { describe, expect, expectTypeOf, it } from "vitest";

import { ADVANCED_REPORTS_FLAG } from "@/modules/reports/capability";
import {
  availableReports,
  reportFlag,
  reportOffered,
  REPORTS,
  REPORT_KEYS,
  REPORT_TIERS,
  type ReportKey,
} from "@/modules/reports/contract";

/**
 * §53's ten reports and the core/advanced split, which are pure data and are
 * therefore tested without a database (CODING_STANDARDS 8.1).
 *
 * #127's acceptance criterion is that **a report with no classification is a
 * compile error rather than a silent default**, and the structure is what
 * makes that true: `REPORT_KEYS` is a closed tuple, `REPORTS` is a `Record`
 * indexed by it, so a key with no definition and a definition with no key both
 * fail to compile. The `@ts-expect-error` below is that claim stated where a
 * reader can see it; everything else here is the runtime half — that the split
 * #127 decided is the split the code holds, and that turning the tier into a
 * gate happens in one function.
 */

/**
 * §53's ten, in §53's own numbered order, restated here so a reshuffle of the
 * tuple fails rather than quietly reordering the index.
 */
const SECTION_53: readonly ReportKey[] = [
  "residents-by-barangay",
  "minors-by-barangay",
  "senior-citizens-by-barangay",
  "residents-by-age-group",
  "residents-by-sex",
  "residents-by-civil-status",
  "recently-registered",
  "recently-modified",
  "potential-duplicates",
  "data-quality-issues",
];

/** The split #127 decided, restated here so a silent reclassification fails. */
const CORE: readonly ReportKey[] = [
  "residents-by-barangay",
  "residents-by-age-group",
  "residents-by-sex",
  "residents-by-civil-status",
  "minors-by-barangay",
  "senior-citizens-by-barangay",
];

const ADVANCED: readonly ReportKey[] = [
  "recently-registered",
  "recently-modified",
  "potential-duplicates",
  "data-quality-issues",
];

describe("§53's reports are declared and classified", () => {
  it("declares §53's ten reports, in §53's own order", () => {
    // The order is asserted and not merely the set, because the index walks
    // this tuple: §53 lists the two per-barangay reports second and third, and
    // a tuple grouped by tier instead would reshuffle the reader's list the
    // moment `advanced_reports` was switched on.
    expect([...REPORT_KEYS]).toEqual(SECTION_53);
    expect(Object.keys(REPORTS).sort()).toEqual([...REPORT_KEYS].sort());
    expect(REPORT_KEYS).toHaveLength(10);
    expect([...CORE, ...ADVANCED].sort()).toEqual([...SECTION_53].sort());
  });

  it("closes the key set, so a misspelled report is a compile error", () => {
    // @ts-expect-error — the typo is the error. A report nobody declared has
    // no tier, and a report with no tier is what #127 exists to make
    // impossible.
    const misspelled: ReportKey = "residents-by-baranguay";

    expect(REPORT_KEYS).not.toContain(misspelled);
  });

  it("indexes each definition under its own key", () => {
    for (const key of REPORT_KEYS) {
      // The mapped type makes a definition filed under the wrong key a compile
      // error; this is the runtime half of the same claim.
      expect(REPORTS[key].key).toBe(key);
    }
  });

  it("gives every report a tier, a title and a description", () => {
    for (const key of REPORT_KEYS) {
      const report = REPORTS[key];

      expect(REPORT_TIERS, key).toContain(report.tier);
      expect(report.title.length, key).toBeGreaterThan(0);
      expect(report.description.length, key).toBeGreaterThan(0);
    }
  });

  it("puts a report's address under its own key, or declares it unbuilt", () => {
    for (const key of REPORT_KEYS) {
      const { path } = REPORTS[key];

      // `null` is "§53 named it and no ticket has written it"; anything else
      // is the key's own folder, which the type already guarantees. A report
      // filed under the wrong folder does not compile.
      expect(path === null || path === `/reports/${key}`, key).toBe(true);
    }
  });

  it("holds exactly two tiers, so a third is an addition rather than a boolean", () => {
    expectTypeOf<(typeof REPORT_TIERS)[number]>().toEqualTypeOf<"CORE" | "ADVANCED">();
  });
});

describe("the split #127 decided", () => {
  it("leaves every restatement of a §48 figure ungated", () => {
    for (const key of CORE) {
      expect(REPORTS[key].tier, key).toBe("CORE");
      // The one function that turns a tier into a gate. `null` and not a flag
      // that is always on: CODING_STANDARDS 5.2 would not let such a flag
      // exist, and a switch nobody throws is not a capability.
      expect(reportFlag(key), key).toBeNull();
    }
  });

  it("puts every analysis over history or record quality behind the flag", () => {
    for (const key of ADVANCED) {
      expect(REPORTS[key].tier, key).toBe("ADVANCED");
      expect(reportFlag(key), key).toBe(ADVANCED_REPORTS_FLAG);
    }
  });

  it("classifies residents-by-barangay as core, so it needs no capability", () => {
    // #127's own report, and the acceptance criterion "reachable with
    // `advanced_reports` off" begins here: the endpoint asks `reportFlag` and
    // there is nothing to await.
    expect(REPORTS["residents-by-barangay"].tier).toBe("CORE");
    expect(reportFlag("residents-by-barangay")).toBeNull();
  });

  it("names one flag and only ever that one", () => {
    const flags = new Set(REPORT_KEYS.map(reportFlag));

    expect(flags).toEqual(new Set([null, ADVANCED_REPORTS_FLAG]));
  });
});

describe("what a reader is offered on the index", () => {
  it("offers the core reports that exist to a municipality without the capability", () => {
    const offered = availableReports({ advanced: false });

    // §53's six core reports, in §53's own order — the five #129 built and
    // #127's. Written out rather than derived from `REPORTS`, so a report that
    // quietly changed tier or acquired a path fails here rather than being
    // compared against itself.
    expect(offered.map((report) => report.key)).toEqual([
      "residents-by-barangay",
      "minors-by-barangay",
      "senior-citizens-by-barangay",
      "residents-by-age-group",
      "residents-by-sex",
      "residents-by-civil-status",
    ]);
    // Absent rather than disabled: an advanced report is not in the list at
    // all for a tenant the rollout has not reached (§33, §63).
    expect(offered.every((report) => report.tier === "CORE")).toBe(true);
  });

  it("omits a report §53 named that no ticket has built yet", () => {
    const withCapability = availableReports({ advanced: true });

    // A `null` path is this build rather than a capability or a permission:
    // there is nothing to link at, so there is no entry.
    expect(withCapability.every((report) => report.path !== null)).toBe(true);

    for (const key of REPORT_KEYS) {
      if (REPORTS[key].path === null) {
        expect(withCapability.map((report) => report.key), key).not.toContain(key);
      }
    }
  });

  it("keeps §53's order, so the index does not reshuffle between tenants", () => {
    for (const advanced of [false, true]) {
      const offered = availableReports({ advanced }).map((report) => report.key);

      // §53's order and not the tuple's, which is the same thing only because
      // the tuple is §53's — asserted against the specification's list so a
      // reordering of the tuple fails here as well as above.
      expect(offered).toEqual(SECTION_53.filter((key) => offered.includes(key)));
    }
  });

  it("never offers more without the capability than with it", () => {
    const without = availableReports({ advanced: false }).map((report) => report.key);
    const with_ = availableReports({ advanced: true }).map((report) => report.key);

    // The flag can only ever add. It grants no permission either way
    // (CODING_STANDARDS 1.5) — who may run a report is `org:report:read`, and
    // this list is not authorization.
    expect(with_).toEqual(expect.arrayContaining(without));
    expect(with_.length).toBeGreaterThanOrEqual(without.length);
  });
});

/**
 * `reportOffered` is what a report's own page 404s on
 * (`reportPageAccess` in `src/app/reports/access.ts`), and the index lists
 * from `availableReports`. They must answer the same question about every
 * report, under both states of the capability — an index offering a report
 * whose page 404s, or hiding one whose page renders, is the drift the review
 * of #127 found when the page carried its own copy of the rule.
 *
 * Exhaustive rather than sampled: ten keys times two capability states is
 * twenty cases, so there is no reason to test fewer.
 */
describe("the page and the index agree about every report", () => {
  const CAPABILITY_STATES = [false, true];

  it.each(CAPABILITY_STATES)(
    "offers exactly what the index lists, with the capability %s",
    (advanced) => {
      const listed = availableReports({ advanced }).map((report) => report.key);

      for (const key of REPORT_KEYS) {
        expect(reportOffered(key, { advanced })).toBe(listed.includes(key));
      }
    },
  );

  it("never offers a report §53 named that no ticket has built", () => {
    for (const key of REPORT_KEYS) {
      if (REPORTS[key].path === null) {
        expect(reportOffered(key, { advanced: true })).toBe(false);
        expect(reportOffered(key, { advanced: false })).toBe(false);
      }
    }
  });

  it("offers a built core report with the capability off", () => {
    // #127's acceptance criterion and #129's, as the page asks it: every core
    // report that has been built is reachable with `advanced_reports` off.
    // Exhaustive over the tier rather than named one by one, so the report
    // #131 or #133 builds is covered the moment it fills in a path.
    for (const key of REPORT_KEYS) {
      const report = REPORTS[key];

      if (report.tier === "CORE" && report.path !== null) {
        expect(reportOffered(key, { advanced: false }), key).toBe(true);
      }
    }

    expect(reportOffered("residents-by-barangay", { advanced: false })).toBe(true);
  });

  /**
   * #129's own acceptance criterion, stated over the five reports it built
   * rather than over the tier: all five are core, so all five are reachable
   * with the capability off given `org:report:read`, and none of them may
   * quietly become advanced.
   *
   * Named one by one on purpose. The loop above proves "every core report is
   * offered"; this proves "these five *are* core", which a loop over the tier
   * cannot — it would pass just as well if all five were reclassified.
   */
  it("classifies every report #129 built as core, reachable with the flag off", () => {
    const DEMOGRAPHIC_REPORTS = [
      "residents-by-age-group",
      "residents-by-sex",
      "residents-by-civil-status",
      "minors-by-barangay",
      "senior-citizens-by-barangay",
    ] as const;

    for (const key of DEMOGRAPHIC_REPORTS) {
      expect(REPORTS[key].tier, key).toBe("CORE");
      // The flag is genuinely *off* here rather than merely unasked, which is
      // the distinction #129 asked for: `advanced: false` is what a tenant the
      // rollout has not reached evaluates to.
      expect(reportOffered(key, { advanced: false }), key).toBe(true);
      expect(reportOffered(key, { advanced: true }), key).toBe(true);
      // And the tier decides there is no gate at all, which is what the
      // endpoint's authorizer reads (`src/app/api/reports/authorize.ts`).
      expect(reportFlag(key), key).toBeNull();
      expect(REPORTS[key].path, key).toBe(`/reports/${key}`);
    }
  });

  it("withholds a built advanced report until the municipality has the capability", () => {
    // Stated over the tier rather than over a key, because every advanced
    // report's `path` is still `null` in this build — this is the assertion
    // that will bite when #130 fills one in.
    for (const key of REPORT_KEYS) {
      const report = REPORTS[key];

      if (report.tier === "ADVANCED" && report.path !== null) {
        expect(reportOffered(key, { advanced: false })).toBe(false);
        expect(reportOffered(key, { advanced: true })).toBe(true);
      }
    }
  });

  it("never offers more without the capability than with it", () => {
    for (const key of REPORT_KEYS) {
      if (reportOffered(key, { advanced: false })) {
        expect(reportOffered(key, { advanced: true })).toBe(true);
      }
    }
  });
});
