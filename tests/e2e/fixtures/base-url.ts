import { parsePlatformHostnames } from "../../../src/lib/tenant/hostname";

/**
 * Turning a tenant hostname into the origin a browser run points at.
 *
 * The hostname is the tenant (CODING_STANDARDS 1.1), so from Phase 2 onward
 * every isolation test is the same journey replayed against another
 * municipality's hostname. That makes the origin a fixture input rather than a
 * per-test concern, and this is the pure half of it — the half a unit test can
 * hold still without a browser.
 */

/** Loopback names, which are served over http in development and in CI. */
const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "0.0.0.0"]);

/**
 * A tenant subdomain of `localhost`, which RFC 6761 reserves as loopback and
 * every browser resolves without an /etc/hosts entry. This is how a local run
 * browses two municipalities (PRD §10), and it is served over http like the
 * root it hangs off.
 */
const LOCAL_SUFFIX = ".localhost";

/**
 * RFC 2606's reserved testing TLD, which no registry delegates — so a name
 * under it can only ever be reached through a resolver rule this machine
 * declared. The seeded custom domain lives here (`DEMO_CUSTOM_DOMAIN`, #142),
 * because a `.localhost` name can never be a `CUSTOM_DOMAIN`; and it is served
 * by the same local server as everything else, so it is plain http like
 * `.localhost` rather than the https a real tenant domain gets.
 */
const TEST_SUFFIX = ".test";

/** Rejects anything that is an origin, a path or a credential, not a hostname. */
const HOSTNAME_SHAPE = /^[a-z0-9.[\]:-]+$/;

/**
 * The origin for `hostname`, with the scheme its deployment implies: http for
 * loopback, https everywhere else, because a real tenant domain is served over
 * TLS and a browser treats the two origins differently (cookies, secure
 * contexts).
 *
 * Throws rather than returning a sentinel, unlike `normalizeHostname`
 * (CODING_STANDARDS 2.1): this value is harness configuration, not untrusted
 * request input, and a misconfigured run should fail before it opens a browser
 * against the wrong origin.
 */
export function tenantBaseUrl(hostname: string): string {
  const normalized = hostname.trim().toLowerCase().replace(/\/+$/, "");

  if (!normalized || !HOSTNAME_SHAPE.test(normalized)) {
    throw new Error(
      `Not a tenant hostname: ${JSON.stringify(hostname)}. ` +
        "Expected a host, optionally with a port, and no scheme or path.",
    );
  }

  const host = normalized.split(":")[0];
  const isLocal =
    LOCAL_HOSTNAMES.has(host) || host.endsWith(LOCAL_SUFFIX) || host.endsWith(TEST_SUFFIX);
  const scheme = isLocal ? "http" : "https";

  return `${scheme}://${normalized}`;
}

/**
 * The hostname a run browses when a test names no tenant: the platform's own,
 * which is the first entry of `PLATFORM_HOSTNAMES` (PRD §8.1).
 *
 * Parsed with the application's own `parsePlatformHostnames`, so the harness
 * and the middleware cannot disagree about what that variable means.
 *
 * An unset variable falls back rather than throwing, unlike a malformed
 * hostname below: `serverEnv()` defaults the same variable to the same value
 * (`src/lib/env.ts`), so the fallback is the deployment's own answer, not the
 * harness guessing.
 */
export function platformHostname(env: Partial<Record<string, string>>): string {
  return parsePlatformHostnames(env.PLATFORM_HOSTNAMES)[0] ?? "localhost:3000";
}

/**
 * `hostname` with the port the run's own server listens on, which is the port
 * the platform hostname names.
 *
 * `municipality_domains` stores portless hostnames, as `normalizeHostname`
 * returns them, but a browser has to be told which port to knock on. This is
 * the only place the two meet, so a seeded hostname stays the seed's value and
 * the port stays the deployment's (PRD §10).
 */
export function withPlatformPort(
  hostname: string,
  env: Partial<Record<string, string>>,
): string {
  const port = platformHostname(env).split(":")[1];

  return port ? `${hostname}:${port}` : hostname;
}
