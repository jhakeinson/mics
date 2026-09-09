import { describe, expect, expectTypeOf, it } from "vitest";

import {
  FEATURE_FLAGS,
  FEATURE_FLAG_DEFINITIONS,
  FEATURE_FLAG_KEYS,
  type FeatureFlagKey,
  featureFlagDefinition,
  isFeatureFlagKey,
} from "@/lib/feature-flags/registry";

/**
 * The registry is pure data, so it is tested without a database
 * (CODING_STANDARDS 8.1). What is worth asserting is the three things later
 * tickets rely on: the key set is §88's and is closed, every default is safe,
 * and delegability is declared per flag rather than decided at a call site.
 */

describe("the flag registry", () => {
  it("declares §88's five keys and no others", () => {
    expect([...FEATURE_FLAG_KEYS]).toEqual([
      "resident_registry",
      "advanced_reports",
      "bulk_import",
      "new_dashboard",
      "household_registry",
    ]);

    expect(Object.keys(FEATURE_FLAGS).sort()).toEqual([...FEATURE_FLAG_KEYS].sort());
    expect(FEATURE_FLAG_DEFINITIONS.map((flag) => flag.key)).toEqual([...FEATURE_FLAG_KEYS]);
  });

  it("closes the key set, so a misspelled key is a compile error", () => {
    expectTypeOf<FeatureFlagKey>().toEqualTypeOf<
      | "resident_registry"
      | "advanced_reports"
      | "bulk_import"
      | "new_dashboard"
      | "household_registry"
    >();

    // @ts-expect-error — the typo is the error. A flag nobody declared has no
    // default to fail safe to (§35), which is why the set is closed.
    const misspelled: FeatureFlagKey = "resident_regsitry";

    expect(isFeatureFlagKey(misspelled)).toBe(false);
  });

  it("gives every flag a safe default of off (CODING_STANDARDS 5.2)", () => {
    for (const flag of FEATURE_FLAG_DEFINITIONS) {
      expect(flag.defaultEnabled, flag.key).toBe(false);
    }
  });

  it("declares delegability on the flag, not at a call site (§36)", () => {
    const delegable = FEATURE_FLAG_DEFINITIONS.filter((flag) => flag.delegable).map(
      (flag) => flag.key,
    );

    // §36: selected municipality-level features may be delegated; system-level
    // flags stay platform controlled. This assertion is that decision, so
    // moving a flag across the line is a deliberate diff (CODING_STANDARDS 8.5).
    expect(delegable).toEqual(["advanced_reports", "bulk_import"]);

    expect(FEATURE_FLAGS.resident_registry.delegable).toBe(false);
    expect(FEATURE_FLAGS.household_registry.delegable).toBe(false);
    expect(FEATURE_FLAGS.new_dashboard.delegable).toBe(false);
  });

  it("describes every flag, so an administration screen has something to show", () => {
    for (const flag of FEATURE_FLAG_DEFINITIONS) {
      expect(flag.description.length, flag.key).toBeGreaterThan(0);
    }
  });
});

describe("recognising a key that arrived as a string", () => {
  it("accepts a declared key and narrows it", () => {
    const value: string = "bulk_import";

    expect(isFeatureFlagKey(value)).toBe(true);

    if (isFeatureFlagKey(value)) {
      expectTypeOf(value).toEqualTypeOf<FeatureFlagKey>();
    }
  });

  it("returns a sentinel rather than throwing for an undeclared one (2.1)", () => {
    expect(isFeatureFlagKey("retired_flag")).toBe(false);
    expect(featureFlagDefinition("retired_flag")).toBeNull();
    expect(featureFlagDefinition("bulk_import")).toBe(FEATURE_FLAGS.bulk_import);
  });

  it("is not fooled by an inherited property name", () => {
    // `Object.hasOwn`, not `in`: `"toString" in FEATURE_FLAGS` is true, and a
    // prototype property is not a flag.
    expect(isFeatureFlagKey("toString")).toBe(false);
    expect(isFeatureFlagKey("constructor")).toBe(false);
  });
});
