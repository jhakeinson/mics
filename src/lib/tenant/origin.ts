import { normalizeHostname } from "./hostname";

/**
 * The origin a tenant's own portal is served on (PRD §10, §13).
 *
 * It exists because one thing MICS sends outward has to name a whole URL
 * rather than a path: §56.1's invitation, which Clerk redirects the invitee to
 * once they have set their credentials, and which has to land them in *their
 * municipality's* portal rather than on the platform's hostname.
 *
 * Pure, and separate from `currentTenant`, so the rule below is testable
 * without a request or a database (CODING_STANDARDS 8.1).
 */

/**
 * `tenantHostname`'s origin, taking the scheme and the port from the request
 * only when the request already arrived on that hostname.
 *
 * The host is never the request's. It is the hostname `currentTenant` resolved,
 * which came out of a verified `municipality_domains` row — so the redirect
 * target is always the tenant's own site whatever a `Host` header claimed
 * (CODING_STANDARDS 1.1, 2.3). What the request contributes is the scheme and
 * the port, which no row records and which differ between a developer's
 * `sanroque.localhost:3000` and a deployment's `https://sanroque.gov.ph`.
 *
 * Contributing them at all is gated on the request's own host matching, which
 * is what keeps the pair honest: a request that arrived somewhere else has no
 * standing to say which port this tenant answers on, so it falls back to
 * `https` and the default port — the only assumption a public deployment can
 * safely make.
 *
 * The origin is assembled from `tenantHostname` rather than returned as the
 * request URL's own `origin`, even on the matching path. `URL.origin` echoes
 * the host as it was written, so a `Host` of `sanroque.localhost.` — the
 * fully qualified spelling, which `normalizeHostname` matches — would come
 * back with its trailing dot and be a second spelling of the tenant's origin.
 * Composing it means there is exactly one.
 */
const ALLOWED_SCHEMES: ReadonlySet<string> = new Set(["http:", "https:"]);

export function tenantOrigin(tenantHostname: string, requestUrl: string): string {
  const fallback = `https://${tenantHostname}`;

  let url: URL;

  try {
    url = new URL(requestUrl);
  } catch {
    // A request URL that does not parse is not an expected condition — Next
    // builds it — but it is not worth a 500 either, and the fallback is a
    // correct origin for this tenant (CODING_STANDARDS 2.1).
    return fallback;
  }

  if (normalizeHostname(url.host) !== tenantHostname || !ALLOWED_SCHEMES.has(url.protocol)) {
    return fallback;
  }

  return `${url.protocol}//${tenantHostname}${url.port ? `:${url.port}` : ""}`;
}
