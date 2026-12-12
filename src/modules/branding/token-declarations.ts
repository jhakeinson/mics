import {
  DESTRUCTIVE,
  hexToOklch,
  oklchDeclaration,
  readableForeground,
  tokenColour,
  type TokenColour,
} from "./colour";
import { DESIGN_TOKEN_LINES, DESIGN_TOKEN_PAIRS } from "./tokens";

/**
 * A tenant's palette as the whole token contract, or a refusal (PRD §17.2,
 * §64.1, CODING_STANDARDS 2.3).
 *
 * The three colours an administrator chooses (story 4) are all that is stored;
 * everything else in the contract — the neutral surfaces, the lines, and every
 * paired foreground — is derived here. Emission covers the contract in full
 * because a token left undeclared falls back to the platform theme on a
 * branded tenant, which looks like a design bug rather than a missing token:
 * Phase 1's review caught `--card` and `--popover` exactly that way.
 *
 * Pure by construction: no database, no request, no browser. The route handler
 * that saves a palette and the layout that renders one both come through here,
 * so a colour cannot reach a stylesheet by another path.
 */

/** The stored branding colours, as nullable as the row they come from. */
export type BrandPalette = {
  readonly primaryColor?: string | null;
  readonly secondaryColor?: string | null;
  readonly accentColor?: string | null;
};

/** The custom properties to set on the element wrapping the application. */
export type TokenDeclarations = Readonly<Record<string, string>>;

/**
 * Why a palette cannot be published, against the field a form can show it on.
 * The field is part of the refusal because story 7 asks for an explanation, and
 * "one of your colours is unreadable" is not one.
 */
export type ColourRefusal = {
  readonly field: keyof BrandPalette;
  readonly message: string;
};

export type BrandingTokenResult =
  | { readonly ok: true; readonly declarations: TokenDeclarations }
  | { readonly ok: false; readonly refusals: readonly ColourRefusal[] };

/**
 * The stored fields and what to call them in a refusal, in the order §19 lists
 * them and a form shows them — which is the order the refusals come back in.
 */
const FIELD_LABELS: Readonly<Record<Required<keyof BrandPalette>, string>> = {
  primaryColor: "primary colour",
  secondaryColor: "secondary colour",
  accentColor: "accent colour",
};

/**
 * The three colours an administrator chose, validated.
 */
type BrandColours = {
  readonly primary: TokenColour;
  readonly secondary: TokenColour;
  readonly accent: TokenColour;
};

/**
 * The neutral steps a palette implies rather than states: how light the
 * surface is, and how much of the primary's hue it borrows.
 *
 * A branded tenant's page is not grey — the surfaces carry a trace of the
 * municipality's own hue — but the chroma is capped so far below the brand
 * colours that text contrast is decided by lightness alone. The cap is a
 * ceiling rather than a target, so a near-grey primary does not produce
 * surfaces more colourful than the brand itself. The lightnesses are the
 * platform theme's, so a branded page has the same visual structure as an
 * unbranded one (§64.1).
 */
type NeutralStep = { readonly lightness: number; readonly chroma: number };

const PAGE_SURFACE: NeutralStep = { lightness: 0.99, chroma: 0.006 };
const SIDEBAR_SURFACE: NeutralStep = { lightness: 0.978, chroma: 0.008 };
const RECESSED_SURFACE: NeutralStep = { lightness: 0.965, chroma: 0.008 };
const LINE: NeutralStep = { lightness: 0.91, chroma: 0.012 };

function neutral(brand: BrandColours, step: NeutralStep): TokenColour {
  return tokenColour(
    step.lightness,
    Math.min(step.chroma, brand.primary.chroma),
    brand.primary.hue,
  );
}

/**
 * Where each token in the contract gets its colour from.
 *
 * Keyed by the contract's own names and read by iterating the contract, so a
 * token added to `tokens.ts` without a recipe here fails
 * `tests/unit/branding-token-declarations.test.ts` rather than quietly falling
 * back to the platform theme.
 */
type Recipe = (brand: BrandColours) => TokenColour;

const SURFACE_RECIPES: Readonly<Record<string, Recipe>> = {
  primary: (brand) => brand.primary,
  secondary: (brand) => brand.secondary,
  accent: (brand) => brand.accent,
  // Danger is semantic, not brand: a municipality chooses its identity, not
  // the colour of a destructive confirmation. Declared all the same, because a
  // branded tenant declares the whole contract.
  destructive: () => DESTRUCTIVE,
  background: (brand) => neutral(brand, PAGE_SURFACE),
  card: (brand) => neutral(brand, PAGE_SURFACE),
  popover: (brand) => neutral(brand, PAGE_SURFACE),
  muted: (brand) => neutral(brand, RECESSED_SURFACE),
  sidebar: (brand) => neutral(brand, SIDEBAR_SURFACE),
  "sidebar-primary": (brand) => brand.primary,
  "sidebar-accent": (brand) => brand.accent,
};

/** The lines: a border is not a surface, so it carries no foreground. */
const LINE_RECIPES: Readonly<Record<string, Recipe>> = {
  border: (brand) => neutral(brand, LINE),
  input: (brand) => neutral(brand, LINE),
  // The focus ring is the brand's, as it is in the platform theme: it marks
  // the element the keyboard is on, which is a brand accent rather than a
  // neutral line.
  ring: (brand) => brand.primary,
  "sidebar-border": (brand) => neutral(brand, LINE),
  "sidebar-ring": (brand) => brand.primary,
};

/**
 * One stored colour, validated: the refusal it earns, or nothing.
 *
 * Exported because the save path and the emission path have to refuse the
 * same values for the same stated reason. The route handler that accepts a
 * palette (#39) validates a *patch* — one or two fields, not all three — so it
 * cannot reach that verdict through `brandingTokenDeclarations` below, and a
 * second copy of the rule would be the copy whose wording, or whose contrast
 * threshold, drifts (§17.2, story 7, CODING_STANDARDS 2.3).
 *
 * A `null` rather than a throw: administrator-supplied text that is not a
 * colour is expected input (CODING_STANDARDS 2.1), and the caller decides
 * whether that means a form error or the platform theme.
 */
export function brandColourRefusal(
  field: keyof BrandPalette,
  value: string | null | undefined,
): ColourRefusal | null {
  const verdict = validateBrandColour(field, value);

  return verdict.ok ? null : verdict.refusal;
}

type ColourVerdict =
  | { readonly ok: true; readonly colour: TokenColour }
  | { readonly ok: false; readonly refusal: ColourRefusal };

function validateBrandColour(
  field: keyof BrandPalette,
  value: string | null | undefined,
): ColourVerdict {
  const label = FIELD_LABELS[field];
  const colour = hexToOklch(value ?? "");

  if (colour === null) {
    return { ok: false, refusal: refuse(field, `Enter the ${label} as a hex value (#RRGGBB).`) };
  }

  if (readableForeground(colour) === null) {
    return {
      ok: false,
      refusal: refuse(
        field,
        `The ${label} cannot carry readable text: neither the light nor the dark text ` +
          `colour meets the required contrast against it. Choose a darker or lighter shade.`,
      ),
    };
  }

  return { ok: true, colour };
}

function refuse(field: keyof BrandPalette, message: string): ColourRefusal {
  return { field, message };
}

/**
 * The three stored colours, read once. A field that is absent, blank or not
 * hex is a refusal rather than a thrown error (CODING_STANDARDS 2.1) — a
 * half-configured branding row is an expected state, and the caller decides
 * whether that means a form error or the platform theme.
 *
 * Every unusable field is named, not just the first: an administrator fixing a
 * palette should see the whole form's verdict at once.
 */
function brandColours(
  palette: BrandPalette,
):
  | { readonly ok: true; readonly colours: BrandColours }
  | { readonly ok: false; readonly refusals: readonly ColourRefusal[] } {
  const accepted = new Map<keyof BrandPalette, TokenColour>();
  const refusals: ColourRefusal[] = [];

  for (const field of Object.keys(FIELD_LABELS) as (keyof BrandPalette)[]) {
    const verdict = validateBrandColour(field, palette[field]);

    if (verdict.ok) {
      accepted.set(field, verdict.colour);
    } else {
      refusals.push(verdict.refusal);
    }
  }

  const primary = accepted.get("primaryColor");
  const secondary = accepted.get("secondaryColor");
  const accent = accepted.get("accentColor");

  if (primary === undefined || secondary === undefined || accent === undefined) {
    return { ok: false, refusals };
  }

  return { ok: true, colours: { primary, secondary, accent } };
}

/** One token's custom property and value, as a style declaration carries it. */
function declarationFor(token: string, colour: TokenColour): Readonly<Record<string, string>> {
  return { [`--${token}`]: oklchDeclaration(colour) };
}

function recipeFor(recipes: Readonly<Record<string, Recipe>>, token: string): Recipe {
  const recipe = recipes[token];

  // The contract is the published surface (§17.2): a name added to it is a
  // promise the emitter has to keep, and an unkept one would leave that
  // surface on the platform theme for a branded tenant.
  if (recipe === undefined) {
    throw new Error(`--${token} is in the design token contract with no branding recipe`);
  }

  return recipe;
}

export function brandingTokenDeclarations(palette: BrandPalette): BrandingTokenResult {
  const brand = brandColours(palette);

  if (!brand.ok) {
    return brand;
  }

  const declarations: Record<string, string> = {};

  for (const { surface, foreground } of DESIGN_TOKEN_PAIRS) {
    const colour = recipeFor(SURFACE_RECIPES, surface)(brand.colours);
    const paired = readableForeground(colour);

    // Unreachable for a brand colour — an unreadable one has already been
    // refused — and for the derived surfaces, which sit at the extremes of
    // lightness on purpose. Thrown rather than asserted away, so a change to a
    // recipe cannot declare an unreadable pair (CODING_STANDARDS 6.3).
    if (paired === null) {
      throw new Error(`--${surface} cannot carry a readable --${foreground}`);
    }

    Object.assign(
      declarations,
      declarationFor(surface, colour),
      declarationFor(foreground, paired),
    );
  }

  for (const line of DESIGN_TOKEN_LINES) {
    Object.assign(
      declarations,
      declarationFor(line, recipeFor(LINE_RECIPES, line)(brand.colours)),
    );
  }

  return { ok: true, declarations };
}
