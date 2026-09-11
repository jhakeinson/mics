import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { Browser, BrowserContext, Page } from "@playwright/test";

import { computeScopeKey, SCOPE_KEY_PARAM } from "../../../src/lib/api/scope-key";

import { platformHostname, tenantBaseUrl, withPlatformPort } from "./base-url";
import { usersWithEmail } from "./clerk-cli";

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
 * An address and two hostnames rather than a secret: the impersonation ticket
 * is minted by the CLI at test time, so nothing here is a credential
 * (CODING_STANDARDS 3.3). All three name that environment's *data* rather than
 * anything about the code — which municipality a run may switch a capability on
 * for, and which account it drives as — so all three are variables and none has
 * a default.
 */
export type ClerkSessionConfig = {
  /**
   * How the run names the administrator it drives as — an email address, or a
   * `user_…` id.
   *
   * That user must be a `super_admin` (§21.1) so the run can drive §36's
   * administration API, and a `municipal_admin` of both municipalities below so
   * it can read their surfaces as an ordinary member. It is a *persistent*
   * fixture account and not one the run creates: the person the run creates is
   * the invitee, whose address is minted per run and whose id is looked up from
   * it (`./clerk-invitation.ts`).
   *
   * An address is preferred to an id, and `actorUserId` resolves one to the
   * other. A Clerk id is minted by the instance, so it changes whenever the
   * development instance is rebuilt or the fixture account is recreated — and a
   * stale id fails *mid-journey*, as a session refusal that reads like an
   * application bug. An address is chosen by whoever made the account, so it
   * survives that, and a lookup that finds nobody can say so before the browser
   * opens. An id is still accepted, for a run that would rather name one.
   */
  readonly actor: string;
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
 *
 * Synchronous, deliberately, because `test.skip` is decided when the file is
 * loaded: a run that cannot reach Clerk has to be *absent* rather than failing,
 * and asking Clerk who the actor is would make that decision await a network
 * call. So the address is carried unresolved and `actorUserId` resolves it at
 * sign-in.
 *
 * `E2E_CLERK_USER_EMAIL` wins over `E2E_CLERK_USER_ID` when both are set. The
 * id is still read, so an existing `.env` keeps working.
 */
export function clerkSessionConfig(
  env: Partial<Record<string, string>>,
): ClerkSessionConfig | null {
  const actor = env.E2E_CLERK_USER_EMAIL || env.E2E_CLERK_USER_ID;
  const enabledHostname = env.E2E_ENABLED_TENANT_HOSTNAME;
  const disabledHostname = env.E2E_DISABLED_TENANT_HOSTNAME;

  if (!actor || !enabledHostname || !disabledHostname) {
    return null;
  }

  return {
    actor,
    enabledHostname,
    disabledHostname,
    // The server's own default when the variable is unset (`src/lib/env.ts`),
    // so the flag written and the flag evaluated are the same row (§30).
    environment: env.FEATURE_FLAG_ENVIRONMENT ?? "development",
  };
}

/**
 * Clerk's own prefix for a user id, which is what tells an id from an address.
 *
 * A prefix test rather than an `@` test: `user_…` is Clerk's documented shape,
 * and anything else is handed to the lookup, which reports what it could not
 * find. A typo'd address therefore fails as "no such user" rather than as a
 * malformed impersonation.
 */
const USER_ID_PREFIX = "user_";

/** Resolved once per process: the same actor signs in several times per run. */
const resolvedActors = new Map<string, Promise<string>>();

/**
 * The Clerk user id behind `actor`, resolving an address if that is what it is.
 *
 * Memoized, because a journey signs in on every origin it visits
 * (`signIn` explains why) and the answer cannot change during a run.
 *
 * Both failures are stated in the harness's own terms rather than left to
 * surface later as a refused session: nobody with that address, and more than
 * one. The second matters because impersonating an arbitrary one of two
 * accounts would make the run's authority depend on Clerk's ordering.
 */
export async function actorUserId(actor: string): Promise<string> {
  if (actor.startsWith(USER_ID_PREFIX)) {
    return actor;
  }

  const cached = resolvedActors.get(actor);

  if (cached !== undefined) {
    return cached;
  }

  const resolving = (async () => {
    const found = await usersWithEmail(actor);

    if (found.length === 0) {
      throw new Error(
        `No Clerk development-instance user has the address ${actor} ` +
          `(E2E_CLERK_USER_EMAIL). Create the fixture account, or point the ` +
          `variable at an existing super_admin who is a municipal_admin of ` +
          `both E2E_ENABLED_TENANT_HOSTNAME and E2E_DISABLED_TENANT_HOSTNAME.`,
      );
    }

    if (found.length > 1) {
      throw new Error(
        `${found.length} Clerk users share the address ${actor} ` +
          `(E2E_CLERK_USER_EMAIL), so the run cannot tell which one it is ` +
          `meant to be: ${found.map((user) => user.id).join(", ")}.`,
      );
    }

    return found[0]!.id;
  })();

  // Cached before it settles, so two concurrent sign-ins make one lookup; a
  // rejection is cached with it, which is right — the address does not become
  // resolvable by being asked twice.
  resolvedActors.set(actor, resolving);

  return resolving;
}

/**
 * A fresh actor token's ticket.
 *
 * Minted per sign-in rather than once per run: a ticket is consumed when it is
 * accepted, and two origins are two sign-ins.
 */
export async function impersonationTicket(actor: string): Promise<string> {
  const userId = await actorUserId(actor);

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
 *
 * `actor` is an address or an id, whichever the caller holds: the run's own
 * administrator comes from the environment as an address, and the invitee is an
 * id the harness has just looked up.
 */
export async function signIn(page: Page, actor: string): Promise<void> {
  const ticket = await impersonationTicket(actor);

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

/**
 * A signed-in browser on one tenant's origin, closed by the caller.
 *
 * The origin is the whole point: a journey is only meaningful on a hostname
 * (§14), and `withPlatformPort` puts the run's own port on the hostname
 * `municipality_domains` stores without one — so a worktree serving on 3041 is
 * browsed on 3041 and nothing has to be told which (`../fixtures/base-url`).
 *
 * Here rather than in each spec because three of them now need it, and a copy
 * that drifted would be a spec browsing a *different* origin than the one the
 * suite's base URL names — which reads as a tenant resolution bug rather than
 * as a harness one.
 */
export async function signedInAt(
  browser: Browser,
  hostname: string,
  actor: string,
  env: Partial<Record<string, string>> = process.env,
): Promise<BrowserContext> {
  const context = await browser.newContext({
    baseURL: tenantBaseUrl(withPlatformPort(hostname, env)),
  });
  const page = await context.newPage();

  await signIn(page, actor);
  await page.close();

  return context;
}

/**
 * The same, on the platform's own hostname — which already carries the run's
 * port (§8.1), so there is nothing to add to it.
 *
 * This is the context §36's administration API is driven from: a super
 * administrator acts on the platform, and the capability they switch on is
 * read by a tenant browsed from a different origin entirely.
 */
export async function signedInAtPlatform(
  browser: Browser,
  actor: string,
  env: Partial<Record<string, string>> = process.env,
): Promise<BrowserContext> {
  const context = await browser.newContext({
    baseURL: tenantBaseUrl(platformHostname(env)),
  });
  const page = await context.newPage();

  await signIn(page, actor);
  await page.close();

  return context;
}

/**
 * The municipality serving one hostname, read through the platform's own API
 * rather than out of the database.
 *
 * The administration surface is what governs the rollout, and reaching into a
 * table for the id it governs would be a different test — one that could pass
 * against a register the API cannot actually read.
 */
export async function municipalityIdFor(
  platform: BrowserContext,
  hostname: string,
): Promise<string> {
  const response = await platform.request.get(platformReadUrl("/api/municipalities"));

  if (!response.ok()) {
    throw new Error(
      `the platform register refused the super administrator: ${response.status()}`,
    );
  }

  const { data } = (await response.json()) as {
    data: { domains: { municipalityId: string; hostname: string }[] };
  };
  const domain = data.domains.find((entry) => entry.hostname === hostname);

  if (domain === undefined) {
    throw new Error(`no municipality serves ${hostname}`);
  }

  return domain.municipalityId;
}
