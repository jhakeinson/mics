import { type HostnameConfig, resolveHostname } from "@/lib/tenant/hostname";

/**
 * Whether a hostname a super administrator typed is one the platform may hand
 * to a municipality, and what it is stored as (PRD §8.2, §12).
 *
 * Pure, and the reason the assignment has a pure seam at all: the whole
 * question is one function of a string and the deployment's hostname
 * configuration, and CODING_STANDARDS 8.1 wants it decided without a database.
 * It is `resolveHostname`'s classification read from the other end — the
 * classifier says which tenant a request's Host header names, this says
 * whether a hostname may be *given* to a tenant — so the two agree on the
 * normalized form by construction rather than by two spellings of the same
 * rules (CODING_STANDARDS 2.1).
 */

/** Why a hostname may not be assigned. For the log, not for the caller. */
export type SubdomainRejection =
  /** Not a usable hostname at all: a scheme, a space, a bare port. */
  | "MALFORMED_HOSTNAME"
  /**
   * A hostname outside the platform's root domain. A municipality's own domain
   * is a `CUSTOM_DOMAIN` and is proven by DNS before it serves anything
   * (§8.3), which is Phase 11's business and not this operation's.
   */
  | "NOT_A_PLATFORM_SUBDOMAIN"
  /**
   * A name under the root domain that is nobody's tenant slug: the platform's
   * own hostname (§8.1), one of `RESERVED_SLUGS`, or a deeper name than the
   * single label a slug is. Tenant resolution refuses to read a tenant out of
   * any of them, so assigning one would store a row that can never serve the
   * municipality it names — which is why they share one reason rather than
   * being told apart by rules restated here.
   */
  | "RESERVED_HOSTNAME";

export type PlatformSubdomainVerdict =
  | {
      readonly kind: "ASSIGNABLE";
      /** The normalized hostname, which is the form the column stores. */
      readonly hostname: string;
    }
  | { readonly kind: "REJECTED"; readonly reason: SubdomainRejection };

/**
 * Classifies what a caller supplied, normalizing it on the way through.
 *
 * Normalization is this function's answer and not a step a caller may skip:
 * `hostname` on the verdict is the lowercased, portless form, so the row that
 * gets written cannot spell the host differently from the lookup that resolves
 * it. `UNIQUE(hostname)` (§12) is then the backstop for a race rather than the
 * mechanism that keeps two spellings apart.
 */
export function resolvePlatformSubdomain(
  raw: string | null | undefined,
  config: HostnameConfig,
): PlatformSubdomainVerdict {
  const classified = resolveHostname(raw, config);

  if (classified === null) {
    return { kind: "REJECTED", reason: "MALFORMED_HOSTNAME" };
  }

  switch (classified.kind) {
    case "PLATFORM_SUBDOMAIN":
      // The slug the classifier also produced is deliberately dropped: what
      // gets stored and looked up is the whole hostname (§12), and a second
      // form of the same fact on the verdict would invite a caller to key
      // something by it.
      return { kind: "ASSIGNABLE", hostname: classified.hostname };
    case "PLATFORM":
      return { kind: "REJECTED", reason: "RESERVED_HOSTNAME" };
    case "CUSTOM_DOMAIN":
      return { kind: "REJECTED", reason: "NOT_A_PLATFORM_SUBDOMAIN" };
  }
}
