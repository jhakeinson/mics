/**
 * Headers the middleware sets for server components and route handlers.
 *
 * The middleware always overwrites these, so a client cannot forge them
 * (PRD §80). They are a *hint* carrying the already-parsed hostname; the
 * authoritative tenant is still the database lookup keyed by it (PRD §14).
 */
export const TENANT_HEADERS = {
  hostname: "x-mics-hostname",
  domainKind: "x-mics-domain-kind",
  slug: "x-mics-tenant-slug",
} as const;

export const TENANT_HEADER_NAMES = Object.values(TENANT_HEADERS);

/**
 * The hostname the request arrived on, as the client and any proxy in front of
 * us stated it.
 *
 * `x-forwarded-host` is preferred because Vercel sets it, and it is the only
 * one of the two a proxy is allowed to rewrite. Returned raw: normalizing and
 * classifying it is `resolveHostname`'s job, and returning null rather than
 * throwing on a missing header follows CODING_STANDARDS 2.1.
 *
 * Shared by `src/proxy.ts` and the server-side resolver so the tenant a
 * request is logged under and the tenant it is served as cannot be read from
 * two different headers (CODING_STANDARDS 1.1).
 */
export function inboundHostname(headers: Headers): string | null {
  return headers.get("x-forwarded-host") ?? headers.get("host");
}
