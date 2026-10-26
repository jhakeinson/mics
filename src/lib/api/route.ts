import type { RequestContext } from "@/lib/auth/request-context";
import { sessionRefusalError } from "@/lib/auth/refusal";
import { resolveRequestContext } from "@/modules/auth";

import { observeApiRoute } from "./telemetry";
import { scopeKeyRefusalError, verifyScopeKey } from "./scope-key";

/**
 * Wraps a route handler so that the following guarantees hold for every route in
 * `src/app/api`, structurally rather than by convention.
 *
 * First, no thrown value leaves the process as a framework error page or a
 * stack trace: the mapper decides what the caller is told, and the detail is
 * logged here against the request's correlation id (CODING_STANDARDS 7.1, 7.3).
 *
 * Second, the handler cannot run without a resolved `RequestContext`. It
 * arrives as the handler's first parameter (ADR-0002), so a handler that
 * queried tenant data without one would not compile, and a request session
 * resolution refuses never reaches the handler at all. This is why `/api` is
 * ungated in `src/proxy.ts`: the refusal has to come out of *this* path to
 * carry the error contract (§85) and the correlation id (§86), and so that a
 * record in another tenant and an id that exists nowhere are refused by the
 * same code (§15, CODING_STANDARDS 7.2).
 *
 * Routes that must answer without a session use deliberately named wrappers:
 * `clerkWebhookRoute` verifies a Svix signature (§16.3); `cronRoute` verifies
 * the scheduler's secret (§87). Both exemptions are pinned in
 * `tests/unit/api-route-context.test.ts`, which fails if another appears
 * without the same deliberate diff.
 *
 * Third, a read cannot be answered without ADR-0004's scope key. It is
 * recomputed here from the resolved context — the hostname's tenant and the
 * Clerk session — and a request supplying anything else is refused, so the
 * parameter can never widen access (CODING_STANDARDS 1.1). Checked in the
 * wrapper rather than in each handler for the same reason the context is
 * resolved here: a read endpoint reachable without a key is a bug, and a
 * per-handler check is a bug waiting to be forgotten. It runs after session
 * resolution, so a refusal is still the refusal it always was.
 *
 * Every completion also emits an INFO latency/status sample and carries the
 * request's correlation id even when a handler returns a plain Response (§86).
 *
 * The handler keeps Next's own trailing arguments, so `RouteContext` params and
 * the generated route types still apply at the call site.
 */
export function apiRoute<Args extends unknown[]>(
  handler: (
    context: RequestContext,
    request: Request,
    ...args: Args
  ) => Response | Promise<Response>,
): (request: Request, ...args: Args) => Promise<Response> {
  return async (request, ...args) =>
    observeApiRoute(request, "authenticated", async () => {
      const resolution = await resolveRequestContext();

      if (resolution.kind === "REFUSED") {
        // Thrown rather than returned, so the refusal is reported and logged
        // by exactly the path every other failure takes.
        throw sessionRefusalError(resolution.reason);
      }

      const verdict = verifyScopeKey(resolution.context, request);

      if (verdict.kind === "ABSENT" || verdict.kind === "MISMATCH") {
        throw scopeKeyRefusalError(verdict.kind);
      }

      return handler(resolution.context, request, ...args);
    });
}
