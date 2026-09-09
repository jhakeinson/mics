import { describe, expect, it } from "vitest";

import { declaredToken } from "../helpers/design-tokens-css";

import {
  FOREGROUND_ON_DARK,
  FOREGROUND_ON_LIGHT,
  hexToOklch,
  readableForeground,
  oklchDeclaration,
  oklchToHex,
  tokenColour,
} from "@/modules/branding/colour";

describe("reading an administrator's hex colour", () => {
  // §19 captures branding as hex, and §17.2 lets nothing else reach a style
  // declaration. Both CSS shorthand and full form are in circulation on a
  // colour picker, so both are accepted.
  it.each(["#0f172a", "#0F172A", "#abc", "#ABC"])("accepts %s", (value) => {
    expect(hexToOklch(value)).not.toBeNull();
  });

  // CODING_STANDARDS 2.1: administrator-supplied text is untrusted input, so a
  // malformed value is a sentinel rather than an exception.
  it.each([
    "",
    " ",
    "0f172a",
    "#0f172",
    "#0f172ag",
    "#0f172a0",
    "#0f172a00",
    "rgb(15, 23, 42)",
    "red",
  ])("refuses %s", (value) => {
    expect(hexToOklch(value)).toBeNull();
  });

  // §17.2, CODING_STANDARDS 2.3: the value is interpolated into a style
  // declaration, so anything that could end one, open a function or name a
  // legacy CSS expression is refused here rather than sanitised later.
  it.each([
    "#0f172a; background: url(http://evil.test/x)",
    "#0f172a)",
    "#0f172a; }",
    "url(http://evil.test/x)",
    "expression(alert(1))",
    "var(--primary)",
    "#0f172a/**/",
    "#0f172a\n",
  ])("refuses %s, which is crafted to escape a declaration", (value) => {
    expect(hexToOklch(value)).toBeNull();
  });
});

/**
 * Expected coordinates come from the published `oklch()` values of the sRGB
 * primaries, not from running the conversion — a test that recomputed them the
 * way the module does could never disagree with it.
 */
describe("hex in the token colour space", () => {
  it.each([
    ["#ffffff", 1, 0, 0],
    ["#000000", 0, 0, 0],
    ["#808080", 0.5999, 0, 0],
    ["#ff0000", 0.6279, 0.2576, 29.23],
    ["#00ff00", 0.8664, 0.2948, 142.5],
    ["#0000ff", 0.452, 0.3132, 264.05],
  ])("converts %s", (hex, lightness, chroma, hue) => {
    const colour = hexToOklch(hex);

    expect(colour).not.toBeNull();
    expect(colour?.lightness).toBeCloseTo(lightness, 3);
    expect(colour?.chroma).toBeCloseTo(chroma, 3);
    if (chroma > 0) {
      expect(colour?.hue).toBeCloseTo(hue, 1);
    }
  });

  it("declares a colour as an oklch triple", () => {
    expect(oklchDeclaration(tokenColour(0.5, 0.1, 250))).toBe("oklch(0.5 0.1 250)");
  });

  it("is stable: the same hex declares the same value", () => {
    expect(oklchDeclaration(hexToOklch("#1d4ed8")!)).toBe(
      oklchDeclaration(hexToOklch("#1D4ED8")!),
    );
  });

  // The stated tolerance: a hex colour survives the round trip to the same
  // 8-bit sRGB value, within one step per channel. Emission rounds the
  // declaration, so the trip is taken through the rounded coordinates the
  // stylesheet actually receives.
  it.each([
    "#000000",
    "#ffffff",
    "#1d4ed8",
    "#0bc6d6",
    "#00fa13",
    "#7f1d1d",
    "#fef3c7",
    "#123456",
    "#abcdef",
    "#010203",
    "#fdfefe",
    "#09eee4",
  ])("round-trips %s within a channel step", (hex) => {
    const round = oklchToHex(hexToOklch(hex)!);

    for (let channel = 0; channel < 3; channel += 1) {
      const start = 1 + channel * 2;
      const before = Number.parseInt(hex.slice(start, start + 2), 16);
      const after = Number.parseInt(round.slice(start, start + 2), 16);

      expect(Math.abs(before - after)).toBeLessThanOrEqual(1);
    }
  });
});

/**
 * CODING_STANDARDS 6.3 and story 7. The expectations are the readable answer a
 * person would give looking at the pair — a dark navy takes light text, a pale
 * cream takes dark text — rather than the contrast arithmetic run twice.
 */
describe("pairing a surface with a readable foreground", () => {
  it.each(["#000000", "#1d4ed8", "#7f1d1d", "#0f766e", "#4b5563", "#2563eb"])(
    "carries light text on %s",
    (hex) => {
      expect(readableForeground(hexToOklch(hex)!)).toEqual(FOREGROUND_ON_DARK);
    },
  );

  it.each(["#ffffff", "#fef3c7", "#22c55e", "#9ca3af", "#e2e8f0", "#facc15"])(
    "carries dark text on %s",
    (hex) => {
      expect(readableForeground(hexToOklch(hex)!)).toEqual(FOREGROUND_ON_LIGHT);
    },
  );

  // The borderline pairs, which are the ones a threshold gets wrong: both sit
  // within a few hundredths of WCAG AA's 4.5:1.
  it.each(["#c026d3", "#737373"])("carries light text on %s, which only just clears it", (hex) => {
    expect(readableForeground(hexToOklch(hex)!)).toEqual(FOREGROUND_ON_DARK);
  });

  it("carries dark text on the next step lighter, which only just clears it", () => {
    expect(readableForeground(hexToOklch("#818181")!)).toEqual(FOREGROUND_ON_LIGHT);
  });

  // Story 7: a mid-tone is the one thing neither foreground can carry, and an
  // unreadable palette must not be publishable.
  it.each(["#808080", "#7a7a7a", "#e11d48"])("refuses %s, which neither can carry", (hex) => {
    expect(readableForeground(hexToOklch(hex)!)).toBeNull();
  });
});

/** The `L` of an `oklch(L C H)` declaration in the platform theme. */
function declaredLightness(token: string): number {
  const declaration = declaredToken(":root", token);

  expect(declaration, `--${token} is missing from globals.css`).toBeDefined();
  return Number(/^oklch\(\s*([0-9.]+)/.exec(declaration ?? "")?.[1]);
}

/**
 * The colours this module spells out are the platform theme's, and the theme
 * lives in the stylesheet. Pinned against it so an edit there cannot leave a
 * branded tenant paired against a text colour the platform no longer uses —
 * on lightness, because these are the theme's colours as neutrals: the pairing
 * is decided on lightness alone, so borrowing the theme's slight tint would
 * move the readability verdict with the hue.
 */
describe("the text colours the module pairs a surface against", () => {
  it("are the theme's own text lightnesses", () => {
    expect(FOREGROUND_ON_LIGHT.lightness).toBe(declaredLightness("foreground"));
    expect(FOREGROUND_ON_DARK.lightness).toBe(declaredLightness("primary-foreground"));
  });
});
