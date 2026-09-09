/**
 * What may become a municipality's seal or tab icon (PRD §17; stories 2, 3,
 * 17), as one rule both sides of the wire read.
 *
 * The gate is the server's: the route calls these on the bytes it received,
 * because a browser's file picker check is a courtesy and a request need not
 * come from one at all (CODING_STANDARDS 1.6, §63). The editor calls them too,
 * so an administrator learns their file is too big before they wait for it to
 * upload — and reads exactly the sentence the server would have refused it
 * with, the arrangement `contract.ts` already uses for a colour (#40).
 *
 * That sharing is why the refusal carries its own message rather than leaning
 * on `ERROR_MESSAGES`. The error contract has one sentence per code by design
 * (`src/lib/errors/app-error.ts`), and "some of the details you entered need
 * correcting" does not tell an administrator which limit they broke — which is
 * the whole of story 17. The message is therefore produced here, where the
 * limit is defined, and rendered by the editor beside the input.
 *
 * Pure and client-safe: no database, no request, no `Buffer`, no Node built-in
 * (CODING_STANDARDS 6.6).
 */

/** The two assets §19 stores a URL for. */
export const BRANDING_ASSET_KINDS = ["logo", "favicon"] as const;

export type BrandingAssetKind = (typeof BRANDING_ASSET_KINDS)[number];

/**
 * The raster formats a government portal's seal is allowed to be.
 *
 * SVG is deliberately absent from every list. An SVG is a document with a
 * scripting context, not a picture, and accepting one would put
 * administrator-supplied markup behind a URL this application renders
 * (CODING_STANDARDS 2.3) — a seal has no need of that, so the format is
 * refused rather than sanitized.
 */
export const BRANDING_ASSET_MEDIA_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/x-icon",
] as const;

export type BrandingAssetMediaType = (typeof BRANDING_ASSET_MEDIA_TYPES)[number];

/**
 * The other names the same formats travel under.
 *
 * A media type is a client's report of what it picked, and browsers do not
 * agree: an `.ico` is `image/vnd.microsoft.icon` in some and `image/x-icon` in
 * others, and `image/jpg` is common enough to be worth reading. Refusing a
 * genuine favicon because of which spelling the operating system handed the
 * browser would be this check working against the administrator, so the
 * aliases are folded onto the canonical type before anything is compared.
 */
const MEDIA_TYPE_ALIASES: Readonly<Record<string, BrandingAssetMediaType>> = {
  "image/vnd.microsoft.icon": "image/x-icon",
  "image/ico": "image/x-icon",
  "image/icon": "image/x-icon",
  "image/jpg": "image/jpeg",
  "image/x-png": "image/png",
};

/** What a person calls each format, for a message that has to be readable. */
const MEDIA_TYPE_NAMES: Readonly<Record<BrandingAssetMediaType, string>> = {
  "image/png": "PNG",
  "image/jpeg": "JPEG",
  "image/webp": "WebP",
  "image/x-icon": "ICO",
};

/**
 * The extension the stored object is given. Blob storage serves what it is
 * told, but the URL ends up in an `<img src>` and in a bookmark bar, and a
 * file called `logo` with no extension is the one a proxy or a download
 * guesses wrongly about.
 */
const MEDIA_TYPE_EXTENSIONS: Readonly<Record<BrandingAssetMediaType, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/x-icon": "ico",
};

export function brandingAssetExtension(mediaType: BrandingAssetMediaType): string {
  return MEDIA_TYPE_EXTENSIONS[mediaType];
}

const KIBIBYTE = 1024;

export type BrandingAssetSpec = {
  /** How the refusal names the asset: "A logo must be…". */
  readonly label: string;
  readonly mediaTypes: readonly BrandingAssetMediaType[];
  readonly maximumBytes: number;
};

/**
 * The limits, per asset, and the reason they differ.
 *
 * A seal is rendered at header size and a megabyte of it is already generous;
 * a favicon is rendered at sixteen pixels and downloaded on every page, so it
 * is held to a far smaller budget. ICO is a favicon format and is not offered
 * for a logo; JPEG is a photograph format and makes a poor icon, so it is not
 * offered for a favicon.
 */
export const BRANDING_ASSET_SPECS: Readonly<Record<BrandingAssetKind, BrandingAssetSpec>> = {
  logo: {
    label: "logo",
    mediaTypes: ["image/png", "image/jpeg", "image/webp"],
    maximumBytes: 1024 * KIBIBYTE,
  },
  favicon: {
    label: "favicon",
    mediaTypes: ["image/png", "image/webp", "image/x-icon"],
    maximumBytes: 64 * KIBIBYTE,
  },
};

export type BrandingAssetRefusalReason =
  | "EMPTY"
  | "MEDIA_TYPE_NOT_ALLOWED"
  | "TOO_LARGE"
  | "CONTENT_NOT_ALLOWED";

export type BrandingAssetRefusal = {
  readonly reason: BrandingAssetRefusalReason;
  /** Plain language, naming the limit that was broken (story 17, §85). */
  readonly message: string;
};

/** Whole units, because "1048576 bytes" is not a limit anyone can act on. */
function describeSize(bytes: number): string {
  return bytes >= KIBIBYTE * KIBIBYTE
    ? `${Math.round((bytes / (KIBIBYTE * KIBIBYTE)) * 10) / 10} MB`
    : `${Math.round(bytes / KIBIBYTE)} KB`;
}

function listFormats(spec: BrandingAssetSpec): string {
  const names = spec.mediaTypes.map((mediaType) => MEDIA_TYPE_NAMES[mediaType]);

  return `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;
}

function wrongFormat(
  spec: BrandingAssetSpec,
  reason: Extract<BrandingAssetRefusalReason, "MEDIA_TYPE_NOT_ALLOWED" | "CONTENT_NOT_ALLOWED">,
): BrandingAssetRefusal {
  return {
    reason,
    message: `A ${spec.label} must be a ${listFormats(spec)} image.`,
  };
}

/**
 * The one spelling of a declared media type everything else compares against.
 *
 * Parameters are dropped — a browser reports `image/png` and a `curl` may
 * report `image/png; charset=binary`, and both name the same format — and an
 * alias is folded onto its canonical type. Returns the cleaned string rather
 * than a `BrandingAssetMediaType`, because an unrecognised type is ordinary
 * untrusted input and the caller's allow-list is what refuses it
 * (CODING_STANDARDS 2.1).
 */
function canonicalMediaType(declared: string): string {
  const bare = declared.split(";")[0]!.trim().toLowerCase();

  return MEDIA_TYPE_ALIASES[bare] ?? bare;
}

/**
 * Whether this file may be published, judged on what it says it is and how
 * big it is.
 *
 * Both halves matter and the order is deliberate: a file that breaks both is
 * refused on its type, because "convert it and try again" is the useful thing
 * to say about a PDF that also happens to be large.
 *
 * Returns `null` for "no objection" rather than a boolean, so the caller gets
 * the sentence to show along with the verdict and cannot compose its own
 * (CODING_STANDARDS 2.1).
 */
export function brandAssetRefusal(
  kind: BrandingAssetKind,
  file: { readonly type: string; readonly size: number },
): BrandingAssetRefusal | null {
  const spec = BRANDING_ASSET_SPECS[kind];

  if (!(spec.mediaTypes as readonly string[]).includes(canonicalMediaType(file.type))) {
    return wrongFormat(spec, "MEDIA_TYPE_NOT_ALLOWED");
  }

  if (file.size <= 0) {
    return { reason: "EMPTY", message: `That ${spec.label} file is empty.` };
  }

  if (file.size > spec.maximumBytes) {
    return {
      reason: "TOO_LARGE",
      message: `A ${spec.label} must be ${describeSize(spec.maximumBytes)} or smaller. That file is ${describeSize(file.size)}.`,
    };
  }

  return null;
}

/**
 * What this kind takes, as one sentence.
 *
 * Two jobs, deliberately the same string: it is the description under the file
 * input, so an administrator reads the limit before choosing a file, and it is
 * what the editor shows when the *server* refuses an upload. The error
 * contract carries one message per code by design, so a refusal decided on the
 * bytes — a document announced as a PNG — arrives as "some of the details you
 * entered need correcting"; answering that with the requirement is the only
 * honest thing to say, and it is true of every refusal this route makes.
 */
export function brandAssetRequirement(kind: BrandingAssetKind): string {
  const spec = BRANDING_ASSET_SPECS[kind];

  return `A ${spec.label} must be a ${listFormats(spec)} image of ${describeSize(spec.maximumBytes)} or smaller.`;
}

/**
 * What a file picker should offer, so the wrong file is harder to choose.
 *
 * Extensions as well as media types, and the aliases too: a picker filters on
 * what the operating system says a file is, and an `.ico` that a system calls
 * `image/vnd.microsoft.icon` would be greyed out by a media-type-only list —
 * a file the route would have accepted, unpickable.
 */
export function brandAssetAccept(kind: BrandingAssetKind): string {
  const mediaTypes = BRANDING_ASSET_SPECS[kind].mediaTypes;
  const aliases = Object.entries(MEDIA_TYPE_ALIASES)
    .filter(([, canonical]) => mediaTypes.includes(canonical))
    .map(([alias]) => alias);

  return [
    ...mediaTypes.map((mediaType) => `.${brandingAssetExtension(mediaType)}`),
    ...mediaTypes,
    ...aliases,
  ].join(",");
}

/**
 * Reading past the end yields `undefined`, which equals no byte, so a file
 * shorter than a signature simply does not match it — no length guard, and no
 * way for a truncated upload to be read as a longer one.
 */
function startsWith(bytes: Uint8Array, signature: readonly number[], offset = 0): boolean {
  return signature.every((byte, index) => bytes[offset + index] === byte);
}

/**
 * What a file actually is, read from its leading bytes.
 *
 * This is the half of the check that is genuinely server-side. `file.type` is
 * whatever the client typed into a multipart part header, so an SVG or an HTML
 * document announced as `image/png` would pass `brandAssetRefusal` — and the
 * point of story 17 is that a broken asset never gets published, not that a
 * cooperative browser is stopped.
 *
 * A signature, not a decode: recognising the container is enough to keep a
 * document out of an `<img src>`, and decoding administrator-supplied image
 * data to prove it is well-formed would be a much larger attack surface than
 * the one it closes.
 *
 * Returns `null` for anything unrecognised, which is the sentinel every parse
 * of untrusted input here returns (CODING_STANDARDS 2.1).
 */
export function sniffImageMediaType(bytes: Uint8Array): BrandingAssetMediaType | null {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image/png";
  }

  if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
    return "image/jpeg";
  }

  // "RIFF" … "WEBP": the four-byte length between them is the file's own, so
  // the second marker is what distinguishes a WebP from a WAVE.
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) {
    return "image/webp";
  }

  // An ICO's header is a zero reserved word followed by image type 1.
  if (startsWith(bytes, [0x00, 0x00, 0x01, 0x00])) {
    return "image/x-icon";
  }

  return null;
}

/**
 * Whether the bytes themselves may be published as this kind of asset.
 *
 * Refused with the same sentence a wrongly-declared type gets: from the
 * administrator's side the two are one mistake — they picked a file this
 * portal will not take — and telling them apart would only describe how the
 * check works.
 */
export function brandAssetContentRefusal(
  kind: BrandingAssetKind,
  bytes: Uint8Array,
): BrandingAssetRefusal | null {
  const spec = BRANDING_ASSET_SPECS[kind];
  const sniffed = sniffImageMediaType(bytes);

  return sniffed !== null && (spec.mediaTypes as readonly string[]).includes(sniffed)
    ? null
    : wrongFormat(spec, "CONTENT_NOT_ALLOWED");
}
