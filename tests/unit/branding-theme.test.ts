import { describe, expect, it } from "vitest";

import { tenantThemeStyle } from "@/modules/branding/theme";
import {
  type BrandPalette,
  brandingTokenDeclarations,
} from "@/modules/branding/token-declarations";
import { DESIGN_TOKEN_NAMES } from "@/modules/branding/tokens";
import type { TenantBranding } from "@/modules/tenants/resolution";

/**
 * The decision the root layout delegates: whether this tenant's stored
 * branding becomes a style attribute at all (PRD §64.1, CODING_STANDARDS 6.4).
 *
 * Pure, so the three answers — a palette, no palette, an unusable palette —
 * are branches of a function rather than three browser runs. The browser suite
 * asserts the remaining thing this cannot: that the answer is in the first
 * painted frame.
 */

/** The palette the first seeded municipality carries. */
const SEEDED_PALETTE = {
  primaryColor: "#1d4ed8",
  secondaryColor: "#0f172a",
  accentColor: "#0e7490",
} as const;

/**
 * The resolver describes a row and the branding module describes what it
 * accepts, and the two agree structurally rather than by import — which is
 * what keeps the tenancy module from depending on the branding module for a
 * type. Nothing would fail if one side renamed a field, so the agreement is
 * pinned here: this map does not compile if either type's field names move.
 */
const FIELD_AGREEMENT: Readonly<Record<keyof BrandPalette, keyof TenantBranding>> = {
  primaryColor: "primaryColor",
  secondaryColor: "secondaryColor",
  accentColor: "accentColor",
};

describe("the palette the tenant resolver carries", () => {
  it("is the palette the emitter accepts, field for field", () => {
    expect(Object.entries(FIELD_AGREEMENT).every(([row, input]) => row === input)).toBe(
      true,
    );

    // And a row shaped as the resolver returns it emits, rather than merely
    // typechecking.
    // The chrome fields the same row carries (#38) take no part in the theme,
    // which is the point of spelling the whole row out here.
    const resolved: TenantBranding = {
      ...SEEDED_PALETTE,
      appName: null,
      logoUrl: null,
      faviconUrl: null,
      headerText: null,
      footerText: null,
    };

    expect(tenantThemeStyle(resolved)).toBeDefined();
  });
});

describe("a branded tenant", () => {
  it("becomes a custom property for every token in the contract", () => {
    const style = tenantThemeStyle(SEEDED_PALETTE);

    expect(Object.keys(style ?? {}).sort()).toEqual(
      DESIGN_TOKEN_NAMES.map((token) => `--${token}`).sort(),
    );
  });

  it("carries the same values the emitter produced, and no others", () => {
    const emitted = brandingTokenDeclarations(SEEDED_PALETTE);

    expect(emitted.ok).toBe(true);
    expect(tenantThemeStyle(SEEDED_PALETTE)).toEqual(
      emitted.ok ? emitted.declarations : undefined,
    );
  });
});

describe("a tenant the platform theme has to cover", () => {
  // Story 12: an absent branding row is an expected state, not a
  // half-configured one. No style attribute means `:root` decides, which is
  // the platform theme (§64.1) — the alternative would be unstyled markup.
  it("declares nothing when there is no branding row", () => {
    expect(tenantThemeStyle(null)).toBeUndefined();
    expect(tenantThemeStyle(undefined)).toBeUndefined();
  });

  it("declares nothing when the row has no colours yet", () => {
    expect(
      tenantThemeStyle({ primaryColor: null, secondaryColor: null, accentColor: null }),
    ).toBeUndefined();
  });

  it("declares nothing when only part of the palette was stored", () => {
    expect(
      tenantThemeStyle({ ...SEEDED_PALETTE, accentColor: null }),
    ).toBeUndefined();
  });

  // CODING_STANDARDS 2.3: a stored value that fails validation falls back to
  // the platform theme rather than reaching the stylesheet. The row is
  // administrator-supplied text and predates the validator that will guard the
  // form, so the emission path cannot assume it was ever checked.
  it.each([
    ["a value that is not hex", "not-a-colour"],
    ["a value carrying a second declaration", "#fff; content: url(evil)"],
    ["a value that closes the declaration", "#fff)"],
    ["a colour with an alpha channel", "#1d4ed8ff"],
  ])("declares nothing for %s", (_case, primaryColor) => {
    expect(tenantThemeStyle({ ...SEEDED_PALETTE, primaryColor })).toBeUndefined();
  });

  it("declares nothing for a colour that can carry no readable text", () => {
    // Mid-grey: neither the light nor the dark foreground clears WCAG AA on it.
    expect(
      tenantThemeStyle({ ...SEEDED_PALETTE, accentColor: "#808080" }),
    ).toBeUndefined();
  });
});
