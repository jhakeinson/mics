import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type {
  EnvironmentRolloutPayload,
  FeatureFlagSummaryPayload,
} from "@/app/api/platform/feature-flags/payload";

/**
 * Ticket #53 (PRD §36, §63, CODING_STANDARDS 1.6): what the platform's
 * administration screens render, and what they render *instead* for a caller
 * who may only read.
 *
 * Server-rendered markup, because that is what the acceptance criterion is
 * about: "a caller lacking the authority sees the page render something other
 * than the form". The controls are absent from the response rather than
 * disabled in the browser. The routes behind them refuse the write either way
 * — `tests/integration/feature-flag-administration.test.ts` is the half that
 * proves it, and this file deliberately proves nothing about enforcement.
 */

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));

const { FeatureFlagIndex } = await import("@/app/platform/feature-flags/flag-index");
const { FeatureFlagRollout } = await import("@/app/platform/feature-flags/[key]/rollout");

const SAN_ROQUE_ID = "0192f0e1-4c2a-7f3b-8a11-000000000001";
const BAYAN_ID = "0192f0e1-4c2a-7f3b-8a11-000000000002";

const OFF = {
  enabled: false,
  config: null,
  roles: null,
  layer: "REGISTRY_DEFAULT" as const,
  updatedAt: null,
};

const SUMMARY: FeatureFlagSummaryPayload = {
  key: "household_registry",
  delegable: false,
  municipalities: 2,
  environments: [
    {
      environment: "development",
      default: { ...OFF, enabled: true, layer: "GLOBAL" },
      overrides: 0,
      enabled: 2,
    },
    { environment: "test", default: OFF, overrides: 0, enabled: 0 },
    { environment: "preview", default: OFF, overrides: 0, enabled: 0 },
    { environment: "production", default: OFF, overrides: 1, enabled: 1 },
  ],
};

const DELEGABLE: FeatureFlagSummaryPayload = { ...SUMMARY, key: "bulk_import", delegable: true };

/** One environment's rollout, which is what the page hands the component now
 * that the environment is settled in the URL (CODING_STANDARDS 6.5). */
const ENVIRONMENT: EnvironmentRolloutPayload = {
  environment: "production",
  default: {
    ...OFF,
    config: { maxImportRows: 5000, roles: ["org:municipal_admin"] },
    roles: ["org:municipal_admin"],
  },
  municipalities: [
    {
      id: SAN_ROQUE_ID,
      name: "San Roque",
      status: "ACTIVE",
      overridden: true,
      state: { ...OFF, enabled: true, layer: "MUNICIPALITY" },
    },
    {
      id: BAYAN_ID,
      name: "Bayan ng Liwanag",
      status: "ARCHIVED",
      overridden: false,
      state: OFF,
    },
  ],
  enabledMunicipalityIds: [SAN_ROQUE_ID],
};

const index = (mayUpdate: boolean) =>
  renderToStaticMarkup(<FeatureFlagIndex initial={[SUMMARY, DELEGABLE]} mayUpdate={mayUpdate} />);

const rollout = (mayUpdate: boolean) =>
  renderToStaticMarkup(
    <FeatureFlagRollout
      flagKey="household_registry"
      environment={ENVIRONMENT}
      mayUpdate={mayUpdate}
    />,
  );

describe("the flag index", () => {
  it("shows each flag's global default in each of §30's environments", () => {
    const markup = index(true);

    expect(markup).toContain("Household registry");
    expect(markup).toContain("Development");
    expect(markup).toContain("Production");
    // The default that is on, and the three that are not.
    expect(markup.match(/>On</g)).toHaveLength(2);
  });

  it("says how far the rollout has got, rather than leaving a fraction to read", () => {
    const markup = index(true);

    expect(markup).toContain("All 2 municipalities");
    expect(markup).toContain("1 of 2 municipalities");
    expect(markup).toContain("No municipalities<");
  });

  it("says which flags a municipality may choose for itself (§36)", () => {
    const markup = index(true);

    expect(markup).toContain("Platform controlled");
    expect(markup).toContain("Municipality may choose");
  });

  it("links each environment to the municipalities it is about", () => {
    // The count is the glance; the names are one click away, in the
    // environment the row is about (CODING_STANDARDS 6.5).
    expect(index(true)).toContain(
      "/platform/feature-flags/household_registry?environment=production",
    );
  });

  it("offers the one-action withdrawal §36 asks for", () => {
    // The global default that is on can be turned off from here, without a
    // release and without opening the flag's own page.
    expect(index(true)).toContain("Turn off");
  });

  it("renders no control at all for a caller who may only read (§63)", () => {
    const markup = index(false);

    expect(markup).not.toContain("Turn off");
    expect(markup).not.toContain("Turn on");
    // The rollout it may read is still there.
    expect(markup).toContain("All 2 municipalities");
  });
});

describe("one flag's rollout", () => {
  it("names every municipality and which of them have it on (§36)", () => {
    const markup = rollout(true);

    expect(markup).toContain("San Roque");
    expect(markup).toContain("Bayan ng Liwanag");
    expect(markup).toContain("1 of 2 have it on");
  });

  it("distinguishes a tenant's own override from the inherited default (§29)", () => {
    const markup = rollout(true);

    expect(markup).toContain("Own override");
    expect(markup).toContain("Inherited");
  });

  it("marks a municipality that is no longer served (§47)", () => {
    expect(rollout(true)).toContain("ARCHIVED");
  });

  it("shows §27's targeting without offering to edit it", () => {
    const markup = rollout(true);

    expect(markup).toContain("org:municipal_admin");
    expect(markup).toContain("Role targeting");
  });

  it("edits §28's configuration without the targeting stored beside it", () => {
    const markup = rollout(true);

    expect(markup).toContain("maxImportRows");
    expect(markup).toContain("Save configuration");
    // ADR-0009 stores targeting in the same column, and the contract refuses
    // it inside `config` — so it is not in the field that posts `config`.
    expect(markup).not.toMatch(/&quot;roles&quot;/);
  });

  it("renders neither a toggle nor an editable configuration for a reader (§63)", () => {
    const markup = rollout(false);

    expect(markup).not.toContain("Turn off");
    expect(markup).not.toContain("Turn on");
    expect(markup).not.toContain("Save configuration");
    expect(markup).toContain("readOnly");
    // What they may read is unaffected.
    expect(markup).toContain("San Roque");
    expect(markup).toContain("1 of 2 have it on");
  });
});
