import { describe, expect, it } from "vitest";

import {
  ADVANCED_REPORTS_FLAG,
  DEFAULT_RECENT_ACTIVITY_LIMIT,
  MAX_RECENT_ACTIVITY_LIMIT,
  recentActivityLimit,
} from "@/modules/reports";
import { FEATURE_FLAGS } from "@/lib/feature-flags/registry";

/**
 * §28's configuration for the gated capability, parsed at the boundary that
 * owns it (CODING_STANDARDS 2.4, 8.1).
 *
 * The accessor hands `config` back as `unknown` and unparsed on purpose, so
 * every reading of the column happens somewhere like this — and the readings
 * that matter are the malformed ones: the row is JSONB, written by §36's API,
 * by an earlier release, or by hand.
 */
describe("the capability §53's reports are gated on", () => {
  it("is a key §88 declares", () => {
    // The `satisfies` in the source makes this a compile error too. Asserted
    // as well because the whole gate is a string comparison underneath: a key
    // the registry does not declare would evaluate to §35's failsafe `false`
    // and read as a capability nobody ever switched on.
    expect(FEATURE_FLAGS[ADVANCED_REPORTS_FLAG]?.key).toBe(ADVANCED_REPORTS_FLAG);
  });

  it("is one §36 may delegate, which is what `/reports` being absent needs", () => {
    // A municipality-level flag, so it can be on for one tenant and off for
    // the next (§29) — which is what `tests/e2e/feature-flag-gating.spec.ts`
    // browses, and the half of #54's demonstration that stayed here when
    // #102 ungated the audit trail (ADR-0023).
    expect(FEATURE_FLAGS[ADVANCED_REPORTS_FLAG].delegable).toBe(true);
  });
});

describe("the panel's configured size", () => {
  it("takes the number the configuration names", () => {
    expect(recentActivityLimit({ recentActivityLimit: 12 })).toBe(12);
  });

  it("falls back to the platform's default when the row configures nothing", () => {
    for (const config of [null, undefined, {}, { defaultView: "table" }]) {
      expect(recentActivityLimit(config)).toBe(DEFAULT_RECENT_ACTIVITY_LIMIT);
    }
  });

  it("falls back rather than throwing on a value nobody checked", () => {
    // Every one of these is reachable: a string where a number was meant, a
    // fraction, a negative, a JSON scalar in a JSONB column.
    for (const config of [
      { recentActivityLimit: "12" },
      { recentActivityLimit: 2.5 },
      { recentActivityLimit: 0 },
      { recentActivityLimit: -5 },
      { recentActivityLimit: null },
      "advanced_reports",
      42,
      [{ recentActivityLimit: 12 }],
    ]) {
      expect(recentActivityLimit(config)).toBe(DEFAULT_RECENT_ACTIVITY_LIMIT);
    }
  });

  it("refuses to be raised past the panel's own ceiling", () => {
    // The summary is a summary. A mistyped digit is not a licence to render a
    // thousand rows.
    expect(recentActivityLimit({ recentActivityLimit: MAX_RECENT_ACTIVITY_LIMIT })).toBe(
      MAX_RECENT_ACTIVITY_LIMIT,
    );
    expect(recentActivityLimit({ recentActivityLimit: MAX_RECENT_ACTIVITY_LIMIT + 1 })).toBe(
      DEFAULT_RECENT_ACTIVITY_LIMIT,
    );
  });
});
