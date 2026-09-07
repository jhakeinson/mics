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
