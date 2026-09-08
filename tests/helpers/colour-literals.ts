/**
 * The two shapes a colour takes when it has escaped the design tokens
 * (CODING_STANDARDS 6.2). Shared by every test that checks a directory of
 * components, so a new palette name is added in one place.
 */
export const HEX_LITERAL = /#[0-9a-fA-F]{3,8}\b/;

const TAILWIND_PALETTE = [
  "slate", "gray", "zinc", "neutral", "stone", "red", "orange", "amber", "yellow",
  "lime", "green", "emerald", "teal", "cyan", "sky", "blue", "indigo", "violet",
  "purple", "fuchsia", "pink", "rose", "white", "black",
].join("|");

export const PALETTE_CLASS = new RegExp(
  `\\b(?:bg|text|border|ring|fill|stroke|from|via|to|outline|decoration|shadow|caret|divide|placeholder|accent)-(?:${TAILWIND_PALETTE})\\b`,
);
