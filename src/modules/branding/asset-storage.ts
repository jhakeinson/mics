import { put } from "@vercel/blob";

import type { TenantRequestContext } from "@/lib/auth/tenant-request-context";
import { serverEnv } from "@/lib/env";
import { AppError } from "@/lib/errors/app-error";
import { uuidV7 } from "@/lib/utils/uuid";

import {
  brandingAssetExtension,
  type BrandingAssetKind,
  type BrandingAssetMediaType,
} from "./asset";

/**
 * Where a municipality's seal and tab icon are kept (PRD §17, #41).
 *
 * Vercel Blob, and a URL on the branding row — not bytes in Postgres. The two
 * assets are served on every page of a white-labelled portal, so they belong
 * on a CDN rather than in a query, and §19 stores a URL for exactly that
 * reason.
 *
 * Server-only: this reads the environment and talks to storage, so it is
 * imported by the route handler and never by the editor
 * (CODING_STANDARDS 6.6). The rule about *what* may be stored is
 * `./asset.ts`, which both sides share.
 */

/**
 * The object's name, which is also the only place the tenant appears in
 * storage.
 *
 * The municipality id comes from the resolved context, never from the request
 * (CODING_STANDARDS 1.1), so one tenant's upload cannot land in another's
 * prefix. The uuid is what makes each save a new object: overwriting
 * `logo.png` would leave the previous asset cached at the same URL by every
 * CDN edge and every browser that has it, and an administrator replacing a
 * seal would be told it had not changed.
 *
 * The uploader's own filename takes no part in it. It is untrusted text, and
 * a path is the last place to spend it.
 */
function assetPathname(
  context: TenantRequestContext,
  kind: BrandingAssetKind,
  mediaType: BrandingAssetMediaType,
): string {
  return `branding/${context.municipalityId}/${kind}-${uuidV7()}.${brandingAssetExtension(mediaType)}`;
}

/**
 * Puts the validated bytes in storage and answers with the URL to publish.
 *
 * `contentType` is the *sniffed* type rather than the declared one, so what
 * blob storage serves the asset as is what the bytes are — a mislabelled file
 * cannot talk its way into being served as something else. `addRandomSuffix`
 * is off because the pathname is already unique and a predictable URL is
 * easier to reason about in an audit row.
 *
 * A missing token is a deployment that has not been configured for uploads,
 * which is an `INTERNAL_ERROR` and not the administrator's mistake: they are
 * told something went wrong on our end, and the log line says which thing
 * (CODING_STANDARDS 3.1, 7.1).
 */
export async function storeBrandingAsset(
  context: TenantRequestContext,
  kind: BrandingAssetKind,
  mediaType: BrandingAssetMediaType,
  // Narrowed to a plain `ArrayBuffer` backing store rather than
  // `ArrayBufferLike`: a `Blob` cannot be built over a `SharedArrayBuffer`,
  // and the route's bytes come from `File.arrayBuffer()`, which is one.
  bytes: Uint8Array<ArrayBuffer>,
): Promise<string> {
  const token = serverEnv().BLOB_READ_WRITE_TOKEN;

  if (token === undefined) {
    throw new AppError("INTERNAL_ERROR", {
      detail: "BLOB_READ_WRITE_TOKEN is not configured, so no asset can be uploaded",
      logFields: { refusalReason: "ASSET_STORAGE_UNCONFIGURED", assetKind: kind },
    });
  }

  // A `Blob` rather than the raw array: it is the one body type the uploader
  // accepts that carries no Node dependency, so the bytes the route sniffed
  // are the bytes that go up, unconverted.
  const body = new Blob([bytes], { type: mediaType });

  const { url } = await put(assetPathname(context, kind, mediaType), body, {
    access: "public",
    addRandomSuffix: false,
    contentType: mediaType,
    token,
  });

  return url;
}
