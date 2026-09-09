import { describe, expect, it } from "vitest";

import { ROLE_TARGETING_KEY } from "@/lib/feature-flags/targeting";
import {
  delegatedFeatureFlagInput,
  writeFeatureFlagInput,
} from "@/modules/feature-flags/contract";

/**
 * The boundary §36's administration writes through (CODING_STANDARDS 2.4,
 * ticket #51).
 *
 * Pure, so every refusal is testable without a request, a database or a Clerk
 * grant (CODING_STANDARDS 8.1). The authorization half of the same surface is
 * `tests/integration/feature-flag-administration.test.ts`; this file is only
 * about what a super administrator may *say*.
 */

const ENVIRONMENT = "test";

const parse = (input: unknown) => writeFeatureFlagInput.safeParse(input);

describe("the environment (§30)", () => {
  it("accepts each of the four a deployment can declare itself as", () => {
    for (const environment of ["development", "test", "preview", "production"]) {
      expect(parse({ environment, enabled: true }).success).toBe(true);
    }
  });

  it("refuses one no deployment can name", () => {
    // A row written for `staging` could never be evaluated: nothing may
    // declare itself as one, so it is configuration with no reader.
    expect(parse({ environment: "staging", enabled: true }).success).toBe(false);
  });

  it("refuses a write that names no environment at all", () => {
    // Not defaulted to the deployment's own: §36 exists so an administrator in
    // production configures development, and a default would make the most
    // consequential write the easiest one to make by accident.
    expect(parse({ enabled: true }).success).toBe(false);
  });
});

describe("the configuration (§28)", () => {
  it("accepts an object of the feature's own parameters", () => {
    const result = parse({ environment: ENVIRONMENT, config: { maxImportRows: 5000 } });

    expect(result.success).toBe(true);
    expect(result.data?.config).toEqual({ maxImportRows: 5000 });
  });

  it("accepts null, which clears the parameters", () => {
    const result = parse({ environment: ENVIRONMENT, config: null });

    expect(result.success).toBe(true);
    // Distinguishable from not sending the field, which leaves it alone.
    expect(result.data).toHaveProperty("config", null);
  });

  it("refuses every JSON value that is not an object", () => {
    // All valid JSON, and every reader in the codebase treats each as absent
    // configuration — so storing one would be writing something that can only
    // ever be ignored.
    for (const config of [[], ["a"], "config", 5, true]) {
      expect(parse({ environment: ENVIRONMENT, config }).success).toBe(false);
    }
  });

  it("refuses the reserved targeting key smuggled inside it (ADR-0009)", () => {
    const result = parse({
      environment: ENVIRONMENT,
      config: { [ROLE_TARGETING_KEY]: ["org:municipal_admin"] },
    });

    // Two ways to write one key would let a single request set targeting and
    // clear it at once, and the winner would be whichever the merge applied
    // second.
    expect(result.success).toBe(false);
  });
});

describe("role targeting (§27)", () => {
  it("accepts the roles §21.2 declares", () => {
    const result = parse({
      environment: ENVIRONMENT,
      roles: ["org:municipal_admin", "org:barangay_employee"],
    });

    expect(result.success).toBe(true);
  });

  it("refuses a role nobody can hold", () => {
    // `resolveScope` reads an unrecognised role as no access, so targeting one
    // would be configuration that silently denies everybody.
    expect(parse({ environment: ENVIRONMENT, roles: ["org:mayor"] }).success).toBe(false);
    expect(parse({ environment: ENVIRONMENT, roles: ["super_admin"] }).success).toBe(false);
  });

  it("tells the empty list apart from removing the targeting", () => {
    // `[]` targets nobody, which is how a capability is staged; `null` removes
    // the layer so the one below stands for everybody.
    expect(parse({ environment: ENVIRONMENT, roles: [] }).data?.roles).toEqual([]);
    expect(parse({ environment: ENVIRONMENT, roles: null }).data).toHaveProperty("roles", null);
  });
});

describe("the patch as a whole", () => {
  it("refuses one that names nothing to change", () => {
    // It would append an audit row describing no change (§46).
    expect(parse({ environment: ENVIRONMENT }).success).toBe(false);
  });

  it("refuses a body that is not an object at all", () => {
    for (const body of [undefined, null, "enabled", []]) {
      expect(parse(body).success).toBe(false);
    }
  });

  it("carries no municipality: the route says which layer is being written", () => {
    const result = parse({
      environment: ENVIRONMENT,
      enabled: true,
      municipalityId: "0195a1b2-c3d4-7abc-8def-0123456789ab",
    });

    expect(result.success).toBe(true);
    // Stripped rather than honoured, so a body cannot redirect a write at the
    // global default to one tenant's row or the reverse.
    expect(result.data).not.toHaveProperty("municipalityId");
  });
});

/**
 * The delegated boundary (#52): what a *municipal* administrator may say about
 * a flag for their own municipality.
 *
 * Narrower than the platform contract above, and every omission is §36's
 * line — "not all flags should be exposed to municipal administrators", and
 * the rollout plan is not theirs to write.
 */
describe("what a municipality may say about its own flag (§36, #52)", () => {
  const parseDelegated = (input: unknown) => delegatedFeatureFlagInput.safeParse(input);

  it("accepts adopting a capability, and dropping one", () => {
    expect(parseDelegated({ enabled: true }).success).toBe(true);
    expect(parseDelegated({ enabled: false }).success).toBe(true);
  });

  it("refuses a body that changes nothing", () => {
    // A request saying nothing would append an audit row describing no change
    // (§46).
    expect(parseDelegated({}).success).toBe(false);
  });

  it("names no environment, so §30's value stays the deployment's", () => {
    const parsed = parseDelegated({ enabled: true, environment: "production" });

    // Stripped rather than refused — zod drops what the schema does not name —
    // so a caller cannot reach production from another deployment by asking.
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ enabled: true });
  });

  it("names no role targeting and no configuration", () => {
    // §27's targeting is the platform's rollout plan (ADR-0009), and §28's
    // parameters belong to the feature that owns the key. Both are dropped,
    // and the write is the one field that is left.
    const parsed = parseDelegated({
      enabled: true,
      [ROLE_TARGETING_KEY]: ["org:municipal_admin"],
      config: { maxImportRows: 5000 },
    });

    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ enabled: true });
  });

  it("refuses a value that is not a boolean", () => {
    expect(parseDelegated({ enabled: "true" }).success).toBe(false);
    expect(parseDelegated({ enabled: null }).success).toBe(false);
  });

  it("names no municipality, because the hostname does (CODING_STANDARDS 1.1)", () => {
    const parsed = parseDelegated({
      enabled: true,
      municipalityId: "0f8fad5b-d9cb-469f-a165-70867728950e",
    });

    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ enabled: true });
  });
});
