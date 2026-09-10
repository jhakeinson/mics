import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { BrowserContext, Page } from "@playwright/test";

import { computeScopeKey, SCOPE_KEY_PARAM } from "../../../src/lib/api/scope-key";

/**
 * Signing a browser in without a human, and the reason the suite can stay
 * secretless anyway.
 *
 * Almost every page in MICS is behind a session (`PROXY_UNGATED_ROUTE_PATTERNS`
 * in `src/proxy.ts`), so a journey that proves anything about a *tenant's*
 * surfaces needs an authenticated browser. `.github/workflows/e2e.yml`
 * deliberately holds no credential — its Clerk keys decode to an unresolvable
 * host — so a spec that needs one declares that with `test.skip` and is simply
 * absent from the nightly run rather than failing in it. Nothing about the
 * credential-free property changes: what needs a credential asks for one and
 * steps aside when there is none.
 *
 * The mechanism is the one AGENTS.md documents for exactly this:
 * `clerk impersonate <user_id> --instance dev --print --yes` mints a one-hour
 * actor token and prints its sign-in URL; the app's own `/sign-in` route
 * accepts the `__clerk_ticket` off it, so there is no password and no
 * interactive form. The token is a development-instance credential minted on
 * demand by an already-authenticated CLI — it is never committed, never in an
 * environment variable, and expires on its own.
 */

const run = promisify(execFile);

/**
 * What a run needs to know before it can drive an authenticated journey.
 *
 * Ids and hostnames rather than a secret: the impersonation ticket is minted
 * by the CLI at test time, so nothing here is a credential
 * (CODING_STANDARDS 3.3). The two hostnames are named rather than derived
 * because which municipality a run may switch a capability on for is a
 * property of that environment's data, not of the code.
 */
export type ClerkSessionConfig = {
  /**
   * The user to impersonate. It must be a `super_admin` (§21.1) so the run can
   * drive §36's administration API, and a `municipal_admin` of both
   * municipalities below so it can read their surfaces as an ordinary member.
   */
  readonly userId: string;
  /** The municipality the run switches the capability on for. */
  readonly enabledHostname: string;
  /** The municipality it stays off for, which is the other half of §79. */
  readonly disabledHostname: string;
  /** §30's environment the server under test evaluates in. */
  readonly environment: string;
};

/**
 * The three variables, or `null` when the run has no Clerk instance to reach —
 * which is CI, and a fork's pull request.
 *
 * All or nothing: a partially configured run would sign in and then fail on a
 * hostname it was never told about, which reads as a broken application rather
 * than as an unconfigured harness.
 */
export function clerkSessionConfig(
  env: Partial<Record<string, string>>,
): ClerkSessionConfig | null {
  const userId = env.E2E_CLERK_USER_ID;
  const enabledHostname = env.E2E_ENABLED_TENANT_HOSTNAME;
  const disabledHostname = env.E2E_DISABLED_TENANT_HOSTNAME;

  if (!userId || !enabledHostname || !disabledHostname) {
    return null;
  }

  return {
    userId,
    enabledHostname,
    disabledHostname,
    // The server's own default when the variable is unset (`src/lib/env.ts`),
    // so the flag written and the flag evaluated are the same row (§30).
    environment: env.FEATURE_FLAG_ENVIRONMENT ?? "development",
  };
}

/**
 * A fresh actor token's ticket.
 *
 * Minted per sign-in rather than once per run: a ticket is consumed when it is
 * accepted, and two origins are two sign-ins.
 */
export async function impersonationTicket(userId: string): Promise<string> {
  const { stdout } = await run("clerk", [
    "impersonate",
    userId,
    // Never the default, and never prod: `--instance dev` explicitly, because
    // the CLI resolves the default from the linked application (AGENTS.md).
    "--instance",
    "dev",
    "--print",
    "--yes",
  ]);

  const ticket = findTicket(stdout);

  if (ticket === null) {
    throw new Error(`clerk impersonate printed no ticket: ${stdout.slice(0, 200)}`);
  }

  return ticket;
}

/**
 * The ticket out of whatever the CLI printed.
 *
 * Read out of the URL's `ticket` parameter rather than out of a JSON field:
 * the CLI prints Clerk's own `…/v1/tickets/accept?ticket=<jwt>` URL, and
 * AGENTS.md's instruction is to lift that parameter and hand it to *our*
 * sign-in route as `__clerk_ticket`. The JSON around the URL is the CLI's
 * presentation; the parameter is the contract.
 */
function findTicket(stdout: string): string | null {
  const match = /[?&]ticket=([A-Za-z0-9._-]+)/.exec(stdout);

  return match?.[1] ?? null;
}

/**
 * Signs `page`'s context in on its own origin.
 *
 * Per origin, because a session cookie is: `sanroque.localhost` and
 * `localhost` are different hosts, and the hostname is the tenant
 * (CODING_STANDARDS 1.1), so browsing two municipalities is two sign-ins by
 * construction rather than by accident.
 */
export async function signIn(page: Page, userId: string): Promise<void> {
  const ticket = await impersonationTicket(userId);

  await page.goto(`/sign-in?__clerk_ticket=${ticket}`);
  // The ticket is exchanged by ClerkJS after it loads, so the session exists
  // once the sign-in route has navigated away from itself.
  await page.waitForURL((url) => !url.pathname.startsWith("/sign-in"), { timeout: 30_000 });
}

/**
 * The URL a *read* of `/api/*` has to arrive at from a browser: ADR-0004's
 * scope key, computed from the identity the platform hostname resolves to.
 *
 * The key is not a credential and buys nothing — the handler recomputes it and
 * refuses anything else — but a read without one is refused as malformed, so a
 * browser-driven read has to carry it. Computed with the application's own
 * function so the harness cannot disagree with the handler about what the key
 * is.
 *
 * The identity is the platform hostname's: no tenant, no role, no permissions
 * and no scope, which is what §20.2 resolves a platform actor to however
 * privileged they are.
 */
export function platformReadUrl(path: string): string {
  const key = computeScopeKey({
    municipalityId: null,
    actorRole: null,
    permissions: [],
    scope: null,
  });

  return `${path}${path.includes("?") ? "&" : "?"}scopeKey=${key}`;
}

/**
 * The scope key for a *tenant member's* session, taken from the application
 * rather than recomputed (ADR-0004).
 *
 * `platformReadUrl` can build its own because the platform identity is all
 * nulls (§20.2). A member's is not: the key hashes the resolved
 * `municipalityId`, the mirrored role, the session's permissions and the
 * scope, and a harness that assembled those itself would be a second
 * implementation of the resolver — and the copy that drifts. §14 also means
 * the municipality's id is not something a browser can learn, deliberately, so
 * there is nothing to assemble it from.
 *
 * So the key is read off a request the application makes for itself.
 * `/diagnostics` renders `currentScopeKey()` into its browser probe (ADR-0001's
 * amendment: "the browser cannot derive one, so the render hands it down"), and
 * clicking the probe sends it on a real `apiFetch`. Capturing that URL is the
 * one way to hold the key the handler will recompute without asserting what it
 * should be.
 *
 * `null` when the session resolves to nobody — an invitee whose membership has
 * not been mirrored yet has no identity to key by, and no read of theirs will
 * get as far as needing one.
 */
export async function sessionScopeKey(context: BrowserContext): Promise<string | null> {
  const page = await context.newPage();

  try {
    await page.goto("/diagnostics");

    const probe = page.getByRole("button", { name: "Succeed" });

    if ((await probe.count()) === 0) {
      // The page rendered its refusal rather than its probe, which is the
      // unresolved case above.
      return null;
    }

    const sent = page.waitForRequest(
      (request) => request.url().includes("/api/diagnostics"),
      { timeout: 30_000 },
    );

    await probe.click();

    return new URL((await sent).url()).searchParams.get(SCOPE_KEY_PARAM);
  } finally {
    await page.close();
  }
}

/**
 * Switches a capability on or off for one municipality through §36's
 * administration API — the surface a super administrator actually uses, and
 * never the table (which is the point of the assertion this serves).
 */
export async function writeMunicipalityFlag(
  context: BrowserContext,
  target: { key: string; municipalityId: string; environment: string; enabled: boolean },
): Promise<void> {
  const response = await context.request.put(
    `/api/platform/feature-flags/${target.key}/municipalities/${target.municipalityId}`,
    { data: { environment: target.environment, enabled: target.enabled } },
  );

  if (!response.ok()) {
    throw new Error(
      `Writing ${target.key} for ${target.municipalityId} failed: ` +
        `${response.status()} ${await response.text()}`,
    );
  }
}
