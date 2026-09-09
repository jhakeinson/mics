import type { BrandingAssetKind } from "@/modules/branding/asset";

/**
 * What `POST /api/branding/assets` answers when an upload is published (#41).
 *
 * The URL is echoed because the editor puts it straight into its preview — the
 * administrator sees the seal they just uploaded without waiting for the
 * server to render the page again — and the kind is echoed so a caller with
 * two uploads in flight can tell the answers apart.
 */
export type BrandingAssetPayload = {
  kind: BrandingAssetKind;
  url: string;
  updatedAt: string;
};
