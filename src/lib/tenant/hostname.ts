/**
 * Hostname parsing for tenant resolution (PRD §13).
 *
 * These functions are deliberately pure and database-free so they can run in
 * middleware and be unit tested (PRD §78, "domain normalization"). They
 * classify a hostname; they do not decide which tenant exists — that is a
 * server-side database lookup against `municipality_domains`.
 */

/**
 * Matches PRD §12 `domain_type`, plus the tenant-less platform domain.
 *
 * The two tenant-bearing cases carry the normalized hostname they were read
 * from, because that is the key `municipality_domains` is looked up by and
 * normalizing it a second time to get it back invites the two forms to drift.
 */
export type HostnameResolution =
  | { kind: "PLATFORM" }
  | { kind: "PLATFORM_SUBDOMAIN"; slug: string; hostname: string }
  | { kind: "CUSTOM_DOMAIN"; hostname: string };

export type HostnameConfig = {
  /** Hostnames that are the platform itself rather than a tenant (§8.1). */
  platformHostnames: string[];
  /** Root domain that platform subdomains hang off (§8.2). */
  rootDomain: string;
};

/**
 * Subdomains that must never resolve to a tenant, even if a municipality
 * somehow claims the slug.
 *
 * Exported as the list rather than the set so a test can enumerate it: a slug
 * added here without a case holding it to the rule is untested.
 */
export const RESERVED_SLUGS = [
  "www",
  "api",
  "app",
  "admin",
  "platform",
  "static",
  "assets",
  "cdn",
  "mail",
  "auth",
  "clerk",
  "vercel",
] as const;

const RESERVED_SLUG_SET: ReadonlySet<string> = new Set(RESERVED_SLUGS);

const HOSTNAME_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/;
const SLUG_PATTERN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const PORT_PATTERN = /^\d+$/;

/**
 * The root domain a deployment that names none falls back to, so a local
 * `<slug>.localhost` still classifies as a platform subdomain (PRD §10).
 * Shared by `serverEnv()` and `src/proxy.ts`, which read the variable through
 * different paths (CODING_STANDARDS 3.1) and must not disagree about its
 * default.
 */
export const DEFAULT_ROOT_DOMAIN = "localhost";

/**
 * Lowercases, strips the port and any trailing root dot, and rejects anything
 * that is not a plausible hostname.
 *
 * Returns null rather than throwing: a malformed Host header is an untrusted
 * input, not an exceptional condition.
 */
export function normalizeHostname(raw: string | null | undefined): string | null {
  if (!raw) {
    return null;
  }

  let hostname = raw.trim().toLowerCase();

  // An IPv6 host arrives bracketed, e.g. "[::1]:3000".
  if (hostname.startsWith("[")) {
    const closing = hostname.indexOf("]");
    hostname = closing === -1 ? hostname : hostname.slice(1, closing);
  } else {
    const colon = hostname.indexOf(":");

    if (colon !== -1) {
      // The part after the colon has to actually be a port. Splitting on the
      // colon alone read "http://sanroque.localhost" as the host "http",
      // turning a Host header that carries a scheme into a plausible-looking
      // hostname instead of the malformed input it is.
      if (!PORT_PATTERN.test(hostname.slice(colon + 1))) {
        return null;
      }

      hostname = hostname.slice(0, colon);
    }
  }

  // Drop the trailing dot of a fully qualified name so "a.test." === "a.test".
  if (hostname.endsWith(".")) {
    hostname = hostname.slice(0, -1);
  }

  if (!hostname || !HOSTNAME_PATTERN.test(hostname)) {
    return null;
  }

  return hostname;
}

/**
 * Classifies a hostname as the platform, a platform subdomain, or a custom
 * domain. Returns null when the hostname is unusable.
 */
export function resolveHostname(
  raw: string | null | undefined,
  config: HostnameConfig,
): HostnameResolution | null {
  const hostname = normalizeHostname(raw);

  if (!hostname) {
    return null;
  }

  const platformHostnames = config.platformHostnames
    .map((candidate) => normalizeHostname(candidate))
    .filter((candidate): candidate is string => candidate !== null);

  if (platformHostnames.includes(hostname)) {
    return { kind: "PLATFORM" };
  }

  const rootDomain = normalizeHostname(config.rootDomain);

  if (rootDomain && hostname.endsWith(`.${rootDomain}`)) {
    const slug = hostname.slice(0, -(rootDomain.length + 1));

    // Only a single label is a tenant slug: "a.b.root" is not "a.b".
    if (!SLUG_PATTERN.test(slug) || RESERVED_SLUG_SET.has(slug)) {
      return { kind: "PLATFORM" };
    }

    return { kind: "PLATFORM_SUBDOMAIN", slug, hostname };
  }

  return { kind: "CUSTOM_DOMAIN", hostname };
}

export function parsePlatformHostnames(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((hostname) => hostname.trim())
    .filter(Boolean);
}
