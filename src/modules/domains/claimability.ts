import {
  type HostnameConfig,
  normalizeHostname,
  RESERVED_SLUGS,
  resolveHostname,
} from "@/lib/tenant/hostname";

import type { DomainType } from "@/db/schema";

/**
 * Whether a hostname a municipal administrator typed is one they may claim, and
 * what it would be stored as (PRD §8.3, §12, §87; ticket #137).
 *
 * The verdict beside `resolvePlatformSubdomain`, and its mirror image. That one
 * answers the platform's question — *may this hostname be handed to a
 * municipality as a subdomain of ours* — and turns a `CUSTOM_DOMAIN` into a
 * refusal. This answers the tenant's — *may this municipality register this
 * hostname* — and a `CUSTOM_DOMAIN` is the ordinary case. Both read
 * `resolveHostname`'s classification rather than restating the slug and
 * reserved-name rules, so all three agree on the normalized form by
 * construction (CODING_STANDARDS 2.1, 8.1).
 *
 * Pure, and free of the database, which is the seam's whole point: every claim
 * rule §12 lists is a function of the string and the deployment's hostname
 * configuration — **except one**. "Already registered" needs a query, so it is
 * deliberately not here: `UNIQUE(hostname)` is what decides it, and the
 * `CONFLICT` it raises says nothing about which municipality holds the
 * hostname (§7.2, §15, story 12).
 */

/**
 * Why a hostname may not be claimed. **For the log, not for the caller** (§85,
 * CODING_STANDARDS 7.1): the administrator is told their hostname was refused,
 * and which rule refused it is the operator's to read.
 *
 * Four reasons where `SubdomainRejection` has three, and the extra one is
 * deliberate. `resolveHostname` folds "the platform's own hostname" and "a
 * reserved slug under our root domain" into a single `PLATFORM`, correctly:
 * neither resolves a tenant, so for *assignment* they are one answer. For an
 * operator reading story 16's log they are two different mistakes — one is
 * somebody trying to claim `mics.gov.ph` itself, the other is somebody choosing
 * `admin` as their subdomain — so this verdict tells them apart, and needs
 * `RESERVED_SLUGS` to do it.
 */
export type ClaimRefusal =
  /** Not a usable hostname at all: a scheme, a space, a bare port, an empty string. */
  | "MALFORMED_HOSTNAME"
  /**
   * A wildcard, e.g. `*.gov.ph` (§12's claim rules).
   *
   * Its own reason rather than `MALFORMED_HOSTNAME`, though that is where it
   * would otherwise land — `HOSTNAME_PATTERN` has no `*` and `normalizeHostname`
   * returns null for one. The two are the same refusal to the administrator and
   * different facts to the operator: a malformed hostname is a typo, a wildcard
   * is somebody asking for every subdomain of a zone at once, which is a
   * platform-shaped request and the thing §12 names separately. Reported as
   * itself so that request is visible in the log rather than filed as a typo.
   */
  | "WILDCARD_HOSTNAME"
  /** One of the platform's own hostnames (§8.1) — claiming it would shadow a platform route. */
  | "PLATFORM_HOSTNAME"
  /**
   * A name under the platform's root domain that is nobody's tenant slug: one
   * of `RESERVED_SLUGS`, or a deeper name than the single label a slug is.
   * Tenant resolution reads no tenant out of either, so a row holding one could
   * never serve the municipality that claimed it.
   */
  | "RESERVED_SUBDOMAIN";

export type HostnameClaim =
  | {
      readonly kind: "CLAIMABLE";
      /** The normalized hostname, which is the form the column stores. */
      readonly hostname: string;
      /**
       * Which of §12's two kinds the row would be — and therefore whether the
       * registration mints a verification token and whether the hostname
       * resolves at once. The classifier's answer, carried on the verdict so
       * the caller does not classify a second time and reach a different one.
       */
      readonly domainType: DomainType;
    }
  | { readonly kind: "REFUSED"; readonly reason: ClaimRefusal };

/**
 * The platform's own hostnames, normalized — the one rule this file restates.
 *
 * `resolveHostname` applies it internally and then discards which of its two
 * paths reached `PLATFORM`, so telling `PLATFORM_HOSTNAME` from
 * `RESERVED_SUBDOMAIN` means asking the cheaper of the two questions again.
 * Membership is asked here rather than the reserved-slug rule because it is the
 * smaller restatement: the slug rule would mean re-deriving the label under the
 * root domain and re-checking `SLUG_PATTERN`, which is the classifier's whole
 * body.
 */
function isPlatformHostname(hostname: string, config: HostnameConfig): boolean {
  return config.platformHostnames.some(
    (candidate) => normalizeHostname(candidate) === hostname,
  );
}

const RESERVED_SLUG_SET: ReadonlySet<string> = new Set(RESERVED_SLUGS);

/**
 * Whether the hostname is one of `RESERVED_SLUGS` under the root domain.
 *
 * Only used to make the *log* more precise — both this and the deeper-name case
 * are `RESERVED_SUBDOMAIN`, so a wrong answer here cannot widen what may be
 * claimed. That is why it is allowed to be the simple suffix test rather than a
 * second copy of the classifier.
 */
export function isReservedSubdomain(hostname: string, config: HostnameConfig): boolean {
  const rootDomain = normalizeHostname(config.rootDomain);

  if (!rootDomain || !hostname.endsWith(`.${rootDomain}`)) {
    return false;
  }

  return RESERVED_SLUG_SET.has(hostname.slice(0, -(rootDomain.length + 1)));
}

/**
 * Classifies what a municipal administrator supplied, normalizing it on the way
 * through.
 *
 * Normalization is this function's answer and not a step a caller may skip:
 * `hostname` on the verdict is the lowercased, portless form, so the row that
 * gets written cannot spell the host differently from the lookup that resolves
 * it (§12, §13).
 *
 * A hostname under the platform's root domain is **claimable**, as a
 * `PLATFORM_SUBDOMAIN` — #137's second decision. It has nothing to prove by
 * DNS, so the registration writes it verified and serving and it resolves at
 * once. That deliberately moves a decision #31 placed with the platform onto
 * the tenant: a super administrator assigning a subdomain and a municipal
 * administrator self-serving one now reach the same table through two
 * operations, over this one shared pure seam.
 */
export function resolveHostnameClaim(
  raw: string | null | undefined,
  config: HostnameConfig,
): HostnameClaim {
  // Before normalization, because `normalizeHostname` would return null for a
  // wildcard and the refusal would arrive as a typo. Tested against the raw
  // string for the same reason: there is nothing left of the `*` afterwards.
  if (typeof raw === "string" && raw.includes("*")) {
    return { kind: "REFUSED", reason: "WILDCARD_HOSTNAME" };
  }

  const classified = resolveHostname(raw, config);

  if (classified === null) {
    return { kind: "REFUSED", reason: "MALFORMED_HOSTNAME" };
  }

  switch (classified.kind) {
    case "CUSTOM_DOMAIN":
      return {
        kind: "CLAIMABLE",
        hostname: classified.hostname,
        domainType: "CUSTOM_DOMAIN",
      };
    case "PLATFORM_SUBDOMAIN":
      return {
        kind: "CLAIMABLE",
        hostname: classified.hostname,
        domainType: "PLATFORM_SUBDOMAIN",
      };
    case "PLATFORM": {
      // The classifier reached `PLATFORM` by one of two routes and did not say
      // which; `normalizeHostname` cannot fail here, because the classifier
      // already normalized the same string successfully.
      const hostname = normalizeHostname(raw)!;

      return {
        kind: "REFUSED",
        reason: isPlatformHostname(hostname, config)
          ? "PLATFORM_HOSTNAME"
          : "RESERVED_SUBDOMAIN",
      };
    }
  }
}
