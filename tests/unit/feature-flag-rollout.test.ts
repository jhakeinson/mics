import { describe, expect, it } from "vitest";

import { ROLE_TARGETING_KEY } from "@/lib/feature-flags/targeting";
import type { FeatureFlagRow } from "@/modules/feature-flags/repository";
import {
  featureFlagRollout,
  featureFlagSummaries,
  type RolloutMunicipality,
} from "@/modules/feature-flags/rollout";

/**
 * §36's rollout status as pure logic (CODING_STANDARDS 8.1, ticket #51): given
 * the rows and the register, which municipalities have this flag on.
 *
 * The route that fetches the arguments is
 * `tests/integration/feature-flag-administration.test.ts`. What is worth
 * asserting here is that the answer agrees with §29 — including for the
 * municipalities that have no row of their own, which are the ones a rollout
 * has not reached yet and the ones an inner join would have dropped.
 */

const KEY = "household_registry";
const UPDATED = new Date("2026-09-07T20:00:00.000Z");

const SAN_ROQUE: RolloutMunicipality = {
  id: "0195a1b2-c3d4-7abc-8def-000000000001",
  name: "San Roque",
  status: "ACTIVE",
};
const EXAMPLE_CITY: RolloutMunicipality = {
  id: "0195a1b2-c3d4-7abc-8def-000000000002",
  name: "Example City",
  status: "ACTIVE",
};

const MUNICIPALITIES = [SAN_ROQUE, EXAMPLE_CITY];

function row(overrides: Partial<FeatureFlagRow> = {}): FeatureFlagRow {
  return {
    id: "0195a1b2-c3d4-7abc-8def-0000000000ff",
    key: KEY,
    municipalityId: null,
    environment: "test",
    enabled: false,
    config: null,
    updatedAt: UPDATED,
    ...overrides,
  };
}

/** The environment every case below reads, out of the four §30 declares. */
const inTest = (rollout: ReturnType<typeof featureFlagRollout>) =>
  rollout.environments.find((environment) => environment.environment === "test")!;

describe("which municipalities have this flag on (§36)", () => {
  it("answers with the tenant that was switched on, and only it", () => {
    const rollout = featureFlagRollout(
      KEY,
      [row({ enabled: false }), row({ municipalityId: SAN_ROQUE.id, enabled: true })],
      MUNICIPALITIES,
    );

    expect(inTest(rollout).enabledMunicipalityIds).toEqual([SAN_ROQUE.id]);
  });

  it("counts a municipality with no row of its own as on when the global default is", () => {
    const rollout = featureFlagRollout(KEY, [row({ enabled: true })], MUNICIPALITIES);
    const environment = inTest(rollout);

    // The tenants a rollout has not touched are exactly the ones an inner join
    // would have dropped, and they are on: §29 says they inherit.
    expect(environment.enabledMunicipalityIds).toEqual([SAN_ROQUE.id, EXAMPLE_CITY.id]);
    expect(environment.municipalities.map((entry) => entry.overridden)).toEqual([false, false]);
    expect(environment.municipalities[0]!.state.layer).toBe("GLOBAL");
  });

  it("lets an override switch a tenant off under a global default that is on", () => {
    const rollout = featureFlagRollout(
      KEY,
      [row({ enabled: true }), row({ municipalityId: EXAMPLE_CITY.id, enabled: false })],
      MUNICIPALITIES,
    );
    const environment = inTest(rollout);

    expect(environment.enabledMunicipalityIds).toEqual([SAN_ROQUE.id]);
    expect(environment.municipalities[1]).toMatchObject({
      overridden: true,
      state: { enabled: false, layer: "MUNICIPALITY" },
    });
  });

  it("reads a key no row configures as the registry's safe default (§35)", () => {
    const rollout = featureFlagRollout(KEY, [], MUNICIPALITIES);
    const environment = inTest(rollout);

    expect(environment.default).toMatchObject({
      enabled: false,
      layer: "REGISTRY_DEFAULT",
      updatedAt: null,
    });
    expect(environment.enabledMunicipalityIds).toEqual([]);
  });

  it("keeps the four environments apart, so development can run ahead", () => {
    const rollout = featureFlagRollout(
      KEY,
      [row({ environment: "development", enabled: true }), row({ environment: "production" })],
      MUNICIPALITIES,
    );

    const byEnvironment = Object.fromEntries(
      rollout.environments.map((environment) => [
        environment.environment,
        environment.enabledMunicipalityIds.length,
      ]),
    );

    expect(byEnvironment).toEqual({ development: 2, test: 0, preview: 0, production: 0 });
  });
});

describe("what it says about §27's targeting", () => {
  it("reports the roles rather than applying them", () => {
    const rollout = featureFlagRollout(
      KEY,
      [row({ enabled: true, config: { [ROLE_TARGETING_KEY]: ["org:municipal_admin"] } })],
      MUNICIPALITIES,
    );
    const environment = inTest(rollout);

    // There is no actor here whose role the last layer could be applied for —
    // the administrator reading this is not any municipality's staff — so the
    // rollout says "on, targeted at" and shows both halves.
    expect(environment.default).toMatchObject({ enabled: true, roles: ["org:municipal_admin"] });
    expect(environment.enabledMunicipalityIds).toEqual([SAN_ROQUE.id, EXAMPLE_CITY.id]);
  });

  it("reads a malformed targeting value as none configured", () => {
    const rollout = featureFlagRollout(
      KEY,
      [row({ enabled: true, config: { [ROLE_TARGETING_KEY]: "org:municipal_admin" } })],
      MUNICIPALITIES,
    );

    // The same sentinel `parseRoleTargeting` returns: the column is JSONB, and
    // a value written by hand is an expected condition (CODING_STANDARDS 2.1).
    expect(inTest(rollout).default.roles).toBeNull();
  });

  it("shows an override inheriting the global configuration it did not replace", () => {
    const rollout = featureFlagRollout(
      KEY,
      [
        row({ enabled: false, config: { maxImportRows: 5000 } }),
        row({ municipalityId: SAN_ROQUE.id, enabled: true, config: null }),
      ],
      MUNICIPALITIES,
    );

    expect(inTest(rollout).municipalities[0]!.state).toMatchObject({
      enabled: true,
      layer: "MUNICIPALITY",
      config: { maxImportRows: 5000 },
    });
  });
});

describe("the summary across §88's registry", () => {
  it("names every declared key, configured or not", () => {
    const summaries = featureFlagSummaries([], MUNICIPALITIES);

    expect(summaries.map((summary) => summary.key)).toEqual([
      "resident_registry",
      "advanced_reports",
      "bulk_import",
      "new_dashboard",
      "household_registry",
      // #92: §42's matching, which a municipality switches on for itself.
      "duplicate_detection",
      // #116: §66's dashboard, which the platform switches on per municipality.
      "dashboard",
    ]);
  });

  it("counts the overrides and the municipalities the flag is on for", () => {
    const summaries = featureFlagSummaries(
      [row({ enabled: false }), row({ municipalityId: SAN_ROQUE.id, enabled: true })],
      MUNICIPALITIES,
    );
    const household = summaries.find((summary) => summary.key === KEY)!;
    const environment = household.environments.find((entry) => entry.environment === "test")!;

    expect(environment).toMatchObject({ overrides: 1, enabled: 1 });
    expect(household).toMatchObject({ municipalities: 2, delegable: false });
  });
});
