import { transactionalDb } from "@/db/client";
import { readFormBody } from "@/lib/api/body";
import { apiSuccess } from "@/lib/api/response";
import { apiRoute } from "@/lib/api/route";
import { revalidateTenantCache } from "@/lib/api/tenant-cache";
import { AppError } from "@/lib/errors/app-error";
import { publishBrandingAsset } from "@/modules/branding";
import {
  BRANDING_ASSET_KINDS,
  BRANDING_ASSET_SPECS,
  brandAssetContentRefusal,
  brandAssetRefusal,
  sniffImageMediaType,
  type BrandingAssetKind,
  type BrandingAssetRefusal,
} from "@/modules/branding/asset";
import { storeBrandingAsset } from "@/modules/branding/asset-storage";

import { requireBrandingEditor } from "../authorize";
import type { BrandingAssetPayload } from "./payload";

/**
 * Publishing a municipality's seal or tab icon (PRD §17; stories 2, 3, 17).
 *
 * Its own route rather than a field on `PATCH /api/branding`, and that is the
 * ticket's central decision: the branding contract has no `logoUrl` and no
 * `faviconUrl`, so there is no way to *type* a URL onto the branding row. The
 * only URL that reaches those columns is one this handler received back from
 * storage, which is what stops an administrator pointing a government portal's
 * header at somebody else's host (#41).
 *
 * Authorization is the update side's, unchanged and shared:
 * `requireBrandingEditor` is the same function `PATCH` uses, so the seal and
 * the palette cannot drift into requiring different things — `org:branding:
 * update`, a municipality-wide scope, and the hostname's tenant (§21.3, §22.1,
 * CODING_STANDARDS 1.1, 1.3).
 *
 * Nothing in the request names a tenant and nothing could: the storage path
 * and the row predicate both come from the resolved context (§14, §80).
 *
 * `apiRoute` demands no scope key here, because a `POST` is not a cacheable
 * read (`isCacheableRead`).
 */

/** The form parts a caller sends. */
const KIND_PART = "kind";
const FILE_PART = "file";

/**
 * The largest upload any kind takes, used to refuse a body before it is
 * buffered.
 *
 * `request.formData()` reads the whole request into memory to find out how big
 * it was, so a gigabyte announced as a favicon would be a gigabyte held before
 * the size check could object. `Content-Length` is the client's claim and
 * therefore not the check — the real byte count is measured after parsing, and
 * is what publishes or refuses — but a claim that is already over the ceiling
 * can be refused for free.
 */
const LARGEST_ASSET_BYTES = Math.max(
  ...BRANDING_ASSET_KINDS.map((kind) => BRANDING_ASSET_SPECS[kind].maximumBytes),
);

/**
 * Multipart framing around the file itself: part headers, boundaries and the
 * `kind` part. Generous, because refusing a valid upload over framing would be
 * a bug and this is only an early exit.
 */
const MULTIPART_OVERHEAD_BYTES = 4096;

/**
 * A refused upload, as the contract reports it (§85).
 *
 * `VALIDATION_FAILED`, and the sentence naming the limit is *not* on the wire:
 * `ERROR_MESSAGES` owns one message per code by design
 * (`src/lib/errors/app-error.ts`). The administrator reads the limit from
 * `brandAssetRefusal`, which the editor evaluates over the same file before it
 * uploads and falls back to on a refusal from here — the arrangement #40 uses
 * for an unreadable colour, and the reason that rule lives in a module both
 * sides import.
 *
 * The reason is logged rather than returned, so an operator can tell an
 * oversized file from a disguised one without the response describing the
 * check (CODING_STANDARDS 7.1).
 */
function refuse(kind: BrandingAssetKind | null, refusal: BrandingAssetRefusal): never {
  throw new AppError("VALIDATION_FAILED", {
    detail: refusal.message,
    logFields: { refusalReason: refusal.reason, assetKind: kind },
  });
}

/** Which asset this upload is for. Anything else is not one of ours. */
function readKind(form: FormData): BrandingAssetKind {
  const value = form.get(KIND_PART);
  const kind = BRANDING_ASSET_KINDS.find((candidate) => candidate === value);

  if (kind === undefined) {
    throw new AppError("VALIDATION_FAILED", {
      detail: "The upload did not name a branding asset to replace",
      logFields: { refusalReason: "ASSET_KIND_UNKNOWN" },
    });
  }

  return kind;
}

/**
 * The uploaded part, which must be a file and not a text field.
 *
 * A `FormData` value is a `File` or a string, and a caller that sent `file=`
 * as text has sent no file at all — checked rather than cast, because this is
 * untrusted input (CODING_STANDARDS 2.1).
 */
function readFile(form: FormData): File {
  const value = form.get(FILE_PART);

  if (!(value instanceof File)) {
    throw new AppError("VALIDATION_FAILED", {
      detail: "The upload carried no file part",
      logFields: { refusalReason: "ASSET_FILE_MISSING" },
    });
  }

  return value;
}

export const POST = apiRoute(async (context, request) => {
  const tenant = requireBrandingEditor(context);

  const announced = Number(request.headers.get("content-length") ?? 0);

  if (announced > LARGEST_ASSET_BYTES + MULTIPART_OVERHEAD_BYTES) {
    throw new AppError("VALIDATION_FAILED", {
      detail: "The upload is larger than any branding asset may be",
      logFields: { refusalReason: "ASSET_BODY_TOO_LARGE", announced },
    });
  }

  const form = await readFormBody(request);

  if (form === undefined) {
    throw new AppError("VALIDATION_FAILED", {
      detail: "The upload was not readable as multipart form data",
      logFields: { refusalReason: "ASSET_BODY_UNREADABLE" },
    });
  }

  const kind = readKind(form);
  const file = readFile(form);

  const declared = brandAssetRefusal(kind, { type: file.type, size: file.size });

  if (declared !== null) {
    refuse(kind, declared);
  }

  const bytes = new Uint8Array(await file.arrayBuffer());

  // Measured, not announced: `file.size` and the part's actual length are the
  // same in every runtime we run on, and checking the bytes we hold is what
  // makes that a fact rather than an assumption.
  const measured = brandAssetRefusal(kind, { type: file.type, size: bytes.byteLength });

  if (measured !== null) {
    refuse(kind, measured);
  }

  // What the file *is*, which is the check a client cannot talk its way past
  // (CODING_STANDARDS 1.6, §63).
  const content = brandAssetContentRefusal(kind, bytes);

  if (content !== null) {
    refuse(kind, content);
  }

  // Non-null by the refusal above; the sniffed type is what storage will serve
  // the asset as, so the declared one never leaves this handler.
  const mediaType = sniffImageMediaType(bytes)!;

  // Storage first, then the row. The reverse would publish a URL before the
  // object behind it existed, which is a broken seal on every page until the
  // upload finished. A failed row write therefore leaves an object nobody
  // references — cheap, unreferenced, and preferable to the alternative; every
  // save writes a fresh object anyway, because a stable name would be served
  // from cache after a replacement (`asset-storage.ts`).
  const url = await storeBrandingAsset(tenant, kind, mediaType, bytes);
  const branding = await publishBrandingAsset(tenant, transactionalDb(), kind, url);

  // After the write, for the reason `PATCH` states: a rollback must leave the
  // cached reads describing the row that is actually there (ADR-0004).
  revalidateTenantCache(tenant);

  return apiSuccess<BrandingAssetPayload>({
    kind,
    url,
    updatedAt: branding.updatedAt.toISOString(),
  });
});
