/**
 * The branding module's public surface.
 *
 * `contract.ts` is deliberately not re-exported through here. It is the one
 * file the editor's `"use client"` code imports, and a barrel that also
 * re-exports the repository would pull the database client and the `pg` driver
 * into the browser bundle (CODING_STANDARDS 6.6). A client component imports
 * `@/modules/branding/contract`; the server imports this.
 */
export {
  BRANDING_ENTITY_TYPE,
  BRANDING_UPDATED,
  publishBrandingAsset,
  updateBranding,
} from "./administration";
export { findBranding, type BrandingRecord } from "./repository";
