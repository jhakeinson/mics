import { reportFailure } from "./failure";

/**
 * The wrapper the Clerk webhook is written with, and the one route wrapper that
 * runs its handler without a resolved `RequestContext` (PRD §16.3).
 *
 * Deliberately named, because the exemption is the point. `apiRoute` exists to
 * make "no handler under `src/app/api` runs without a session" structural, and
 * `tests/unit/api-route-context.test.ts` asserts it over the *directory* so a
 * route added in a later phase is covered the day it lands. This route cannot
 * satisfy that: Clerk calls it, there is no session, and there is no hostname to
 * resolve a tenant from. So the exemption is a named wrapper plus an entry in
 * that test's `UNAUTHENTICATED_ROUTES` — a reviewable diff — rather than a
 * handler that quietly skips the check (CODING_STANDARDS 8.5).
 *
 * What it does *not* skip is everything the exemption has no reason to touch:
 * §85's error contract and §86's correlation id come out of the same
 * `reportFailure` every other route's failures go through, so an unverified
 * webhook gets a refusal an operator can quote rather than a framework page.
 *
 * The authorization it substitutes is the Svix signature, verified by the
 * handler through `verifyClerkWebhook`. Not verified here, in the wrapper,
 * even though that would mirror `apiRoute` more closely: verification consumes
 * the request body, so the verified payload and the raw request cannot both be
 * handed on, and a wrapper that read the body would leave the handler unable to.
 */
export function clerkWebhookRoute(
  handler: (request: Request) => Response | Promise<Response>,
): (request: Request) => Promise<Response> {
  return async (request) => {
    try {
      return await handler(request);
    } catch (thrown) {
      return reportFailure(thrown, request);
    }
  };
}
