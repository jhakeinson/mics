/**
 * The rest of a tenant's identity, once its colours have been decided
 * elsewhere (PRD §17, §18, §19; stories 1, 2, 3, 5, 11).
 *
 * `theme.ts` answers "what colour is this municipality"; this answers "whose
 * system is this" — the name in the header and the tab, the seal beside it,
 * the tab icon, and the two lines an administrator writes for their own staff.
 * Both are read from the same resolution, and neither reaches the database:
 * the layout does the lookup and these decide what to do with the row.
 *
 * Falling back is the behaviour, not an afterthought. Every field of
 * `municipality_branding` is nullable and an absent value means "use the
 * platform's" (§64.1) — so a half-configured municipality is an ordinary state
 * that has to render, not a gap.
 *
 * Pure and client-safe: no database, no request, no browser. Imported by
 * `contract.ts`'s neighbours rather than through `index.ts`, for the reason
 * that barrel states (CODING_STANDARDS 6.6).
 */

/**
 * What the platform calls itself where no municipality does (story 11, §8.1).
 *
 * The full name rather than "MICS": this is the title of a tab and the line at
 * the top of a page, and the generic entry point being coherent means naming
 * the platform, not abbreviating it.
 */
export const PLATFORM_APPLICATION_NAME = "Municipal Information & Consolidation System";

/**
 * The tab icon a tenant with none of its own inherits (story 3's fallback).
 *
 * Served from `public/`, not from `app/favicon.ico`: Next's file convention
 * emits its own `<link rel="icon">` and would win over generated metadata, so
 * the tenant's favicon could never replace it. The path is the same one the
 * convention used, so a bookmark or a cached tab icon still resolves.
 */
export const PLATFORM_FAVICON_URL = "/favicon.ico";

/**
 * The origin a root-relative asset path is resolved against, to find out
 * whether it stays on it. `.invalid` is reserved by RFC 2606 and can never
 * resolve, so nothing here can accidentally name a real host.
 */
const SAME_ORIGIN_PROBE = "https://asset.invalid";

/** The branding fields that decide the chrome, as nullable as the row. */
export type BrandChromeSource = {
  readonly appName?: string | null;
  readonly logoUrl?: string | null;
  readonly faviconUrl?: string | null;
  readonly headerText?: string | null;
  readonly footerText?: string | null;
};

/**
 * The identity to render, with every fallback already applied.
 *
 * `applicationName` and `faviconUrl` are not nullable, because there is always
 * an answer to both — the municipality's own name, and the platform's icon.
 * `logoUrl` is, because "no seal" is a real answer and an `<img>` with no
 * source is a broken image rather than an absence.
 */
export type BrandChrome = {
  readonly applicationName: string;
  readonly logoUrl: string | null;
  readonly faviconUrl: string;
  readonly headerText: string | null;
  readonly footerText: string | null;
};

/**
 * Administrator-supplied text, or nothing.
 *
 * Blank is absent: the contract normalizes an emptied input to `null` on the
 * way in (#39), but a row may predate that, or have been written by a
 * migration or by hand. Trusting the column would put an empty header band on
 * a page and call it a notice.
 */
function text(value: string | null | undefined): string | null {
  const trimmed = value?.trim();

  return trimmed ? trimmed : null;
}

/**
 * A stored asset URL, or nothing, validated before it reaches an `src`
 * attribute (CODING_STANDARDS 2.3).
 *
 * The same rule the colours get, for the same reason: the value is
 * administrator-supplied text, and this path cannot assume it was written by
 * the upload that is supposed to write it (#41). Two shapes are accepted and
 * everything else is refused — a root-relative path, which is what an asset
 * served by this application looks like, and an `https:` URL, which is what
 * blob storage returns.
 *
 * What that excludes is the point. `javascript:` in an `src` is script
 * execution; `data:` is arbitrary markup, and an SVG data URL is a scripting
 * context; a protocol-relative `//host/…` reads as a path and is not one; and
 * plain `http:` would put a government portal's own seal on an unauthenticated
 * connection.
 *
 * The path is therefore resolved rather than pattern-matched, and the result
 * has to still be on this origin. Prefix tests are not enough: a browser
 * normalizes a backslash to a slash in an `http(s)` URL, so `/\host/seal.png`
 * starts with one slash, reads as a path, and fetches `host`.
 *
 * Returns `null` rather than throwing, like every other parse of untrusted
 * input here (CODING_STANDARDS 2.1): a bad value means "this tenant has no
 * logo", not "this tenant has no portal".
 */
export function brandAssetUrl(value: string | null | undefined): string | null {
  const candidate = text(value);

  if (candidate === null) {
    return null;
  }

  if (candidate.startsWith("/")) {
    // A base that can never be a real origin, so "resolves to somewhere else"
    // is decidable without knowing which host is serving this request.
    const resolved = new URL(candidate, SAME_ORIGIN_PROBE);

    return resolved.origin === SAME_ORIGIN_PROBE ? candidate : null;
  }

  return URL.canParse(candidate) && new URL(candidate).protocol === "https:"
    ? candidate
    : null;
}

/**
 * The chrome for a hostname that names no municipality: the platform's own
 * (story 11), and also what a request whose tenant could not be resolved is
 * rendered in.
 */
export function platformChrome(): BrandChrome {
  return {
    applicationName: PLATFORM_APPLICATION_NAME,
    logoUrl: null,
    faviconUrl: PLATFORM_FAVICON_URL,
    headerText: null,
    footerText: null,
  };
}

/**
 * The chrome for a resolved municipality.
 *
 * `municipalityName` comes from `municipalities.name` rather than from the
 * branding row, which is why an unbranded tenant is still recognisably itself:
 * §19 lists the municipality name as part of the brandable identity, and it is
 * the one part of it that always exists.
 */
export function tenantChrome(
  municipalityName: string,
  branding: BrandChromeSource | null | undefined,
): BrandChrome {
  return {
    applicationName: text(branding?.appName) ?? municipalityName,
    logoUrl: brandAssetUrl(branding?.logoUrl),
    faviconUrl: brandAssetUrl(branding?.faviconUrl) ?? PLATFORM_FAVICON_URL,
    headerText: text(branding?.headerText),
    footerText: text(branding?.footerText),
  };
}
