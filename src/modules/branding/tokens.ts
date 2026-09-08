/**
 * The design token contract (PRD §17.2, §64.1).
 *
 * These are the CSS custom property names every MICS component resolves its
 * colour through, and the names a tenant's palette overrides on the layout
 * root during server rendering. They are declared here rather than only in
 * `src/app/globals.css` so the emitter, its validation and the tests all read
 * one list — a token renamed in the stylesheet but not here is caught by
 * `tests/unit/design-tokens.test.ts`.
 */

/**
 * A surface colour and the foreground that must remain legible on it.
 *
 * The pairing is part of the contract, not a convention: a municipality may
 * choose a pale primary, and white text on it is unreadable (CODING_STANDARDS
 * 6.3). Anything emitting a surface emits its foreground with it.
 */
export type DesignTokenPair = {
  readonly surface: string;
  readonly foreground: string;
};

export const DESIGN_TOKEN_PAIRS: readonly DesignTokenPair[] = [
  { surface: "background", foreground: "foreground" },
  { surface: "card", foreground: "card-foreground" },
  { surface: "popover", foreground: "popover-foreground" },
  { surface: "primary", foreground: "primary-foreground" },
  { surface: "secondary", foreground: "secondary-foreground" },
  { surface: "accent", foreground: "accent-foreground" },
  { surface: "muted", foreground: "muted-foreground" },
  { surface: "destructive", foreground: "destructive-foreground" },
] as const;

/**
 * Tokens that colour a line rather than a surface, so they carry no
 * foreground of their own.
 */
export const DESIGN_TOKEN_LINES: readonly string[] = ["border", "input", "ring"] as const;

/**
 * Every token name in the contract, surfaces and foregrounds alike.
 *
 * `--sidebar-*` and `--chart-*` are declared in the stylesheet but are
 * deliberately absent: they belong to components MICS has not built yet, and a
 * name in this list is a promise the branding emitter has to keep.
 */
export const DESIGN_TOKEN_NAMES: readonly string[] = [
  ...DESIGN_TOKEN_PAIRS.flatMap(({ surface, foreground }) => [surface, foreground]),
  ...DESIGN_TOKEN_LINES,
];
