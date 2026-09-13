import { describe, expect, expectTypeOf, it } from "vitest";

import { FEATURE_FLAG_ENVIRONMENTS } from "@/lib/feature-flags/environment";
import {
  featureFlagEnvironmentLabel,
  featureFlagLabel,
} from "@/lib/feature-flags/labels";
import {
  FEATURE_FLAGS,
  FEATURE_FLAG_KEYS,
  type FeatureFlagKey,
  delegableFeatureFlagKeys,
  isDelegableFeatureFlag,
  isFeatureFlagKey,
} from "@/lib/feature-flags/registry";

/**
 * The registry is pure data, so it is tested without a database
 * (CODING_STANDARDS 8.1). What is worth asserting is the three things later
 * tickets rely on: the key set is §88's and is closed, every default is safe,
 * and delegability is declared per flag rather than decided at a call site.
 */

describe("the flag registry", () => {
  it("declares §88's keys and no others", () => {
    expect([...FEATURE_FLAG_KEYS]).toEqual([
      "resident_registry",
      "advanced_reports",
      "bulk_import",
      "new_dashboard",
      "household_registry",
      // #92: §42's matching is a capability a municipality switches on, and
      // §88's list grows by a key being declared here and nowhere else.
      "duplicate_detection",
      // #116: §48's dashboard, and deliberately *not* `new_dashboard` — that
      // key means a redesign and is §29's worked example, so reusing it would
      // redefine the example and leave the redesign unnamed.
      "dashboard",
    ]);

    expect(Object.keys(FEATURE_FLAGS).sort()).toEqual([...FEATURE_FLAG_KEYS].sort());
  });

  it("closes the key set, so a misspelled key is a compile error", () => {
    expectTypeOf<FeatureFlagKey>().toEqualTypeOf<
      | "resident_registry"
      | "advanced_reports"
      | "bulk_import"
      | "new_dashboard"
      | "household_registry"
      | "duplicate_detection"
      | "dashboard"
    >();

    // @ts-expect-error — the typo is the error. A flag nobody declared has no
    // default to fail safe to (§35), which is why the set is closed.
    const misspelled: FeatureFlagKey = "resident_regsitry";

    expect(isFeatureFlagKey(misspelled)).toBe(false);
  });

  it("indexes each definition under its own key", () => {
    for (const key of FEATURE_FLAG_KEYS) {
      // The mapped type makes a definition filed under the wrong key a
      // compile error; this is the runtime half of the same claim.
      expect(FEATURE_FLAGS[key].key).toBe(key);
    }
  });

  it("gives every flag a safe default of off (CODING_STANDARDS 5.2)", () => {
    for (const key of FEATURE_FLAG_KEYS) {
      expect(FEATURE_FLAGS[key].defaultEnabled, key).toBe(false);
    }
  });

  it("declares delegability on the flag, not at a call site (§36)", () => {
    const delegable = FEATURE_FLAG_KEYS.filter((key) => FEATURE_FLAGS[key].delegable);

    // §36: selected municipality-level features may be delegated; system-level
    // flags stay platform controlled. This assertion is that decision, so
    // moving a flag across the line is a deliberate diff (CODING_STANDARDS 8.5).
    expect([...delegable]).toEqual([
      "advanced_reports",
      "bulk_import",
      // #92: whether the registry interrupts a clerk with a possible duplicate
      // is that municipality's own operational choice, and enabling it changes
      // nothing outside the tenant.
      "duplicate_detection",
    ]);

    expect(FEATURE_FLAGS.resident_registry.delegable).toBe(false);
    expect(FEATURE_FLAGS.household_registry.delegable).toBe(false);
    expect(FEATURE_FLAGS.new_dashboard.delegable).toBe(false);
    // #116: §29's controlled release is the platform deciding which tenants
    // are in it, and §48's dashboard is what that release is about — so the
    // rollout is not a municipality's to adopt for itself.
    expect(FEATURE_FLAGS.dashboard.delegable).toBe(false);
  });

  it("derives the delegable key list from the definitions (§36, #52)", () => {
    // Derived and not restated: the delegated surface reads this, so a list
    // kept beside the definitions would be the copy that failed to be updated.
    expect(delegableFeatureFlagKeys()).toEqual(
      FEATURE_FLAG_KEYS.filter((key) => FEATURE_FLAGS[key].delegable),
    );
  });

  it("reads delegability at the call, so a registry change is enough (#52)", () => {
    const definition = FEATURE_FLAGS.new_dashboard as { delegable: boolean };
    const declared = definition.delegable;

    expect(isDelegableFeatureFlag("new_dashboard")).toBe(false);
    expect(delegableFeatureFlagKeys()).not.toContain("new_dashboard");

    // The registry change the delegated surface is meant to be enough for,
    // made here as the smallest possible version of it.
    definition.delegable = true;

    try {
      expect(isDelegableFeatureFlag("new_dashboard")).toBe(true);
      expect(delegableFeatureFlagKeys()).toContain("new_dashboard");
    } finally {
      // Restored to what the registry declared, not to a literal: this test
      // must not be the thing that decides what the flag is.
      definition.delegable = declared;
    }
  });

  it("answers an undeclared key and a platform-controlled one alike (§36)", () => {
    // One predicate, so the delegated surface cannot come to report the two
    // differently and disclose which platform flags exist
    // (CODING_STANDARDS 7.2).
    expect(isDelegableFeatureFlag("household_registry")).toBe(false);
    expect(isDelegableFeatureFlag("hosuehold_registry")).toBe(false);
    expect(isDelegableFeatureFlag("advanced_reports")).toBe(true);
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
  });

  it("is not fooled by an inherited property name", () => {
    // `Object.hasOwn`, not `in`: `"toString" in FEATURE_FLAGS` is true, and a
    // prototype property is not a flag.
    expect(isFeatureFlagKey("toString")).toBe(false);
    expect(isFeatureFlagKey("constructor")).toBe(false);
  });
});

/**
 * Ticket #53: what an administration screen calls a flag.
 *
 * Derived from the key rather than kept as a table beside the registry, so a
 * new key in §88 arrives on both screens with a readable name instead of one
 * of them showing a snake-cased identifier. What is pinned here is that every
 * declared key gets one, not the wording of any particular label.
 */
describe("a flag's label", () => {
  it("exists for every declared key", () => {
    for (const key of FEATURE_FLAG_KEYS) {
      const label = featureFlagLabel(key);

      expect(label).not.toContain("_");
      expect(label.charAt(0)).toBe(label.charAt(0).toUpperCase());
    }
  });

  it("is the key's own words, so the PRD's vocabulary survives (9.3)", () => {
    expect(featureFlagLabel("household_registry")).toBe("Household registry");
    expect(featureFlagLabel("bulk_import")).toBe("Bulk import");
  });

  it("leaves an environment spellable as the variable that sets it (§30)", () => {
    for (const environment of FEATURE_FLAG_ENVIRONMENTS) {
      expect(featureFlagEnvironmentLabel(environment).toLowerCase()).toBe(environment);
    }
  });
});
