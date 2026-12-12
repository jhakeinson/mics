import { describe, expect, it } from "vitest";

import {
  FOREGROUND_ON_DARK,
  FOREGROUND_ON_LIGHT,
  hexToOklch,
  oklchDeclaration,
} from "@/modules/branding/colour";
import {
  brandingTokenDeclarations,
  type BrandPalette,
  type ColourRefusal,
  type TokenDeclarations,
} from "@/modules/branding/token-declarations";
import { DESIGN_TOKEN_NAMES, DESIGN_TOKEN_PAIRS } from "@/modules/branding/tokens";

import { declaredToken } from "../helpers/design-tokens-css";

/** A palette a municipality could plausibly choose, and does in the seed. */
const READABLE_PALETTE = {
  primaryColor: "#1d4ed8",
  secondaryColor: "#f1f5f9",
  accentColor: "#0f766e",
} as const;

function declarationsOf(palette: BrandPalette): TokenDeclarations {
  const result = brandingTokenDeclarations(palette);

  if (!result.ok) {
    throw new Error(`the palette was refused: ${JSON.stringify(result.refusals)}`);
  }

  return result.declarations;
}

function refusalsOf(palette: BrandPalette): readonly ColourRefusal[] {
  const result = brandingTokenDeclarations(palette);

  if (result.ok) {
    throw new Error("the palette was accepted");
  }

  return result.refusals;
}

describe("emitting a tenant's palette as token declarations", () => {
  // The acceptance criterion with teeth: a token added to the contract and not
  // to the emitter leaves that surface on the platform theme for a branded
  // tenant, which reads as a design bug rather than a missing token. Phase 1's
  // review caught exactly that for `--card` and `--popover`.
  it("declares every token in the contract, and nothing else", () => {
    expect(Object.keys(declarationsOf(READABLE_PALETTE)).sort()).toEqual(
      DESIGN_TOKEN_NAMES.map((token) => `--${token}`).sort(),
    );
  });

  // ADR-0025. The test above proves the emitted set *is* the contract, which
  // makes this one redundant only for as long as nobody adds `--chart-*` to
  // `DESIGN_TOKEN_NAMES` — and the whole point of the ADR is that somebody
  // will want to. Naming the five here means that edit fails against a test
  // citing the decision, rather than passing because the emitter was widened
  // to match.
  it.each(["chart-1", "chart-2", "chart-3", "chart-4", "chart-5"])(
    "leaves --%s on the platform theme, because charts are not tenant-scoped",
    (token) => {
      expect(declarationsOf(READABLE_PALETTE)).not.toHaveProperty(`--${token}`);
      expect(DESIGN_TOKEN_NAMES).not.toContain(token);
      // Still the platform theme's, so the chart has colours at all.
      expect(declaredToken(":root", token)).toBeDefined();
    },
  );

  // The other half of ADR-0025's split: `--sidebar-*` was provisional while
  // MICS had no navigation shell, and #45 brought all eight tokens into the
  // contract together so the sidebar paints in the municipality's identity.
  it("emits all eight --sidebar-* tokens derived from the municipality's palette (#45)", () => {
    const declarations = declarationsOf(READABLE_PALETTE);
    const sidebarTokens = Object.keys(declarations)
      .filter((token) => token.startsWith("--sidebar"))
      .sort();

    expect(sidebarTokens).toEqual([
      "--sidebar",
      "--sidebar-accent",
      "--sidebar-accent-foreground",
      "--sidebar-border",
      "--sidebar-foreground",
      "--sidebar-primary",
      "--sidebar-primary-foreground",
      "--sidebar-ring",
    ]);
    expect(declarations["--sidebar-primary"]).toBe(declarations["--primary"]);
    expect(declarations["--sidebar-primary-foreground"]).toBe(
      declarations["--primary-foreground"],
    );
    expect(declarations["--sidebar-accent"]).toBe(declarations["--accent"]);
    expect(declarations["--sidebar-accent-foreground"]).toBe(
      declarations["--accent-foreground"],
    );
    expect(declarations["--sidebar-border"]).toBe(declarations["--border"]);
    expect(declarations["--sidebar-ring"]).toBe(declarations["--ring"]);
  });

  it("declares every token as an oklch value", () => {
    for (const value of Object.values(declarationsOf(READABLE_PALETTE))) {
      expect(value).toMatch(/^oklch\([0-9. ]+\)$/);
    }
  });

  it("declares the administrator's colours as the brand tokens", () => {
    const declarations = declarationsOf(READABLE_PALETTE);

    expect(declarations["--primary"]).toBe(oklchDeclaration(hexToOklch("#1d4ed8")!));
    expect(declarations["--secondary"]).toBe(oklchDeclaration(hexToOklch("#f1f5f9")!));
    expect(declarations["--accent"]).toBe(oklchDeclaration(hexToOklch("#0f766e")!));
  });

  // CODING_STANDARDS 6.3: every surface in the contract arrives with a
  // foreground that is legible on it, derived rather than assumed.
  it.each(DESIGN_TOKEN_PAIRS)("pairs --$surface with a legible --$foreground", (pair) => {
    const declarations = declarationsOf(READABLE_PALETTE);

    expect([
      oklchDeclaration(FOREGROUND_ON_DARK),
      oklchDeclaration(FOREGROUND_ON_LIGHT),
    ]).toContain(declarations[`--${pair.foreground}`]);
  });

  // Danger is semantic rather than brand (§17.2 maps the three stored colours
  // and no more), so the emitted red is the platform theme's. Compared against
  // the stylesheet rather than restated, so the two cannot drift.
  it("declares the platform theme's own destructive colour", () => {
    expect(declarationsOf(READABLE_PALETTE)["--destructive"]).toBe(
      declaredToken(":root", "destructive"),
    );
  });

  it("is stable: the same palette declares the same values", () => {
    expect(declarationsOf(READABLE_PALETTE)).toEqual(declarationsOf(READABLE_PALETTE));
  });
});

describe("refusing a palette", () => {
  // CODING_STANDARDS 2.1 and 2.3: administrator-supplied text that is not a
  // colour is an expected condition, and it stops here rather than being
  // sanitised on its way into a stylesheet.
  it.each([
    "",
    "1d4ed8",
    "#1d4ed",
    "#1d4ed8; background: url(http://evil.test/x)",
    "expression(alert(1))",
    "var(--primary)",
  ])("refuses %s as the primary colour, naming the field", (value) => {
    expect(refusalsOf({ ...READABLE_PALETTE, primaryColor: value })).toEqual([
      { field: "primaryColor", message: expect.stringContaining("hex") },
    ]);
  });

  it("names every field that is not a colour, not only the first", () => {
    const refusals = refusalsOf({
      primaryColor: "not a colour",
      secondaryColor: "#f1f5f9",
      accentColor: "rgb(15, 118, 110)",
    });

    expect(refusals.map((refusal) => refusal.field)).toEqual(["primaryColor", "accentColor"]);
  });

  it("refuses a missing colour, because a branded tenant declares all of them", () => {
    expect(refusalsOf({}).map((refusal) => refusal.field)).toEqual([
      "primaryColor",
      "secondaryColor",
      "accentColor",
    ]);
  });

  // Story 7: the palette that would publish unreadable text is refused with an
  // explanation, rather than emitted and discovered by a resident.
  it("refuses a colour neither foreground can carry, and says so", () => {
    expect(refusalsOf({ ...READABLE_PALETTE, accentColor: "#808080" })).toEqual([
      { field: "accentColor", message: expect.stringContaining("readable") },
    ]);
  });
});
