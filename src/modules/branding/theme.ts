import type { CSSProperties } from "react";

import { type BrandPalette, brandingTokenDeclarations } from "./token-declarations";

/**
 * A tenant's palette as the style attribute the layout root wears (PRD §64.1,
 * CODING_STANDARDS 6.4).
 *
 * The layout-facing half of branding: `token-declarations` decides *what* the
 * tokens are, and this decides whether they are declared at all. Separate
 * because the two callers want different answers to the same refusal — the
 * branding form has to show an administrator which field is unusable (story
 * 7), while a page being rendered has nobody to tell and must simply render
 * (story 12).
 *
 * Pure: no database, no request, no browser. The layout does the lookup; this
 * only decides what to do with the row.
 */

/**
 * The custom properties to set on the layout root, or nothing at all.
 *
 * `undefined` rather than an empty object, because it is the *absence* of a
 * style attribute that lets `:root` decide — and `:root` is the platform
 * theme, which is what a tenant with no branding row and a visitor on the
 * platform hostname must see rather than unstyled markup (§64.1, stories 11
 * and 12).
 *
 * Falling back is the right answer for an unusable stored value too, not only
 * an absent one. A colour reaches a style declaration only after passing the
 * validator (CODING_STANDARDS 2.3), and the row is administrator-supplied text
 * that this path cannot assume was ever checked: it may have been written
 * before the validator existed, or by a migration, or by hand. A page that
 * refused to render would take a whole municipality's portal down over one bad
 * hex value.
 */
export function tenantThemeStyle(
  palette: BrandPalette | null | undefined,
): CSSProperties | undefined {
  if (!palette) {
    return undefined;
  }

  const emitted = brandingTokenDeclarations(palette);

  if (!emitted.ok) {
    return undefined;
  }

  // `CSSProperties` enumerates the standard properties and knows nothing of
  // custom ones, so the cast is unavoidable — and this is the only place in
  // the application that needs it.
  return emitted.declarations as CSSProperties;
}
