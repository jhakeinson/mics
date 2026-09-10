import { inboundHostname } from "./headers";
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
 * `tenantHostname`'s origin, taking the scheme and the port from the request's
 * headers only when the request already arrived on that hostname.
 *
 * The host is never the client's. It is the hostname `currentTenant` resolved,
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
 * **Headers and not `request.url`.** This took `request.url` until #65 found
 * the invitation emailing a dead link: Next builds that URL from the host the
 * server is listening on rather than from the request's, so it reads
 * `http://localhost:3000/...` on the very request that arrived on
 * `sanroque.localhost:3000`. The host then never matched, the fallback was
 * always taken, and every locally issued invitation pointed at
 * `https://sanroque.localhost` — no port, wrong scheme, nothing serving it.
 * `inboundHostname` is the header pair the proxy and the resolver already
 * agree on, so the hostname this compares is the hostname the request was
 * actually served as (CODING_STANDARDS 1.1).
 *
 * The origin is assembled from `tenantHostname` rather than echoed back from
 * the header. A `Host` of `sanroque.localhost.` — the fully qualified
 * spelling, which `normalizeHostname` matches — would otherwise come back with
 * its trailing dot and be a second spelling of the tenant's origin. Composing
 * it means there is exactly one.
 */
const ALLOWED_SCHEMES: ReadonlySet<string> = new Set(["http", "https"]);

/**
 * The scheme the request reached the edge on.
 *
 * `x-forwarded-proto` is the only honest source: TLS is terminated at the
 * proxy, so the connection this process sees is plaintext even when the
 * visitor's was not. Vercel sets it on every request, as does any proxy worth
 * putting in front of an application, and it may carry a list when a request
 * crossed more than one — the first entry is the one the client spoke.
 *
 * Absent, there is no proxy, which locally means `next dev` over plain HTTP —
 * so `http` rather than `https`. That is the case that was broken: an invitee
 * sent to `https://sanroque.localhost:3000` reaches a dev server that speaks
 * no TLS. A deployment that terminated TLS itself and set no header would be
 * described as `http` here and is the one configuration this gets wrong; every
 * proxied one, which is all of ours, sets the header.
 */
function forwardedScheme(headers: Headers): string {
  const declared = headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();

  if (declared === undefined || !ALLOWED_SCHEMES.has(declared)) {
    return "http";
  }

  return declared;
}

export function tenantOrigin(tenantHostname: string, headers: Headers): string {
  const inbound = inboundHostname(headers);

  if (inbound === null || normalizeHostname(inbound) !== tenantHostname) {
    return `https://${tenantHostname}`;
  }

  return composeOrigin(tenantHostname, inbound, headers);
}

/**
 * The same origin, for a request that arrived on the *platform's* hostname
 * (PRD §8.1, §21.4; #68).
 *
 * `tenantOrigin` refuses to take the scheme and the port from a request that
 * arrived somewhere else, and that gate is right for the case it guards: a
 * request on one tenant's hostname has no standing to say which port another
 * tenant answers on. A platform request is the one case where it is wrong.
 *
 * §21.4's invitation is issued *from* the platform hostname into a municipality
 * the actor named, so the inbound hostname never matches by construction —
 * `platformRoute` refuses any request that resolved to a tenant at all (§20.2).
 * Under the gate every platform-issued invitation would fall back to
 * `https://<tenant>` with no port, which is precisely the dead link #65 found:
 * locally that is `https://sanroque.localhost`, where nothing is listening and
 * no TLS is spoken.
 *
 * What makes taking them honest here is that the scheme and the port are
 * properties of the *deployment* rather than of either hostname. A tenant's
 * subdomain and the platform's own hostname are the same origin's host with a
 * different label (§10), served by one process behind one proxy — so the port
 * this request arrived on is the port that tenant answers on, and the scheme
 * the proxy declared is the scheme it terminated for both.
 *
 * The host is still never the caller's: it is `tenantHostname`, which came out
 * of a verified `municipality_domains` row, and the inbound value contributes
 * nothing but a port number (CODING_STANDARDS 1.1, 2.3).
 *
 * That the port and the scheme are taken unguarded is the one thing this gives
 * up, and it is worth saying plainly. `tenantOrigin`'s host match is what
 * ordinarily stops a forged `Host` contributing them, and there is no match to
 * make here. What replaces it is who can call this at all: `platformRoute`
 * admits only a `super_admin`, and the only link a forged header could bend is
 * one on an invitation that same actor is sending. The gate would cost every
 * locally issued invitation its port and defend against nobody.
 */
export function platformIssuedTenantOrigin(
  tenantHostname: string,
  headers: Headers,
): string {
  const inbound = inboundHostname(headers);

  return inbound === null
    ? `https://${tenantHostname}`
    : composeOrigin(tenantHostname, inbound, headers);
}

/**
 * The tenant's hostname, with the scheme and the port the request carries.
 *
 * Composed rather than echoed back from the header, so there is exactly one
 * spelling of a tenant's origin: a `Host` of `sanroque.localhost.` — the fully
 * qualified form, which `normalizeHostname` matches — would otherwise come back
 * with its trailing dot.
 */
function composeOrigin(
  tenantHostname: string,
  inbound: string,
  headers: Headers,
): string {
  const scheme = forwardedScheme(headers);

  let port: string;

  try {
    // Parsed rather than split on the last colon, so a bracketed IPv6 host is
    // read the way `normalizeHostname` reads it rather than losing its address
    // to its own separators.
    port = new URL(`${scheme}://${inbound}`).port;
  } catch {
    // A host header that will not parse is not an expected condition, but it
    // is not worth a 500 either, and the fallback is a correct origin for this
    // tenant (CODING_STANDARDS 2.1).
    return `https://${tenantHostname}`;
  }

  return `${scheme}://${tenantHostname}${port ? `:${port}` : ""}`;
}

/**
 * Where §56.1's invitee is sent once Clerk has accepted their ticket: their own
 * municipality's sign-up page.
 *
 * The origin alone is not enough, and #65 found that out the same way it found
 * the scheme: by watching a real invitation fail. Clerk appends
 * `__clerk_status=sign_up` and `__clerk_ticket` to whatever `redirect_url` the
 * invitation carried and expects that page to complete the flow — its own
 * documentation says the target "must handle the authentication flow in your
 * code", by mounting `<SignUp/>` or a custom one. Pointed at the origin, the
 * invitee landed on the municipality's public landing page, which mounts
 * neither: the ticket sat unread in the address bar, the invitation stayed
 * `pending`, and nothing on screen said anything was wrong.
 *
 * `/sign-up` is that page (`src/app/(auth)/sign-up`), and it is reachable
 * unauthenticated because `src/proxy.ts` leaves it ungated — which it has to
 * be, since the whole point is that the invitee has no account yet.
 *
 * On the tenant's own origin rather than the platform's, for §56.1's reason:
 * the account is created on the hostname that *is* the tenant
 * (CODING_STANDARDS 1.1), so the session it ends up with belongs to the
 * municipality that invited them.
 */
const SIGN_UP_PATH = "/sign-up";

export function invitationLandingUrl(tenantHostname: string, headers: Headers): string {
  return `${tenantOrigin(tenantHostname, headers)}${SIGN_UP_PATH}`;
}

/**
 * The same page, for §21.4's invitation issued from the platform's own
 * hostname (#68).
 *
 * The target is identical — the invitee still lands on *their* municipality's
 * `/sign-up`, never on the platform's, because that is where the account whose
 * session belongs to that tenant is created (§56.1, CODING_STANDARDS 1.1). Only
 * where the scheme and the port come from differs, and
 * `platformIssuedTenantOrigin` says why.
 */
export function platformInvitationLandingUrl(
  tenantHostname: string,
  headers: Headers,
): string {
  return `${platformIssuedTenantOrigin(tenantHostname, headers)}${SIGN_UP_PATH}`;
}
