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
  const scheme = LOCAL_HOSTNAMES.has(host) ? "http" : "https";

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
