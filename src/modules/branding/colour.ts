/**
 * The one place a colour is converted (PRD §17.2, story 14).
 *
 * Branding is captured from administrators as hex (§19) and the design tokens
 * are declared in `oklch` (§64.1), so exactly one module knows both spellings.
 * A second converter would let hex input and the token colour space drift
 * apart, which shows up as a tenant's palette rendering almost right.
 *
 * Everything here is pure: no database, no request, no browser. That is what
 * lets the readability rules CODING_STANDARDS 6.3 demands be tested as
 * arithmetic rather than as a screenshot.
 *
 * This module is exempt from the colour-literal guard
 * (`tests/unit/colour-literals.test.ts`) because it is the module that spells
 * colours out: the hex grammar, and the black and white it pairs surfaces
 * against, are its subject matter rather than a hard-coded theme.
 */

/**
 * A colour in the token space, carrying the WCAG relative luminance it was
 * measured at.
 *
 * The luminance travels with the colour because it is what the foreground
 * pairing is decided on, and recomputing it from a rounded declaration would
 * answer a slightly different question than the administrator's input asked.
 */
export type TokenColour = {
  readonly lightness: number;
  readonly chroma: number;
  readonly hue: number;
  readonly relativeLuminance: number;
};

/**
 * Strict hex, anchored: `#rgb` or `#rrggbb`, nothing before or after.
 *
 * Anchoring is the whole defence. A value reaching a style declaration
 * (CODING_STANDARDS 2.3) must not be able to carry a `;`, a `)`, a `url(` or
 * an `expression` alongside a colour, and a pattern that merely *finds* hex in
 * a string would pass all four. Four- and eight-digit hex are refused with
 * them: an alpha channel makes the contrast arithmetic below depend on
 * whatever is painted underneath, so a translucent token could not be shown to
 * be readable.
 */
const HEX_COLOUR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

/** Linear-light or gamma-encoded sRGB, red green blue. */
type Channels = readonly [number, number, number];

/** `Array.prototype.map` loses the tuple's length, and the channels have one. */
function mapChannels(channels: Channels, transform: (channel: number) => number): Channels {
  return [transform(channels[0]), transform(channels[1]), transform(channels[2])];
}

/** The 0–1 sRGB channels of a validated hex colour. */
function channelsOf(hex: string): Channels {
  const digits = hex.slice(1);
  const wide = digits.length === 6 ? digits : digits.replace(/(.)/g, "$1$1");
  const byte = (channel: number) => Number.parseInt(wide.slice(channel * 2, channel * 2 + 2), 16);

  return mapChannels([byte(0), byte(1), byte(2)], (channel) => channel / 255);
}

/** sRGB's transfer function, undone. Contrast and oklch are both linear-light. */
function toLinear(channel: number): number {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

function toGamma(channel: number): number {
  return channel <= 0.0031308 ? channel * 12.92 : 1.055 * channel ** (1 / 2.4) - 0.055;
}

/** WCAG 2.1's relative luminance, from linear-light sRGB. */
function relativeLuminance([red, green, blue]: Channels): number {
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

/**
 * Björn Ottosson's Oklab matrices, as published. They are quoted to their full
 * precision on purpose: rounding them moves a converted colour by more than
 * the rounding of the declaration itself.
 */
function linearToOklch(linear: Channels): Omit<TokenColour, "relativeLuminance"> {
  const [red, green, blue] = linear;

  const long = Math.cbrt(0.4122214708 * red + 0.5363325363 * green + 0.0514459929 * blue);
  const medium = Math.cbrt(0.2119034982 * red + 0.6806995451 * green + 0.1073969566 * blue);
  const short = Math.cbrt(0.0883024619 * red + 0.2817188376 * green + 0.6299787005 * blue);

  const lightness = 0.2104542553 * long + 0.793617785 * medium - 0.0040720468 * short;
  const a = 1.9779984951 * long - 2.428592205 * medium + 0.4505937099 * short;
  const b = 0.0259040371 * long + 0.7827717662 * medium - 0.808675766 * short;

  const chroma = Math.hypot(a, b);
  const hue = chroma === 0 ? 0 : ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;

  return {
    lightness: round(lightness, LIGHTNESS_DECIMALS),
    chroma: round(chroma, CHROMA_DECIMALS),
    hue: round(hue, HUE_DECIMALS),
  };
}

function oklchToLinear(colour: Omit<TokenColour, "relativeLuminance">): Channels {
  const radians = (colour.hue * Math.PI) / 180;
  const a = colour.chroma * Math.cos(radians);
  const b = colour.chroma * Math.sin(radians);

  const long = (colour.lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const medium = (colour.lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const short = (colour.lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;

  return [
    4.0767416621 * long - 3.3077115913 * medium + 0.2309699292 * short,
    -1.2684380046 * long + 2.6097574011 * medium - 0.3413193965 * short,
    -0.0041960863 * long - 0.7034186147 * medium + 1.707614701 * short,
  ];
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/**
 * The precision a declaration is rounded to.
 *
 * The tolerance promised to a caller is one 8-bit channel step, and these
 * decimals are what keeps it: sampling the sRGB cube at this precision finds
 * no colour that moves at all, where four decimals of chroma loses a step and
 * one decimal of hue loses three — visible on a large flat surface.
 */
const LIGHTNESS_DECIMALS = 5;
const CHROMA_DECIMALS = 5;
const HUE_DECIMALS = 2;

function round(value: number, decimals: number): number {
  return Number(value.toFixed(decimals));
}

/**
 * An administrator's hex colour in the token space, or `null` when the value
 * is not a colour (CODING_STANDARDS 2.1 — malformed input is expected).
 */
export function hexToOklch(value: string): TokenColour | null {
  if (!HEX_COLOUR.test(value)) {
    return null;
  }

  const linear = mapChannels(channelsOf(value), toLinear);

  return { ...linearToOklch(linear), relativeLuminance: relativeLuminance(linear) };
}

/**
 * A colour built directly in the token space — the neutral surfaces a palette
 * implies rather than states, which have no hex to come from.
 */
export function tokenColour(
  unroundedLightness: number,
  unroundedChroma: number,
  unroundedHue: number,
): TokenColour {
  const lightness = round(unroundedLightness, LIGHTNESS_DECIMALS);
  const chroma = round(unroundedChroma, CHROMA_DECIMALS);
  const hue = round(unroundedHue, HUE_DECIMALS);
  const linear = mapChannels(oklchToLinear({ lightness, chroma, hue }), (channel) =>
    clamp(channel, 0, 1),
  );

  return { lightness, chroma, hue, relativeLuminance: relativeLuminance(linear) };
}

/**
 * The inverse conversion, which is how the round trip is held stable: a hex
 * value that survives `hexToOklch` and comes back changed means the matrices
 * or the declaration's precision have drifted.
 */
export function oklchToHex(colour: TokenColour): string {
  const digits = oklchToLinear(colour)
    .map((channel) => Math.round(clamp(toGamma(clamp(channel, 0, 1)), 0, 1) * 255))
    .map((channel) => channel.toString(16).padStart(2, "0"))
    .join("");

  return `#${digits}`;
}

/**
 * The colour as it appears inside a style declaration.
 *
 * The only place a token value is spelled, so a caller never assembles CSS out
 * of a colour's parts — the reason nothing but a validated colour can reach a
 * stylesheet (CODING_STANDARDS 2.3).
 */
export function oklchDeclaration(colour: TokenColour): string {
  return `oklch(${colour.lightness} ${colour.chroma} ${colour.hue})`;
}

/**
 * WCAG 2.1 AA for normal-weight text (§17.2, CODING_STANDARDS 6.3). Token
 * values colour button labels and badge text, not headings alone, so the
 * large-text allowance of 3:1 is not the bar to clear.
 */
export const WCAG_AA_CONTRAST = 4.5;

/**
 * The two foregrounds a surface may be paired with: the theme's off-black and
 * off-white, as neutrals.
 *
 * They are the design system's text colours, which is why the choice is
 * between these two and not between `#000` and `#fff` — pure black on a
 * municipality's primary is not a colour this interface uses anywhere else.
 * It also makes the rule bite: every opaque colour clears 4.5:1 against pure
 * black or pure white by construction, so a refusal stated against those could
 * never fire and story 7's unreadable palette would be publishable.
 */
export const FOREGROUND_ON_DARK: TokenColour = tokenColour(0.985, 0, 0);
export const FOREGROUND_ON_LIGHT: TokenColour = tokenColour(0.21, 0, 0);

/**
 * The platform theme's own red, as `:root` declares `--destructive` in
 * `src/app/globals.css`.
 *
 * It lives here rather than with the emitter because this is the module the
 * colour-literal guard exempts: danger is semantic and a municipality does not
 * choose it (§17.2 maps the three stored colours and no more), so it is a
 * colour spelled out, and every colour spelled out is spelled here.
 * `tests/unit/branding-token-declarations.test.ts` holds it against the
 * stylesheet so the two cannot drift.
 */
export const DESTRUCTIVE: TokenColour = tokenColour(0.577, 0.222, 27.3);

/** WCAG 2.1's contrast ratio between two colours. */
function contrastRatio(one: TokenColour, other: TokenColour): number {
  const lighter = Math.max(one.relativeLuminance, other.relativeLuminance);
  const darker = Math.min(one.relativeLuminance, other.relativeLuminance);

  return (lighter + 0.05) / (darker + 0.05);
}

/**
 * The foreground that stays legible on `surface`, or `null` when neither does.
 *
 * Nothing is stored for a foreground (§19, story 4 stores three colours): it
 * is derived from the surface's luminance every time tokens are emitted, so a
 * palette edit cannot leave a stale pairing behind.
 */
export function readableForeground(surface: TokenColour): TokenColour | null {
  const candidates = [FOREGROUND_ON_DARK, FOREGROUND_ON_LIGHT]
    .map((foreground) => ({ foreground, contrast: contrastRatio(surface, foreground) }))
    .sort((one, other) => other.contrast - one.contrast);

  const best = candidates[0];

  return best !== undefined && best.contrast >= WCAG_AA_CONTRAST ? best.foreground : null;
}
